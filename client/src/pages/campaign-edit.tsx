import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useLocation, useRoute, Link } from "wouter";
import { useHtmlImageProcessor } from "@/hooks/use-html-image-processor";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Mail,
  Server,
  Users,
  Zap,
  Eye,
  MousePointer2,
  Code,
  X,
  AlertCircle,
  Loader2,
  RefreshCw,
  Filter,
} from "lucide-react";
import type { Mta, Segment, InsertCampaign, Campaign } from "@shared/schema";
import DateTimePicker from "@/components/date-time-picker";
import { SegmentCombobox } from "@/components/segment-combobox";
import { HtmlDropzone } from "@/components/campaign-wizard/html-dropzone";
import { TagSuggestionsButton } from "@/components/campaign-wizard/tag-suggestions";
import { PreheaderSuggestions } from "@/components/campaign-wizard/preheader-suggestions";
import { SegmentSuggestions } from "@/components/campaign-wizard/segment-suggestions";
import { SmartSegmentAssistant } from "@/components/campaign-wizard/smart-segment-assistant";
import { ExternalImagesAlert } from "@/components/campaign-wizard/external-images-alert";
import { OrangeWanadooRiskSummary } from "@/components/orange-wanadoo-risk-summary";
import { AcquisitionPoolPanel } from "@/components/campaign-wizard/acquisition-pool-panel";
import {
  withBaseHref,
  steps,
  normalizeHost,
  findExternalImageSrcs,
  imageSrcHost,
  removeExternalImageElements,
  updateManagedCampaignNameMtaSuffix,
  checkBrandUnsubscribes,
  EMPTY_BRAND_NOTICES,
  brandGuardNotice,
  brandGuardToast,
  type BrandUnsubNotices,
} from "@/lib/campaign-wizard";
import { BrandUnsubscribeNotices } from "@/components/campaign-wizard/brand-unsubscribe-notices";
import {
  useMtaScheduleInsights,
  MtaLowOpenWarning,
  MtaScheduledCampaigns,
} from "@/components/campaign-wizard/mta-insights";
import {
  useOrangeLaunchChecks,
  OrangeLaunchCheckChip,
  OrangeLaunchCheckPanel,
  OrangeLaunchConfirmDialog,
} from "@/components/campaign-wizard/orange-launch-check";
import { ORANGE_LAUNCH_ABANDONED_TOAST, runOrangeLaunchAttempt } from "@/lib/orange-launch-check";
import type { OrangeLaunchCheck } from "@shared/orange-test";

const sendingSpeeds = [
  { value: "drip", label: "Drip", description: "100 emails/min" },
  { value: "very_slow", label: "Very Slow", description: "250 emails/min" },
  { value: "slow", label: "Slow", description: "500 emails/min" },
  { value: "medium", label: "Medium", description: "1,000 emails/min" },
  { value: "fast", label: "Fast", description: "2,000 emails/min" },
  { value: "godzilla", label: "Godzilla", description: "3,000 emails/min" },
];

type CampaignFormData = Partial<InsertCampaign> & {
  prioritizeActiveClickers: boolean;
  acquisitionPoolEnabled: boolean;
  acquisitionPoolPercent: number;
  excludeSegmentIds: string[];
};

export default function CampaignEdit() {
  const [, navigate] = useLocation();
  const [, params] = useRoute("/campaigns/:id/edit");
  const campaignId = params?.id;
  
  const [currentStep, setCurrentStep] = useState(1);
  const [formData, setFormData] = useState<CampaignFormData>({
    name: "",
    mtaId: "",
    segmentId: "",
    excludeSegmentIds: [],
    fromName: "",
    fromEmail: "",
    replyEmail: "",
    subject: "",
    preheader: "",
    htmlContent: "",
    trackClicks: true,
    trackOpens: true,
    unsubscribeText: "Unsubscribe",
    companyAddress: "",
    sendingSpeed: "medium",
    openTag: "",
    clickTag: "",
    unsubscribeTag: "",
    scheduledAt: null,
    status: "draft",
    // Auto-resend to openers (Task #56)
    followUpEnabled: false,
    followUpDelayHours: 36,
    // Prioritize recent clickers at the start of a send. Opt-in by default.
    prioritizeActiveClickers: false,
    acquisitionPoolEnabled: false,
    acquisitionPoolPercent: 1,
  });
  const segmentIds: string[] = (formData as any).segmentIds ?? (formData.segmentId ? [formData.segmentId] : []);
  const excludeSegmentIds = formData.excludeSegmentIds;
  const [subscriberCount, setSubscriberCount] = useState<number | null>(null);
  const [htmlLoaded, setHtmlLoaded] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [showPreview, setShowPreview] = useState(true);
  const [testEmail, setTestEmail] = useState("");
  const [sendingTest, setSendingTest] = useState(false);
  // Task #185: opt-in for running test sends through the same
  // `prepareTrackedHtml` chokepoint real campaign sends use, so the
  // previewed HTML carries the open pixel + rewritten click URLs.
  // Default off so casual previews don't pollute analytics.
  const [trackInTest, setTrackInTest] = useState(false);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [campaignNameManuallyEdited, setCampaignNameManuallyEdited] = useState(false);
  // Task #138: tracks whether the exclusion combobox is revealed.
  // Initialised to true once the loaded campaign already has an
  // exclusion set; otherwise false (the user must click "+ Add").
  const [showExclusion, setShowExclusion] = useState(false);
  // Brand-unsubscribe notices (alert only): computed when leaving Content,
  // displayed until the launch, never a reason to stop the wizard.
  const [brandNotices, setBrandNotices] = useState<BrandUnsubNotices>(EMPTY_BRAND_NOTICES);
  const [brandCheckPending, setBrandCheckPending] = useState(false);
  const { toast } = useToast();

  const {
    processing: processingImages,
    progress: imageProgress,
    processHtmlImages,
    cancel: cancelImageProcessing,
  } = useHtmlImageProcessor({
    getCampaignId: useCallback(() => campaignId ?? null, [campaignId]),
  });

  const { data: campaign, isLoading: loadingCampaign, error: campaignError } = useQuery<Campaign>({
    queryKey: ["/api/campaigns", campaignId],
    enabled: !!campaignId,
    staleTime: 0,
    refetchOnMount: "always",
  });

  useEffect(() => {
    if (campaign && !dataLoaded) {
      setFormData({
        name: campaign.name || "",
        mtaId: campaign.mtaId || "",
        segmentId: campaign.segmentId || "",
        segmentIds: (campaign as any).segmentIds ?? (campaign.segmentId ? [campaign.segmentId] : []),
        excludeSegmentIds: campaign.excludeSegmentIds ?? (campaign.excludeSegmentId ? [campaign.excludeSegmentId] : []),
        fromName: campaign.fromName || "",
        fromEmail: campaign.fromEmail || "",
        replyEmail: campaign.replyEmail || "",
        subject: campaign.subject || "",
        preheader: campaign.preheader || "",
        htmlContent: campaign.htmlContent || "",
        trackClicks: campaign.trackClicks ?? true,
        trackOpens: campaign.trackOpens ?? true,
        unsubscribeText: campaign.unsubscribeText || "Unsubscribe",
        companyAddress: campaign.companyAddress || "",
        sendingSpeed: (campaign.sendingSpeed as "slow" | "medium" | "fast" | "godzilla") || "medium",
        openTag: campaign.openTag || "",
        clickTag: campaign.clickTag || "",
        unsubscribeTag: campaign.unsubscribeTag || "",
        // Task #238: drafts without a scheduled date (e.g. campaigns injected
        // via the external API) default to "now", matching the creation
        // wizard's default. Existing dates and non-draft campaigns keep theirs.
        scheduledAt:
          campaign.scheduledAt ?? (campaign.status === "draft" ? new Date() : campaign.scheduledAt),
        status: campaign.status || "draft",
        followUpEnabled: campaign.followUpEnabled ?? false,
        followUpDelayHours: campaign.followUpDelayHours ?? 36,
        prioritizeActiveClickers: (campaign as Campaign & { prioritizeActiveClickers?: boolean }).prioritizeActiveClickers ?? false,
        acquisitionPoolEnabled: (campaign as Campaign & { acquisitionPoolEnabled?: boolean }).acquisitionPoolEnabled ?? false,
        acquisitionPoolPercent: (campaign as Campaign & { acquisitionPoolPercent?: number }).acquisitionPoolPercent ?? 1,
        // Step-by-step sending (Task #242)
        stepSendLimit: (campaign as any).stepSendLimit ?? null,
      } as any);
      if (campaign.htmlContent) {
        setHtmlLoaded(true);
      }
      // Reveal the exclusion selector if this campaign already has one.
      if ((campaign.excludeSegmentIds?.length ?? 0) > 0 || campaign.excludeSegmentId) {
        setShowExclusion(true);
      }
      setDataLoaded(true);
    }
  }, [campaign, dataLoaded]);

  const formatParisTime = (date: Date | null): string => {
    if (!date) return "";
    const parisDate = new Date(date.toLocaleString("en-US", { timeZone: "Europe/Paris" }));
    const year = parisDate.getFullYear();
    const month = String(parisDate.getMonth() + 1).padStart(2, "0");
    const day = String(parisDate.getDate()).padStart(2, "0");
    const hours = String(parisDate.getHours()).padStart(2, "0");
    const minutes = String(parisDate.getMinutes()).padStart(2, "0");
    return `${year}-${month}-${day}T${hours}:${minutes}`;
  };

  const parseParisTime = (dateStr: string): Date | null => {
    if (!dateStr) return null;
    const [datePart, timePart] = dateStr.split("T");
    const [year, month, day] = datePart.split("-").map(Number);
    const [hours, minutes] = timePart.split(":").map(Number);
    const parisDateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`;
    const utcDate = new Date(parisDateStr + "+01:00");
    return utcDate;
  };

  const handleHtmlDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    
    const file = e.dataTransfer.files[0];
    if (file && (file.type === "text/html" || file.name.endsWith(".html") || file.name.endsWith(".htm"))) {
      const reader = new FileReader();
      reader.onload = async (event) => {
        const content = event.target?.result as string;
        const processedHtml = await processHtmlImages(content, formData.mtaId || undefined);
        updateField("htmlContent", processedHtml);
        setHtmlLoaded(true);
      };
      reader.readAsText(file);
    } else {
      toast({
        title: "Invalid file",
        description: "Please drop an HTML file (.html or .htm)",
        variant: "destructive",
      });
    }
  };

  const handleHtmlFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = async (event) => {
        const content = event.target?.result as string;
        const processedHtml = await processHtmlImages(content, formData.mtaId || undefined);
        updateField("htmlContent", processedHtml);
        setHtmlLoaded(true);
      };
      reader.readAsText(file);
    }
  };

  const clearHtml = () => {
    updateField("htmlContent", "");
    setHtmlLoaded(false);
  };

  const { data: mtas, isLoading: loadingMtas } = useQuery<Mta[]>({
    queryKey: ["/api/mtas"],
  });
  const { data: mtaInsights, refetch: refetchMtaInsights } = useMtaScheduleInsights();

  // Orange launch check (mirrors campaign-new): latest Orange Test verdict of
  // every selectable server plus the campaign's current one, even if it has
  // been deactivated since. A warned verdict only asks for an acknowledgement.
  const orangeCheckMtaIds = useMemo(() => {
    const ids = (mtas ?? []).filter((m) => m.isActive).map((m) => m.id);
    if (formData.mtaId && !ids.includes(formData.mtaId)) ids.push(formData.mtaId);
    return ids;
  }, [mtas, formData.mtaId]);
  const orangeChecks = useOrangeLaunchChecks(orangeCheckMtaIds);
  const launchMta = useMemo(() => mtas?.find((m) => m.id === formData.mtaId) ?? null, [mtas, formData.mtaId]);
  const launchOrangeCheck = formData.mtaId ? orangeChecks.checks?.[formData.mtaId] ?? null : null;
  // A press of Send is bound to the form it was pressed on: the live form and
  // step are read through refs after the pre-launch wait, and any change
  // (other server, edited campaign, left the Schedule step) abandons the
  // attempt instead of sending something that was not assessed.
  const formDataRef = useRef(formData);
  formDataRef.current = formData;
  const currentStepRef = useRef(currentStep);
  currentStepRef.current = currentStep;
  const isLaunchCurrent = useCallback(
    (form: CampaignFormData) => formDataRef.current === form && currentStepRef.current === 5,
    [],
  );
  // The acknowledgement dialog: the check that opened it and the form snapshot
  // it was read for (null = closed).
  const [orangeConfirm, setOrangeConfirm] = useState<{ check: OrangeLaunchCheck; form: CampaignFormData } | null>(null);
  const orangeConfirmMtaName = useMemo(
    () => (orangeConfirm ? mtas?.find((m) => m.id === orangeConfirm.form.mtaId)?.name ?? null : null),
    [mtas, orangeConfirm],
  );
  const { refresh: refreshOrangeChecks } = orangeChecks;
  useEffect(() => {
    // Schedule step: re-read the verdicts so the panel reflects tests that
    // finished while the operator was filling in the earlier steps.
    if (currentStep === 5) refreshOrangeChecks();
  }, [currentStep, refreshOrangeChecks]);

  // Blocking safeguard (mirrors campaign-new, applies to copied campaigns too):
  // every absolute <img src> must use a domain attributed to the selected MTA.
  // Relative /images/ paths and data: URIs are fine — rehosted at send time.
  const ourImageHosts = useMemo(() => {
    const set = new Set<string>();
    const selectedMta = mtas?.find((m) => m.id === formData.mtaId);
    for (const d of [selectedMta?.imageHostingDomain, selectedMta?.trackingDomain, selectedMta?.openTrackingDomain]) {
      const h = normalizeHost(d);
      if (h) set.add(h);
    }
    return set;
  }, [mtas, formData.mtaId]);
  // Only enforce once the MTA list is loaded AND the selected MTA actually has
  // at least one configured domain — otherwise an in-flight query or an
  // unconfigured MTA would falsely flag every absolute URL and trap the wizard.
  const externalImageSrcs = useMemo(
    () => (ourImageHosts.size > 0 ? findExternalImageSrcs(formData.htmlContent ?? "", ourImageHosts) : []),
    [formData.htmlContent, ourImageHosts],
  );
  const externalImageHosts = useMemo(() => {
    const hosts = new Set<string>();
    for (const u of externalImageSrcs) {
      const h = imageSrcHost(u);
      if (h) hosts.add(h);
    }
    return [...hosts];
  }, [externalImageSrcs]);

  const { data: segments, isLoading: loadingSegments } = useQuery<Segment[]>({
    queryKey: ["/api/segments"],
  });

  const countMutation = useMutation({
    mutationKey: ["/api/segments/count", segmentIds, excludeSegmentIds],
    mutationFn: async (params: { segmentIds: string[]; excludeSegmentIds: string[] }) => {
      const res = await apiRequest("POST", "/api/segments/count", params);
      return res.json();
    },
    onSuccess: (data: { count: number }) => {
      setSubscriberCount(data?.count ?? 0);
    },
  });

  useEffect(() => {
    if (segmentIds.length) {
      countMutation.mutate({
        segmentIds,
        excludeSegmentIds,
      });
    } else {
      setSubscriberCount(null);
    }
  }, [segmentIds.join(","), excludeSegmentIds.join(",")]);

  const updateMutation = useMutation({
    mutationFn: async (data: Partial<InsertCampaign>) => {
      const res = await apiRequest("PATCH", `/api/campaigns/${campaignId}`, data);
      return res.json();
    },
    onMutate: async (newData) => {
      await queryClient.cancelQueries({ queryKey: ["/api/campaigns", campaignId] });
      const previousCampaign = queryClient.getQueryData(["/api/campaigns", campaignId]);
      queryClient.setQueryData(["/api/campaigns", campaignId], (old: Campaign | undefined) => 
        old ? { ...old, ...newData } : old
      );
      return { previousCampaign };
    },
    onSuccess: (result: unknown) => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns", campaignId] });
      toast({
        title: "Campaign updated",
        description: "Your campaign has been saved.",
      });
      // Renaming / re-activating a campaign returns the brand notice: show it.
      const guard = brandGuardNotice(result);
      if (guard) toast(brandGuardToast(guard));
      navigate("/campaigns");
    },
    onError: (_error, _newData, context) => {
      if (context?.previousCampaign) {
        queryClient.setQueryData(["/api/campaigns", campaignId], context.previousCampaign);
      }
      toast({
        title: "Error",
        description: "Failed to update campaign. Please try again.",
        variant: "destructive",
      });
    },
  });

  const sendMutation = useMutation({
    mutationFn: async (data: Partial<InsertCampaign>) => {
      await apiRequest("PATCH", `/api/campaigns/${campaignId}`, data);
      const sendPayload = {
        ...(data.scheduledAt ? { scheduledAt: data.scheduledAt } : {}),
        excludeSegmentIds: data.excludeSegmentIds ?? [],
      };
      const sendRes = await apiRequest("POST", `/api/campaigns/${campaignId}/send`, sendPayload);
      return sendRes.json();
    },
    onMutate: async (newData) => {
      await queryClient.cancelQueries({ queryKey: ["/api/campaigns", campaignId] });
      const previousCampaign = queryClient.getQueryData(["/api/campaigns", campaignId]);
      queryClient.setQueryData(["/api/campaigns", campaignId], (old: Campaign | undefined) => 
        old ? { ...old, ...newData } : old
      );
      return { previousCampaign };
    },
    onSuccess: (result: unknown) => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns", campaignId] });
      toast({
        title: formData.scheduledAt ? "Campaign scheduled" : "Campaign started",
        description: formData.scheduledAt
          ? "Your campaign has been scheduled for sending."
          : "Your campaign is now being sent.",
      });
      // The launch response carries the brand notice (alert only): show it.
      const guard = brandGuardNotice(result);
      if (guard) toast(brandGuardToast(guard));
      navigate("/campaigns");
    },
    onError: (error: Error, _newData, context) => {
      if (context?.previousCampaign) {
        queryClient.setQueryData(["/api/campaigns", campaignId], context.previousCampaign);
      }
      toast({
        title: "Error",
        description: error.message || "Failed to start campaign. Please try again.",
        variant: "destructive",
      });
    },
  });

  const sendTestEmail = async () => {
    if (!testEmail || !formData.mtaId) {
      toast({
        title: "Missing information",
        description: "Please enter a test email and select an MTA server.",
        variant: "destructive",
      });
      return;
    }
    
    setSendingTest(true);
    try {
      const res = await apiRequest("POST", "/api/campaigns/test", {
        email: testEmail,
        mtaId: formData.mtaId,
        fromName: formData.fromName,
        fromEmail: formData.fromEmail,
        subject: formData.subject,
        preheader: formData.preheader,
        htmlContent: formData.htmlContent,
        companyAddress: formData.companyAddress,
        unsubscribeText: formData.unsubscribeText,
        trackOpens: formData.trackOpens,
        trackClicks: formData.trackClicks,
        // Task #185: opt-in tracked preview. Server requires a saved
        // campaignId; if the recipient is a known subscriber the server
        // looks them up by email automatically.
        trackInTest,
        campaignId,
      });
      
      if (res.ok) {
        toast({
          title: "Test sent",
          description: `Test email sent to ${testEmail}`,
        });
      } else {
        const error = await res.json();
        throw new Error(error.error || "Failed to send test");
      }
    } catch (error: any) {
      toast({
        title: "Failed to send test",
        description: error.message || "Please check MTA configuration.",
        variant: "destructive",
      });
    } finally {
      setSendingTest(false);
    }
  };

  const updateField = (field: keyof CampaignFormData, value: unknown) => {
    setFormData({ ...formData, [field]: value });
  };

  const handleRemoveExternalImages = () => {
    const result = removeExternalImageElements(formData.htmlContent ?? "", ourImageHosts);
    updateField("htmlContent", result.html);
    toast({
      title: "Blocked images removed",
      description: `${result.removed} image${result.removed === 1 ? "" : "s"} removed from the campaign HTML.`,
    });
  };

  const autoSaveMutation = useMutation({
    mutationFn: (data: Partial<InsertCampaign>) =>
      apiRequest("PATCH", `/api/campaigns/${campaignId}`, data),
    onMutate: async (newData) => {
      await queryClient.cancelQueries({ queryKey: ["/api/campaigns", campaignId] });
      queryClient.setQueryData(["/api/campaigns", campaignId], (old: Campaign | undefined) => 
        old ? { ...old, ...newData } : old
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
    },
  });

  const handleMtaSelect = (mtaId: string) => {
    // Refresh scheduling insights immediately so the "already scheduled"
    // list under the card is current the moment a server is picked.
    refetchMtaInsights();
    const selectedMta = mtas?.find(m => m.id === mtaId);
    setFormData(prev => ({
      ...prev,
      mtaId,
      name: updateManagedCampaignNameMtaSuffix(
        prev.name ?? "",
        selectedMta,
        mtas ?? [],
        campaignNameManuallyEdited,
      ),
      ...(selectedMta?.fromName ? { fromName: selectedMta.fromName } : {}),
      ...(selectedMta?.fromEmail ? { fromEmail: selectedMta.fromEmail, replyEmail: selectedMta.fromEmail } : {}),
      ...(selectedMta?.unsubscribeText ? { unsubscribeText: selectedMta.unsubscribeText } : {}),
      ...(selectedMta?.companyAddress ? { companyAddress: selectedMta.companyAddress } : {}),
    }));
  };

  const isStepValid = (step: number): boolean => {
    switch (step) {
      case 1:
        return !!(formData.name && formData.fromName && formData.fromEmail && formData.mtaId);
      case 2:
        return !!formData.segmentId;
      case 3:
        return !!(formData.subject && formData.htmlContent);
      case 4:
        return true;
      case 5:
        return true;
      default:
        return false;
    }
  };

  const nextStep = async () => {
    if (!isStepValid(currentStep) || currentStep >= 5) return;
    // Image-domain safeguard: Content (3) -> Tracking (4) is refused while any
    // <img src> points outside the selected MTA's domains.
    if (currentStep === 3 && externalImageSrcs.length > 0) {
      // Still autosave the operator's Content edits — only the transition is refused.
      autoSaveMutation.mutate(formData);
      toast({
        title: "Image URLs don't match the MTA's domain",
        description: `${externalImageSrcs.length} image(s) point to ${externalImageHosts.join(", ")} — re-process the images or fix the src= URLs.`,
        variant: "destructive",
      });
      return;
    }
    // Brand-unsubscribe notice (alert only): neither an exceeded threshold
    // nor an unavailable check stops the wizard — the notices stay displayed
    // until the launch and the server repeats the evaluation at launch.
    if (currentStep === 3) {
      // Reset the previous notices only when the brand is re-checked, so the
      // result of this check survives the Tracking → Schedule step.
      setBrandNotices(EMPTY_BRAND_NOTICES);
      setBrandCheckPending(true);
      try {
        setBrandNotices(await checkBrandUnsubscribes(formData.name || ""));
      } finally {
        setBrandCheckPending(false);
      }
    }
    autoSaveMutation.mutate(formData);
    setCurrentStep(currentStep + 1);
  };

  const prevStep = () => {
    if (currentStep > 1) {
      // Going back to Content (or earlier) invalidates the notices: they are
      // recomputed when the operator leaves step 3 again.
      if (currentStep - 1 <= 3) {
        setBrandNotices(EMPTY_BRAND_NOTICES);
      }
      autoSaveMutation.mutate(formData);
      setCurrentStep(currentStep - 1);
    }
  };

  const handleSaveDraft = () => {
    updateMutation.mutate(formData);
  };

  const handleSend = async () => {
    if (orangeChecks.launchCheckPending || sendMutation.isPending) return;
    // Re-read the selected server's Orange verdict right before deciding
    // (bounded wait; a failure falls back to the displayed check). A warned
    // verdict asks for an explicit "anyway" first — never a block: an
    // unavailable or stale check launches straight away. The whole attempt
    // is bound to this form snapshot (see runOrangeLaunchAttempt).
    const outcome = await runOrangeLaunchAttempt({
      form: formData,
      assess: orangeChecks.assessBeforeLaunch,
      isCurrent: isLaunchCurrent,
      onWarn: (check, form) => setOrangeConfirm({ check, form }),
      onLaunch: (form) => sendMutation.mutate(form),
    });
    if (outcome === "abandoned") toast(ORANGE_LAUNCH_ABANDONED_TOAST);
  };

  const confirmOrangeLaunch = () => {
    const pending = orangeConfirm;
    setOrangeConfirm(null);
    if (!pending) return;
    if (!isLaunchCurrent(pending.form)) {
      toast(ORANGE_LAUNCH_ABANDONED_TOAST);
      return;
    }
    sendMutation.mutate(pending.form);
  };

  if (loadingCampaign) {
    return (
      <div className="p-6 lg:p-8 space-y-6">
        <div className="flex items-center gap-4">
          <Skeleton className="h-10 w-10" />
          <div className="space-y-2">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-4 w-64" />
          </div>
        </div>
        <div className="flex gap-2">
          {steps.map((step) => (
            <Skeleton key={step.id} className="h-10 w-28" />
          ))}
        </div>
        <Card>
          <CardHeader>
            <Skeleton className="h-6 w-32" />
            <Skeleton className="h-4 w-24" />
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (campaignError) {
    return (
      <div className="p-6 lg:p-8">
        <Card>
          <CardContent className="p-8 text-center">
            <AlertCircle className="h-16 w-16 mx-auto mb-4 text-destructive" />
            <h2 className="text-2xl font-bold mb-2">Campaign Not Found</h2>
            <p className="text-muted-foreground mb-6">
              This campaign no longer exists or could not be loaded.
            </p>
            <Button asChild>
              <Link href="/campaigns" data-testid="link-back-campaigns-error">
                Back to Campaigns
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Auto-resend follow-up children spawn into 'scheduled' status at parent
  // completion and live there for the full delay window (default 36h). The
  // user must be able to edit subject / preheader / htmlContent during that
  // window — that's a core spec requirement of Task #56. Other scheduled
  // campaigns (user-scheduled future sends) get the same treatment for
  // consistency. Only sending/paused/completed/failed/cancelled stay locked.
  const isScheduledEditable = campaign && campaign.status === "scheduled";
  if (campaign && campaign.status !== "draft" && !isScheduledEditable) {
    return (
      <div className="p-6 lg:p-8">
        <Card>
          <CardContent className="p-8 text-center">
            <AlertCircle className="h-16 w-16 mx-auto mb-4 text-muted-foreground" />
            <h2 className="text-2xl font-bold mb-2">Campaign Cannot Be Edited</h2>
            <p className="text-muted-foreground mb-6">
              This campaign has a status of "{campaign.status}" and can no longer be edited.
              Only draft and scheduled campaigns can be modified.
            </p>
            <div className="flex justify-center gap-4">
              <Button variant="outline" asChild>
                <Link href={`/campaigns/${campaignId}`} data-testid="link-view-campaign">
                  View Campaign
                </Link>
              </Button>
              <Button asChild>
                <Link href="/campaigns" data-testid="link-back-campaigns">
                  Back to Campaigns
                </Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const renderStepContent = () => {
    switch (currentStep) {
      case 1:
        return (
          <div className="space-y-6">
            <SegmentSuggestions
              campaignName={formData.name}
              excludeId={campaignId}
              onSelect={(segmentId) => {
                setFormData((old) => {
                  const current = old.segmentIds ?? (old.segmentId ? [old.segmentId] : []);
                  const next = current.includes(segmentId) ? current : [...current, segmentId];
                  return {
                    ...old,
                    segmentIds: next,
                    segmentId: next[0] ?? "",
                    excludeSegmentIds: old.excludeSegmentIds.filter((id) => id !== segmentId),
                  };
                });
              }}
            />
            <div className="space-y-2">
              <Label htmlFor="campaign-name">Campaign Name *</Label>
              <Input
                id="campaign-name"
                placeholder="e.g., March Newsletter"
                value={formData.name}
                onChange={(e) => {
                  setCampaignNameManuallyEdited(true);
                  updateField("name", e.target.value);
                }}
                data-testid="input-campaign-name"
              />
            </div>
            <div className="space-y-2">
              <Label>Sending Server *</Label>
              {loadingMtas ? (
                <Skeleton className="h-10 w-full" />
              ) : mtas && mtas.length > 0 ? (
                <div className="grid gap-3">
                  {mtas.filter(m => m.isActive).map((mta) => (
                    <div
                      key={mta.id}
                      className={`p-4 rounded-md border cursor-pointer transition-colors ${
                        formData.mtaId === mta.id
                          ? "border-primary bg-primary/5"
                          : "border-border hover:border-primary/50"
                      }`}
                      onClick={() => handleMtaSelect(mta.id)}
                      data-testid={`mta-option-${mta.id}`}
                    >
                      <div className="flex items-center gap-3">
                        <div className={`p-2 rounded-md ${formData.mtaId === mta.id ? "bg-primary" : "bg-muted"}`}>
                          <Server className={`h-4 w-4 ${formData.mtaId === mta.id ? "text-primary-foreground" : "text-muted-foreground"}`} />
                        </div>
                        <div>
                          <p className="font-medium">{mta.name}</p>
                          <p className="text-sm text-muted-foreground font-mono">
                            {mta.hostname}:{mta.port}
                          </p>
                          {(mta.fromName || mta.fromEmail) && (
                            <p className="text-xs text-muted-foreground">
                              {mta.fromName}{mta.fromName && mta.fromEmail ? " · " : ""}{mta.fromEmail}
                            </p>
                          )}
                          <OrangeLaunchCheckChip mtaId={mta.id} check={orangeChecks.checks?.[mta.id]} />
                        </div>
                        <div className="ml-auto flex items-center gap-2">
                          <MtaLowOpenWarning campaigns={mtaInsights?.[mta.id]?.lowOpen ?? []} mtaId={mta.id} />
                          {formData.mtaId === mta.id && (
                            <Check className="h-5 w-5 text-primary" />
                          )}
                        </div>
                      </div>
                      {formData.mtaId === mta.id && (
                        <MtaScheduledCampaigns
                          campaigns={mtaInsights?.[mta.id]?.scheduled ?? []}
                          excludeCampaignId={campaignId}
                          mtaId={mta.id}
                        />
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-center py-8 text-muted-foreground">
                  <Server className="h-12 w-12 mx-auto mb-4 opacity-50" />
                  <p>No active sending servers available.</p>
                  <Button variant="ghost" onClick={() => navigate("/mtas")} className="text-primary">
                    Configure MTAs
                  </Button>
                </div>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="from-name">From Name *</Label>
                <Input
                  id="from-name"
                  placeholder="Your Company"
                  value={formData.fromName}
                  onChange={(e) => updateField("fromName", e.target.value)}
                  data-testid="input-from-name"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="from-email">From Email *</Label>
                <Input
                  id="from-email"
                  type="email"
                  placeholder="hello@company.com"
                  value={formData.fromEmail}
                  onChange={(e) => updateField("fromEmail", e.target.value)}
                  data-testid="input-from-email"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="reply-email">Reply-To Email (optional)</Label>
              <Input
                id="reply-email"
                type="email"
                placeholder="reply@company.com"
                value={formData.replyEmail || ""}
                onChange={(e) => updateField("replyEmail", e.target.value)}
                data-testid="input-reply-email"
              />
            </div>
          </div>
        );

      case 2: {
        // Task #138: optional exclusion segment, mirrors campaign-new.tsx.
        // Reveal flag is independent of value: the "+ Add" button only
        // opens an empty selector — selection must be explicit.
        const excludeOpen = showExclusion || formData.excludeSegmentIds.length > 0;
        const excludeChoices = (segments ?? []).filter((s) => !segmentIds.includes(s.id));
        return (
          <div className="space-y-6">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <Label>Select Segments *</Label>
                {segmentIds.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setFormData((old: any) => ({
                        ...old,
                        segmentIds: [],
                        segmentId: "",
                        excludeSegmentIds: [],
                      }));
                      setShowExclusion(false);
                    }}
                    data-testid="button-reset-segments"
                  >
                    <X className="mr-1 h-4 w-4" />
                    Reset segments
                  </Button>
                )}
              </div>
              {loadingSegments ? (
                <Skeleton className="h-10 w-full" />
              ) : segments && segments.length > 0 ? (
                <SegmentCombobox
                  segments={segments}
                  value={formData.segmentId || ""}
                   multiple
                   values={segmentIds}
                  onChange={(v) => {
                     const next = segmentIds.includes(v) ? segmentIds.filter((id) => id !== v) : [...segmentIds, v];
                     setFormData((old) => ({
                       ...old,
                       segmentIds: next,
                       segmentId: next[0] ?? "",
                       excludeSegmentIds: old.excludeSegmentIds.filter((id) => id !== v),
                     }));
                  }}
                />
              ) : (
                <div className="text-center py-8 text-muted-foreground">
                  <Users className="h-12 w-12 mx-auto mb-4 opacity-50" />
                  <p>No segments available.</p>
                  <Button variant="ghost" onClick={() => navigate("/segments")} className="text-primary">
                    Create Segment
                  </Button>
                </div>
              )}
            </div>

            <SmartSegmentAssistant
              campaignName={formData.name || ""}
              campaignId={campaignId || null}
              mtaId={formData.mtaId || null}
              selectedSegmentIds={segmentIds}
              onSegmentsCreated={(createdSegments) => {
                setFormData((old: any) => {
                  const current: string[] = old.segmentIds ?? (old.segmentId ? [old.segmentId] : []);
                  const createdIds = createdSegments.map((segment) => segment.id);
                  // Additive: the chosen proposals join the audience as distinct
                  // segments next to whatever is already selected.
                  const next = [...current, ...createdIds.filter((id) => !current.includes(id))];
                  return {
                    ...old,
                    segmentIds: next,
                    segmentId: next[0] ?? "",
                    excludeSegmentIds: old.excludeSegmentIds.filter((id: string) => !createdIds.includes(id)),
                  };
                });
              }}
            />

             {segments && segments.length > 1 && segmentIds.length > 0 && (
              <div className="space-y-2">
                {!excludeOpen ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowExclusion(true)}
                    data-testid="button-add-exclusion"
                  >
                    + Add exclusion segment
                  </Button>
                ) : (
                  <>
                    <div className="flex items-center justify-between">
                      <Label>Exclude subscribers in</Label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setShowExclusion(false);
                          updateField("excludeSegmentIds", []);
                        }}
                        data-testid="button-remove-exclusion"
                      >
                        <X className="h-4 w-4 mr-1" />
                        Remove
                      </Button>
                    </div>
                    <SegmentCombobox
                      segments={excludeChoices}
                      value={formData.excludeSegmentIds[0] || ""}
                      multiple
                      values={formData.excludeSegmentIds}
                      onChange={(v) => updateField(
                        "excludeSegmentIds",
                        formData.excludeSegmentIds.includes(v)
                          ? formData.excludeSegmentIds.filter((id) => id !== v)
                          : [...formData.excludeSegmentIds, v],
                      )}
                      placeholder="Select exclusion segments..."
                    />
                    {formData.excludeSegmentIds.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {formData.excludeSegmentIds.map((id) => (
                          <Badge key={id} variant="secondary" className="gap-1" data-testid={`badge-exclusion-${id}`}>
                            {segments?.find((segment) => segment.id === id)?.name ?? "Segment"}
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-4 w-4"
                              onClick={() => updateField("excludeSegmentIds", formData.excludeSegmentIds.filter((value) => value !== id))}
                              data-testid={`button-remove-exclusion-${id}`}
                              aria-label={`Remove ${segments?.find((segment) => segment.id === id)?.name ?? "segment"} exclusion`}
                            >
                              <X className="h-3 w-3" />
                            </Button>
                          </Badge>
                        ))}
                      </div>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Subscribers in any of these segments will be subtracted from the audience at send time.
                    </p>
                  </>
                )}
              </div>
            )}

            {subscriberCount !== null && (
              <Card>
                <CardContent className="flex items-center gap-4 p-4">
                  <Users className="h-8 w-8 text-primary" />
                  <div>
                    <p className="text-2xl font-bold">{subscriberCount.toLocaleString()}</p>
                    <p className="text-sm text-muted-foreground">
                      {excludeOpen ? "unique subscribers after exclusion" : "unique subscribers across selected segments"}
                    </p>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        );
      }

      case 3:
        return (
          <div className="space-y-6">
            <div className="space-y-2">
              <Label htmlFor="subject">Subject Line *</Label>
              <Input
                id="subject"
                placeholder="Your email subject..."
                value={formData.subject}
                onChange={(e) => updateField("subject", e.target.value)}
                data-testid="input-subject"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="preheader">Preheader (optional)</Label>
              <Input
                id="preheader"
                placeholder="Preview text shown in inbox..."
                value={formData.preheader || ""}
                onChange={(e) => updateField("preheader", e.target.value)}
                data-testid="input-preheader"
              />
              <p className="text-xs text-muted-foreground">
                This text appears after the subject in most email clients
              </p>
              <PreheaderSuggestions
                subject={formData.subject || ""}
                htmlContent={formData.htmlContent || ""}
                campaignName={formData.name}
                value={formData.preheader || ""}
                onSelect={(preheader) => updateField("preheader", preheader)}
              />
            </div>
            <div className="space-y-2">
              <Label>HTML Content *</Label>
              <ExternalImagesAlert
                imageCount={externalImageSrcs.length}
                hosts={externalImageHosts}
                tip={'Tip: use "Re-process images" to download and host them on the MTA\'s domain, fix the URLs, or remove the blocked images.'}
                onRemove={handleRemoveExternalImages}
                disabled={processingImages}
              />
              {!htmlLoaded ? (
                <HtmlDropzone
                  isDragging={isDragging}
                  setIsDragging={setIsDragging}
                  onDrop={handleHtmlDrop}
                  onFileSelect={handleHtmlFileSelect}
                  processing={processingImages}
                  progress={imageProgress}
                  onCancel={cancelImageProcessing}
                />
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant={showPreview ? "default" : "outline"}
                        size="sm"
                        onClick={() => setShowPreview(true)}
                        data-testid="button-show-preview"
                      >
                        <Eye className="h-4 w-4 mr-1" />
                        Preview
                      </Button>
                      <Button
                        type="button"
                        variant={!showPreview ? "default" : "outline"}
                        size="sm"
                        onClick={() => setShowPreview(false)}
                        data-testid="button-show-code"
                      >
                        <Code className="h-4 w-4 mr-1" />
                        Code
                      </Button>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                           const processed = await processHtmlImages(formData.htmlContent || "", formData.mtaId || undefined);
                          updateField("htmlContent", processed);
                        }}
                        disabled={processingImages}
                        data-testid="button-reprocess-images"
                      >
                        {processingImages ? (
                          <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                        ) : (
                          <RefreshCw className="h-4 w-4 mr-1" />
                        )}
                        Re-process images
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={clearHtml}
                        className="text-destructive"
                        data-testid="button-clear-html"
                      >
                        <X className="h-4 w-4 mr-1" />
                        Clear
                      </Button>
                    </div>
                  </div>
                  {showPreview ? (
                    <div className="border rounded-md bg-[#fdfcf7] overflow-hidden">
                      <iframe
                        srcDoc={withBaseHref(formData.htmlContent || "")}
                        className="w-full min-h-[400px] border-0"
                        title="Email Preview"
                        sandbox="allow-same-origin"
                        data-testid="iframe-html-preview"
                      />
                    </div>
                  ) : (
                    <Textarea
                      id="html-content"
                      placeholder="<html>...</html>"
                      value={formData.htmlContent}
                      onChange={(e) => updateField("htmlContent", e.target.value)}
                      className="font-mono text-sm min-h-[400px]"
                      data-testid="textarea-html-content"
                    />
                  )}
                </div>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="unsubscribe-text">Unsubscribe Link Text</Label>
                <Input
                  id="unsubscribe-text"
                  placeholder="Unsubscribe"
                  value={formData.unsubscribeText || ""}
                  onChange={(e) => updateField("unsubscribeText", e.target.value)}
                  data-testid="input-unsubscribe-text"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="company-address">Company Address</Label>
                <Input
                  id="company-address"
                  placeholder="123 Main St, City, Country"
                  value={formData.companyAddress || ""}
                  onChange={(e) => updateField("companyAddress", e.target.value)}
                  data-testid="input-company-address"
                />
              </div>
            </div>
          </div>
        );

      case 4:
        return (
          <div className="space-y-6">
            <TagSuggestionsButton
              campaignName={formData.name}
              excludeId={campaignId}
              onApply={(tags) => setFormData((prev) => ({ ...prev, ...tags }))}
            />
            <Card>
              <CardContent className="p-4 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Eye className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="font-medium">Track Opens</p>
                      <p className="text-sm text-muted-foreground">
                        Track when subscribers open your email
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={formData.trackOpens}
                    onCheckedChange={(v) => updateField("trackOpens", v)}
                    data-testid="switch-track-opens"
                  />
                </div>
                {formData.trackOpens && (
                  <div className="pl-8 space-y-2">
                    <Label htmlFor="open-tag">Add tag on open (optional)</Label>
                    <Input
                      id="open-tag"
                      placeholder="e.g., OPENED_MARCH"
                      value={formData.openTag || ""}
                      onChange={(e) => updateField("openTag", e.target.value.toUpperCase())}
                      data-testid="input-open-tag"
                    />
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-4 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <MousePointer2 className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="font-medium">Track Clicks</p>
                      <p className="text-sm text-muted-foreground">
                        Track when subscribers click links
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={formData.trackClicks}
                    onCheckedChange={(v) => updateField("trackClicks", v)}
                    data-testid="switch-track-clicks"
                  />
                </div>
                {formData.trackClicks && (
                  <div className="pl-8 space-y-2">
                    <Label htmlFor="click-tag">Add tag on click (optional)</Label>
                    <Input
                      id="click-tag"
                      placeholder="e.g., CLICKED_MARCH"
                      value={formData.clickTag || ""}
                      onChange={(e) => updateField("clickTag", e.target.value.toUpperCase())}
                      data-testid="input-click-tag"
                    />
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-4 space-y-2">
                <Label htmlFor="unsub-tag">Add tag on unsubscribe (optional)</Label>
                <Input
                  id="unsub-tag"
                  placeholder="e.g., UNSUB_MARCH"
                  value={formData.unsubscribeTag || ""}
                  onChange={(e) => updateField("unsubscribeTag", e.target.value.toUpperCase())}
                  data-testid="input-unsubscribe-tag"
                />
                <p className="text-xs text-muted-foreground">
                  This tag will be added when a subscriber clicks the unsubscribe link
                </p>
              </CardContent>
            </Card>
          </div>
        );

      case 5:
        return (
          <div className="space-y-6">
            <div className="space-y-2">
              <Label>Sending Speed</Label>
              <div className="grid grid-cols-2 gap-3">
                {sendingSpeeds.map((speed) => (
                  <div
                    key={speed.value}
                    className={`p-4 rounded-md border cursor-pointer transition-colors ${
                      formData.sendingSpeed === speed.value
                        ? "border-primary bg-primary/5"
                        : "border-border hover:border-primary/50"
                    }`}
                    onClick={() => updateField("sendingSpeed", speed.value)}
                    data-testid={`speed-option-${speed.value}`}
                  >
                    <div className="flex items-center gap-2">
                      <Zap className={`h-4 w-4 ${formData.sendingSpeed === speed.value ? "text-primary" : "text-muted-foreground"}`} />
                      <span className="font-medium">{speed.label}</span>
                    </div>
                    <p className="text-sm text-muted-foreground mt-1">{speed.description}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <Label>Schedule (optional) - Paris Time</Label>
              <DateTimePicker
                value={formData.scheduledAt ? new Date(formData.scheduledAt) : null}
                onChange={(date) => updateField("scheduledAt", date ? date.toISOString() : null)}
              />
              <p className="text-xs text-muted-foreground">
                Leave empty to send immediately, or pick a date and time (Paris timezone)
              </p>
            </div>

            <div className="space-y-3 rounded-lg border p-4">
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <Label htmlFor="prioritize-active-clickers" className="text-base">
                    Envoi prioritaire aux actifs
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Envoie d&apos;abord aux abonnés ayant cliqué ces 30 derniers jours, dans la limite de 30 % de l&apos;audience et de 50&nbsp;000 destinataires, puis continue normalement. Les exclusions et la pression marketing restent appliquées.
                  </p>
                </div>
                <Switch
                  id="prioritize-active-clickers"
                  checked={!!formData.prioritizeActiveClickers}
                  onCheckedChange={(value) => updateField("prioritizeActiveClickers", value)}
                  data-testid="switch-prioritize-active-clickers"
                />
              </div>
            </div>

            <AcquisitionPoolPanel
              enabled={!!formData.acquisitionPoolEnabled}
              percent={formData.acquisitionPoolPercent ?? 1}
              onEnabledChange={(value) => updateField("acquisitionPoolEnabled", value)}
              onPercentChange={(value) => updateField("acquisitionPoolPercent", value)}
              segmentIds={segmentIds}
              excludeSegmentIds={formData.excludeSegmentIds ?? []}
              campaignId={campaignId}
              campaignName={formData.name}
              clickTag={formData.clickTag}
              openTag={formData.openTag}
              unsubscribeTag={formData.unsubscribeTag}
              disabled={Boolean(campaign?.startedAt)}
            />

            {/* Step-by-step sending (Task #242) */}
            <div className="space-y-3 rounded-lg border p-4">
              <div className="space-y-1">
                <Label htmlFor="step-send-limit" className="text-base">Auto-pause after X emails processed</Label>
                <p className="text-xs text-muted-foreground">
                  The campaign pauses automatically once this many emails are processed. Leave empty to send the entire segment at once.
                </p>
              </div>
              <Input
                id="step-send-limit"
                type="number"
                min={1}
                placeholder="e.g. 5000 — leave empty for no limit"
                value={formData.stepSendLimit ?? ""}
                onChange={(e) => {
                  const v = e.target.value.trim();
                  updateField("stepSendLimit", v === "" ? null : Math.max(1, parseInt(v, 10) || 1));
                }}
                className="w-56"
                data-testid="input-step-send-limit"
              />
            </div>

            {/* Auto-resend to openers (Task #56). Hidden when editing a
                follow-up child — children cannot themselves spawn another. */}
            {!campaign?.parentCampaignId && (
              <div className="space-y-3 rounded-lg border p-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-1">
                    <Label htmlFor="follow-up-enabled" className="text-base">Auto-resend to openers</Label>
                    <p className="text-xs text-muted-foreground">
                      Automatically re-send this campaign to people who opened it.
                    </p>
                  </div>
                  <Switch
                    id="follow-up-enabled"
                    checked={!!formData.followUpEnabled}
                    onCheckedChange={(v) => updateField("followUpEnabled", v)}
                    data-testid="switch-follow-up-enabled"
                  />
                </div>
                {formData.followUpEnabled && (
                  <div className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor="follow-up-delay-hours">Delay (hours)</Label>
                      <Input
                        id="follow-up-delay-hours"
                        type="number"
                        min={1}
                        max={168}
                        value={formData.followUpDelayHours ?? 36}
                        onChange={(e) => updateField("followUpDelayHours", Number(e.target.value) || 36)}
                        className="w-32"
                        data-testid="input-follow-up-delay-hours"
                      />
                      <p className="text-xs text-muted-foreground">
                        Default 36 hours. Range 1-168 (7 days). Counted from when this campaign finishes sending.
                      </p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="follow-up-subject">Follow-up subject (optional)</Label>
                      <Input
                        id="follow-up-subject"
                        type="text"
                        placeholder={formData.subject ? `Defaults to: ${formData.subject}` : "Leave blank to reuse the original subject"}
                        maxLength={998}
                        value={formData.followUpSubject ?? ""}
                        onChange={(e) => updateField("followUpSubject", e.target.value || null)}
                        data-testid="input-follow-up-subject"
                      />
                      <p className="text-xs text-muted-foreground">
                        Override the subject line for the follow-up. Leave empty to reuse the original.
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}

            <Card>
              <CardContent className="p-4 space-y-3">
                <Label>Send Test Email</Label>
                <div className="flex gap-2">
                  <Input
                    type="email"
                    placeholder="test@example.com"
                    value={testEmail}
                    onChange={(e) => setTestEmail(e.target.value)}
                    className="flex-1"
                    data-testid="input-test-email"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={sendTestEmail}
                    disabled={sendingTest || !testEmail || !formData.mtaId || !formData.htmlContent}
                    data-testid="button-send-test"
                  >
                    {sendingTest ? (
                      <>Sending...</>
                    ) : (
                      <>
                        <Mail className="h-4 w-4 mr-2" />
                        Send Test
                      </>
                    )}
                  </Button>
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackInTest}
                    onChange={(e) => setTrackInTest(e.target.checked)}
                    data-testid="checkbox-track-in-test"
                  />
                  <span>
                    Apply open + click tracking to this test send (recipient must be a known subscriber)
                  </span>
                  {trackInTest && (
                    <span
                      className="ml-1 inline-flex items-center rounded-md bg-blue-100 dark:bg-blue-950/50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:text-blue-300"
                      data-testid="badge-tracked-preview"
                    >
                      Tracked
                    </span>
                  )}
                </label>
                <p className="text-xs text-muted-foreground">
                  Send a test email to verify your content before launching
                </p>
              </CardContent>
            </Card>

            {subscriberCount !== null && (
              <Card className="bg-primary/5 border-primary/20">
                <CardContent className="p-4">
                  <div className="flex items-center gap-4">
                    <Mail className="h-10 w-10 text-primary" />
                    <div>
                      <p className="text-sm text-muted-foreground">Ready to send to</p>
                      <p className="text-3xl font-bold text-primary">
                        {subscriberCount.toLocaleString()}
                      </p>
                      <p className="text-sm text-muted-foreground">subscribers</p>
                      {formData.excludeSegmentIds.length > 0 && (
                        <p className="text-xs text-muted-foreground" data-testid="text-exclusion-summary">
                          Excluding: {formData.excludeSegmentIds.map((id) => segments?.find((segment) => segment.id === id)?.name ?? "Segment").join(", ")}
                        </p>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}

            <OrangeLaunchCheckPanel mta={launchMta} check={launchOrangeCheck} isError={orangeChecks.isError} />
          </div>
        );

      default:
        return null;
    }
  };

  return (
    <div className="p-6 lg:p-8 space-y-6">
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="icon" onClick={() => navigate("/campaigns")}>
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-3xl font-bold tracking-tight">Edit Campaign</h1>
            {segmentIds.length ? (
              segmentIds.map((id) => <Link key={id} href={`/segments/${id}`}><Badge variant="outline" className="gap-1 cursor-pointer hover:bg-muted" data-testid="badge-header-segment">
                <Filter className="h-3 w-3" />{segments?.find((s) => s.id === id)?.name ?? "Segment"}
              </Badge></Link>)
            ) : (
              <Badge variant="outline" className="gap-1" data-testid="badge-header-segment">
                <Filter className="h-3 w-3" />
                All subscribers
              </Badge>
            )}
          </div>
          <p className="text-muted-foreground">
            Modify your email campaign settings
          </p>
        </div>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-2">
        {steps.map((step) => (
          <div
            key={step.id}
            className={`flex items-center gap-2 px-4 py-2 rounded-md cursor-pointer transition-colors whitespace-nowrap ${
              currentStep === step.id
                ? "bg-primary text-primary-foreground"
                : currentStep > step.id
                ? "bg-muted text-foreground"
                : "bg-muted/50 text-muted-foreground"
            }`}
            onClick={() => step.id <= currentStep && setCurrentStep(step.id)}
          >
            <step.icon className="h-4 w-4" />
            <span className="text-sm font-medium">{step.title}</span>
            {currentStep > step.id && <Check className="h-4 w-4" />}
          </div>
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {(() => {
              const StepIcon = steps[currentStep - 1].icon;
              return <StepIcon className="h-5 w-5" />;
            })()}
            {steps[currentStep - 1].title}
          </CardTitle>
          <CardDescription>
            Step {currentStep} of {steps.length}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {campaignId && <OrangeWanadooRiskSummary campaignId={campaignId} />}
          {renderStepContent()}
        </CardContent>
      </Card>

      <BrandUnsubscribeNotices notices={brandNotices} />

      <div className="flex items-center justify-between gap-4 flex-wrap">
        <Button
          variant="outline"
          onClick={prevStep}
          disabled={currentStep === 1}
          data-testid="button-prev-step"
        >
          <ArrowLeft className="h-4 w-4 mr-2" />
          Previous
        </Button>
        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={handleSaveDraft}
            disabled={updateMutation.isPending || processingImages}
            data-testid="button-save-draft"
          >
            {updateMutation.isPending ? "Saving..." : "Save Changes"}
          </Button>
          {currentStep < 5 ? (
            <Button
              onClick={nextStep}
              disabled={!isStepValid(currentStep) || brandCheckPending}
              data-testid="button-next-step"
            >
              {brandCheckPending ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Checking...
                </>
              ) : (
                <>
                  Next
                  <ArrowRight className="h-4 w-4 ml-2" />
                </>
              )}
            </Button>
          ) : (
            <Button
              onClick={handleSend}
              disabled={sendMutation.isPending || !isStepValid(currentStep) || processingImages || orangeChecks.launchCheckPending}
              data-testid="button-send-campaign"
            >
              {sendMutation.isPending
                ? "Starting..."
                : orangeChecks.launchCheckPending
                ? "Checking Orange..."
                : formData.scheduledAt
                ? "Schedule Campaign"
                : "Send Now"}
            </Button>
          )}
        </div>
      </div>

      <OrangeLaunchConfirmDialog
        open={orangeConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setOrangeConfirm(null);
        }}
        mtaName={orangeConfirmMtaName}
        check={orangeConfirm?.check}
        actionLabel={orangeConfirm?.form.scheduledAt ? "Schedule" : "Send now"}
        onConfirm={confirmOrangeLaunch}
      />
    </div>
  );
}
