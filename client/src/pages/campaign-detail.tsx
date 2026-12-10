import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useRoute, Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft,
  Mail,
  Server,
  Users,
  Clock,
  Zap,
  Eye,
  MousePointer2,
  BarChart3,
  CheckCircle2,
  AlertCircle,
  Pause,
  Tag,
  Pencil,
  RefreshCw,
  Timer,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Filter,
  Gauge,
} from "lucide-react";
import type { Campaign, CampaignWithSendState, Mta, Segment } from "@shared/schema";
import { CampaignProgress, computeProgressBreakdown } from "@/components/campaign-progress";
import { formatParisDateTime } from "@/lib/paris-time";
import { brandGuardNotice, brandGuardToast, campaignActionErrorMessage } from "@/lib/campaign-wizard";
import { OrangeWanadooRiskSummary } from "@/components/orange-wanadoo-risk-summary";
import { CampaignAcquisitionPoolCard } from "@/components/campaign-wizard/acquisition-pool-panel";

interface SnowballStatus {
  deferred: number;
  processed: number;
  ratio: number;
  threshold: number;
  minDeferred: number;
  sleepMs: number;
  disabled: boolean;
  throttledCount: number;
  isThrottling: boolean;
}

/** Pressure-guard auto-throttle banner (Task #156). Only renders when the
 *  sender is currently throttling this campaign OR has throttled it at
 *  least once during its lifetime — otherwise stays out of the way. */
function SnowballThrottleBanner({ campaignId }: { campaignId: string }) {
  const { data } = useQuery<SnowballStatus>({
    queryKey: ["/api/campaigns", campaignId, "snowball-status"],
    refetchInterval: 15_000,
  });
  if (!data || data.disabled) return null;
  if (!data.isThrottling && data.throttledCount === 0) return null;

  const ratioPct = (data.ratio * 100).toFixed(1);
  const thresholdPct = (data.threshold * 100).toFixed(0);

  return (
    <Card
      data-testid="card-snowball-throttle"
      className={
        data.isThrottling
          ? "border-yellow-500/60 bg-yellow-50 dark:bg-yellow-950/20"
          : "border-muted"
      }
    >
      <CardContent className="p-4 flex items-start gap-3 flex-wrap">
        <Gauge
          className={
            data.isThrottling
              ? "h-5 w-5 text-yellow-600 dark:text-yellow-400 shrink-0 mt-0.5"
              : "h-5 w-5 text-muted-foreground shrink-0 mt-0.5"
          }
        />
        <div className="flex-1 min-w-[240px]">
          <div className="flex items-center gap-2 flex-wrap">
            {data.isThrottling ? (
              <Badge
                variant="outline"
                className="border-yellow-500 text-yellow-700 dark:text-yellow-300"
                data-testid="badge-snowball-active"
              >
                Auto-throttled by pressure guard
              </Badge>
            ) : (
              <Badge variant="secondary" data-testid="badge-snowball-history">
                Pressure guard history
              </Badge>
            )}
            <Badge variant="secondary" data-testid="badge-snowball-throttle-count">
              Throttled {data.throttledCount.toLocaleString()} time
              {data.throttledCount === 1 ? "" : "s"}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground mt-2">
            {data.isThrottling
              ? `Sender is pausing briefly: deferred backlog is ${ratioPct}% of processed work, above the ${thresholdPct}% threshold. Sending will resume automatically once the queue drains.`
              : `Sender currently within healthy limits (deferred ratio ${ratioPct}%, threshold ${thresholdPct}%). The pressure guard has slowed this campaign down ${data.throttledCount.toLocaleString()} time${data.throttledCount === 1 ? "" : "s"} so far.`}
          </p>
          <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div data-testid="stat-snowball-ratio">
              <div className="text-muted-foreground">Current ratio</div>
              <div className="font-mono font-medium">{ratioPct}%</div>
            </div>
            <div data-testid="stat-snowball-threshold">
              <div className="text-muted-foreground">Threshold</div>
              <div className="font-mono font-medium">{thresholdPct}%</div>
            </div>
            <div data-testid="stat-snowball-deferred">
              <div className="text-muted-foreground">Deferred now</div>
              <div className="font-mono font-medium">{data.deferred.toLocaleString()}</div>
            </div>
            <div data-testid="stat-snowball-min-deferred">
              <div className="text-muted-foreground">Min. to throttle</div>
              <div className="font-mono font-medium">{data.minDeferred.toLocaleString()}</div>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/** Inject <base href> so relative image URLs (/campaigns/...) resolve against
 *  the current server instead of about:srcdoc when using srcDoc in an iframe. */
function withBaseHref(html: string): string {
  const base = `<base href="${window.location.origin}/">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}${base}`);
  }
  return `${base}${html}`;
}

interface ErrorSummaryItem {
  message: string;
  count: number;
}

interface ErrorLog {
  id: string;
  email: string | null;
  message: string;
  timestamp: string;
  details?: string | null;
}

interface CampaignErrorsResponse {
  pauseReason: string | null;
  errors: ErrorLog[];
  total: number;
  page: number;
  limit: number;
  summary: ErrorSummaryItem[];
}

function CampaignStatusBadge({ status }: { status: string }) {
  const variants: Record<string, { variant: "default" | "secondary" | "destructive" | "outline"; icon: React.ReactNode; className?: string }> = {
    draft: { variant: "secondary", icon: <Clock className="h-3 w-3" /> },
    scheduled: { variant: "outline", icon: <Clock className="h-3 w-3" />, className: "border-blue-500 text-blue-600" },
    sending: { variant: "default", icon: <Mail className="h-3 w-3" /> },
    completed: { variant: "secondary", icon: <CheckCircle2 className="h-3 w-3" />, className: "bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300" },
    paused: { variant: "outline", icon: <Pause className="h-3 w-3" />, className: "border-yellow-500 text-yellow-600" },
    failed: { variant: "destructive", icon: <AlertCircle className="h-3 w-3" /> },
  };

  const config = variants[status] || variants.draft;

  return (
    <Badge variant={config.variant} className={`gap-1 ${config.className || ""}`}>
      {config.icon}
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </Badge>
  );
}

function StepPauseResults({ campaign }: { campaign: CampaignWithSendState }) {
  if (campaign.status !== "paused" || campaign.pauseReason !== "step_limit") return null;
  const state = campaign.sendState;
  const stats = [
    ["Processed total", state.processed, "stat-step-processed"],
    ["Finalized", state.finalized, "stat-step-finalized"],
    ["Sent", state.sent, "stat-step-sent"],
    ["Failed", state.failed, "stat-step-failed"],
    ["Pending", state.pending, "stat-step-pending"],
    ["Deferred", state.deferred, "stat-step-deferred"],
  ] as const;

  return (
    <Card data-testid="card-step-pause-results" className="border-yellow-500/50">
      <CardHeader>
        <div className="flex items-center gap-2 flex-wrap">
          <Pause className="h-5 w-5 text-yellow-600" />
          <CardTitle>Campaign results at this pause</CardTitle>
          <Badge variant="outline" data-testid="badge-step-threshold">
            {(campaign.stepProcessedCount ?? 0).toLocaleString()} / {(campaign.stepSendLimit ?? 0).toLocaleString()} this step
          </Badge>
        </div>
        <CardDescription>
          The processing limit was reached. Processed contacts include finalized sends and contacts that are still pending,
          including those temporarily deferred by the Marketing Pressure Guard.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {stats.map(([label, value, testId]) => (
            <div key={label} className="rounded-lg border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className="text-xl font-semibold tabular-nums" data-testid={testId}>
                {value.toLocaleString()}
              </div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Deferred contacts are already included in Pending and are not counted twice.
        </p>
      </CardContent>
    </Card>
  );
}

const sendingSpeedLabels: Record<string, string> = {
  drip: "Drip (100 emails/min)",
  very_slow: "Very Slow (250 emails/min)",
  slow: "Slow (500 emails/min)",
  medium: "Medium (1,000 emails/min)",
  fast: "Fast (2,000 emails/min)",
  godzilla: "Godzilla (3,000 emails/min)",
};

// Auto-resend (Task #56) helper card. Fetches the linked counterpart so we
// can render contextual labels ("Follow-up of {parent name}", "Follow-up
// scheduled for {date}"). Renders nothing when there is no link.
function FollowUpLinkCard({ campaign }: { campaign: Campaign }) {
  const linkedId = campaign.parentCampaignId ?? campaign.followUpCampaignId;
  const isParentView = !!campaign.followUpCampaignId && !campaign.parentCampaignId;
  const { data: linked } = useQuery<Campaign>({
    queryKey: ["/api/campaigns", linkedId],
    enabled: !!linkedId,
  });
  if (!linkedId) return null;
  if (campaign.parentCampaignId) {
    return (
      <Card data-testid="card-followup-link">
        <CardContent className="p-4 flex items-center justify-between gap-4 flex-wrap">
          <div>
            <Badge variant="secondary" className="mb-1">
              {linked ? `Follow-up of ${linked.name}` : "Follow-up to opener"}
            </Badge>
            <p className="text-sm text-muted-foreground">
              This campaign was auto-sent to people who opened the original.
            </p>
          </div>
          <Link href={`/campaigns/${campaign.parentCampaignId}`}>
            <Button variant="outline" size="sm" data-testid="link-parent-campaign">
              View original
            </Button>
          </Link>
        </CardContent>
      </Card>
    );
  }
  if (isParentView) {
    const when = linked?.scheduledAt ? formatParisDateTime(linked.scheduledAt) : null;
    return (
      <Card data-testid="card-followup-link">
        <CardContent className="p-4 flex items-center justify-between gap-4 flex-wrap">
          <div>
            <Badge variant="outline" className="mb-1">
              {when ? `Follow-up scheduled for ${when}` : "Follow-up scheduled"}
            </Badge>
            <p className="text-sm text-muted-foreground">
              {linked?.status === "completed"
                ? "The follow-up to openers has finished sending."
                : "A follow-up to openers has been spawned for this campaign."}
            </p>
          </div>
          <Link href={`/campaigns/${campaign.followUpCampaignId}`}>
            <Button variant="outline" size="sm" data-testid="link-followup-campaign">
              View follow-up
            </Button>
          </Link>
        </CardContent>
      </Card>
    );
  }
  return null;
}

export default function CampaignDetail() {
  const [, params] = useRoute("/campaigns/:id");
  const campaignId = params?.id;
  const { toast } = useToast();
  const [errorsPage, setErrorsPage] = useState(1);
  const ERRORS_PER_PAGE = 50;

  const { data: campaign, isLoading: campaignLoading } = useQuery<CampaignWithSendState>({
    queryKey: ["/api/campaigns", campaignId],
    enabled: !!campaignId,
    refetchInterval: (query) => {
      const current = query.state.data as CampaignWithSendState | undefined;
      return current?.status === "sending" || current?.status === "paused" ? 10_000 : false;
    },
  });

  const { data: mtas } = useQuery<Mta[]>({
    queryKey: ["/api/mtas"],
  });

  const { data: segments } = useQuery<Segment[]>({
    queryKey: ["/api/segments"],
  });

  const { data: errorsData, isLoading: errorsLoading } = useQuery<CampaignErrorsResponse>({
    queryKey: ["/api/campaigns", campaignId, "errors", errorsPage],
    queryFn: async () => {
      const res = await fetch(`/api/campaigns/${campaignId}/errors?page=${errorsPage}&limit=${ERRORS_PER_PAGE}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch errors");
      return res.json();
    },
    enabled: !!campaignId && (campaign?.failedCount ?? 0) > 0,
  });

  const retryFailedMutation = useMutation<{ campaign: Campaign; resetCount: number }, Error>({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/campaigns/${campaignId}/retry-failed`);
      return res.json() as Promise<{ campaign: Campaign; resetCount: number }>;
    },
    onSuccess: (data) => {
      toast({
        title: "Retry queued",
        description: `${data.resetCount ?? 0} failed send(s) have been re-queued.`,
      });
      // Brand-unsubscribe notice (alert only): the retry is queued regardless.
      const guard = brandGuardNotice(data);
      if (guard) toast(brandGuardToast(guard));
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns", campaignId] });
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns", campaignId, "errors"] });
    },
    onError: (err) => {
      toast({
        title: "Retry failed",
        description: campaignActionErrorMessage(err, "Could not queue retry."),
        variant: "destructive",
      });
    },
  });

  const mta = mtas?.find(m => m.id === campaign?.mtaId);
  const segmentIds = campaign?.segmentIds ?? (campaign?.segmentId ? [campaign.segmentId] : []);
  const excludeSegmentIds = campaign?.excludeSegmentIds
    ?? (campaign?.excludeSegmentId ? [campaign.excludeSegmentId] : []);

  const totalErrorPages = errorsData ? Math.ceil(errorsData.total / ERRORS_PER_PAGE) : 0;

  if (campaignLoading) {
    return (
      <div className="p-6 lg:p-8 space-y-6">
        <Skeleton className="h-10 w-48" />
        <div className="grid gap-6 md:grid-cols-2">
          <Skeleton className="h-64" />
          <Skeleton className="h-64" />
        </div>
      </div>
    );
  }

  if (!campaign) {
    return (
      <div className="p-6 lg:p-8">
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <AlertCircle className="h-16 w-16 text-muted-foreground/50 mb-4" />
          <h3 className="text-lg font-semibold mb-2">Campaign not found</h3>
          <p className="text-muted-foreground max-w-md mb-4">
            The campaign you're looking for doesn't exist or has been deleted.
          </p>
          <Link href="/campaigns">
            <Button>
              <ArrowLeft className="h-4 w-4 mr-2" />
              Back to Campaigns
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 lg:p-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-4">
          <Link href="/campaigns">
            <Button variant="ghost" size="icon" data-testid="button-back">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div>
            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="text-2xl font-bold tracking-tight" data-testid="text-campaign-name">
                {campaign.name}
              </h1>
              <CampaignStatusBadge status={campaign.status} />
              {segmentIds.length ? (
                segmentIds.map((id) => (
                  <Link key={id} href={`/segments/${id}`}>
                    <Badge
                      variant="outline"
                      className="gap-1 cursor-pointer hover:bg-muted"
                      data-testid="badge-header-segment"
                    >
                      <Filter className="h-3 w-3" />
                      {segments?.find((segment) => segment.id === id)?.name ?? "Segment"}
                    </Badge>
                  </Link>
                ))
              ) : (
                <Badge variant="outline" className="gap-1" data-testid="badge-header-segment">
                  <Filter className="h-3 w-3" />
                  All subscribers
                </Badge>
              )}
            </div>
            <p className="text-muted-foreground" data-testid="text-campaign-subject">
              {campaign.subject}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {campaign.status === "draft" && (
            <Link href={`/campaigns/${campaign.id}/edit`}>
              <Button variant="outline" data-testid="button-edit-campaign">
                <Pencil className="h-4 w-4 mr-2" />
                Edit Campaign
              </Button>
            </Link>
          )}
          <Link href={`/campaigns/${campaign.id}/queue`}>
            <Button variant="outline" data-testid="button-view-queue">
              <Clock className="h-4 w-4 mr-2" />
              Send Queue
            </Button>
          </Link>
          <Link href={`/analytics/${campaign.id}`}>
            <Button data-testid="button-view-analytics">
              <BarChart3 className="h-4 w-4 mr-2" />
              View Analytics
            </Button>
          </Link>
        </div>
      </div>

      {/* Task #164 — mirror the campaigns-list stacked progress bar
          prominently at the top of the detail page so users see send
          progress at a glance without scrolling to the Statistics card. */}
      <Card data-testid="card-campaign-progress">
        <CardContent className="p-6">
          <div className="flex items-center justify-between gap-4 mb-3">
            <h2 className="text-sm font-medium text-muted-foreground uppercase tracking-wide">
              Send Progress
            </h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {/* Reuse computeProgressBreakdown so the numerator /
                  denominator match the bar exactly — both apply the
                  drift detector AND the held ⊂ pending de-overlap. */}
              {(() => {
                const b = computeProgressBreakdown({
                  sentCount: campaign.sendState.sent,
                  failedCount: campaign.sendState.failed,
                  pendingCount: campaign.sendState.pending,
                  heldCount: campaign.sendState.deferred,
                  status: campaign.status,
                });
                return `${b.finalized.toLocaleString()} / ${b.total.toLocaleString()}`;
              })()}
            </span>
          </div>
          <CampaignProgress
            sentCount={campaign.sendState.sent}
            failedCount={campaign.sendState.failed}
            pendingCount={campaign.sendState.pending}
            heldCount={campaign.sendState.deferred}
            status={campaign.status}
            size="lg"
            className="w-full"
            testId="progress-campaign-detail"
          />
        </CardContent>
      </Card>

      <OrangeWanadooRiskSummary campaignId={campaignId} />
      <CampaignAcquisitionPoolCard campaignId={campaignId} />

      <StepPauseResults campaign={campaign} />

      {/* Auto-resend (Task #56) — show linked counterpart when present so the
          user can jump between parent and follow-up child in one click. The
          linked campaign data is fetched on demand so we can render concrete
          "of {parent name}" / "scheduled for {date}" labels per spec. */}
      <FollowUpLinkCard campaign={campaign} />

      {/* Snowball auto-throttle status (Task #156). Hidden when the
          pressure guard has never engaged for this campaign so the page
          stays clean for healthy sends. */}
      {campaignId && <SnowballThrottleBanner campaignId={campaignId} />}

      {/* Auto-resend (Task #56) — surface the configured-but-not-yet-spawned
          state too so users see the follow-up promise before sending. */}
      {!campaign.followUpCampaignId && !campaign.parentCampaignId && campaign.followUpEnabled && (
        <Card data-testid="card-followup-pending">
          <CardContent className="p-4 flex items-center gap-3">
            <Badge variant="outline">Follow-up enabled</Badge>
            <p className="text-sm text-muted-foreground">
              A follow-up to openers will be created {campaign.followUpDelayHours ?? 36}h after this campaign finishes sending.
            </p>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Mail className="h-5 w-5" />
              Email Details
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3">
              <div className="flex justify-between">
                <span className="text-muted-foreground">From Name</span>
                <span className="font-medium" data-testid="text-from-name">{campaign.fromName}</span>
              </div>
              <Separator />
              <div className="flex justify-between">
                <span className="text-muted-foreground">From Email</span>
                <span className="font-medium" data-testid="text-from-email">{campaign.fromEmail}</span>
              </div>
              <Separator />
              <div className="flex justify-between">
                <span className="text-muted-foreground">Reply To</span>
                <span className="font-medium" data-testid="text-reply-email">{campaign.replyEmail || "-"}</span>
              </div>
              <Separator />
              <div className="flex justify-between">
                <span className="text-muted-foreground">Preheader</span>
                <span className="font-medium text-right max-w-[200px] truncate" data-testid="text-preheader">
                  {campaign.preheader || "-"}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Server className="h-5 w-5" />
              Sending Configuration
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3">
              <div className="flex justify-between">
                <span className="text-muted-foreground">MTA Server</span>
                <span className="font-medium" data-testid="text-mta">{mta?.name || "Unknown"}</span>
              </div>
              <Separator />
              {excludeSegmentIds.length > 0 && (
                <>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-muted-foreground">Exclusions</span>
                    <span className="font-medium text-right" data-testid="text-exclusion-segments">
                      {excludeSegmentIds
                        .map((id) => segments?.find((segment) => segment.id === id)?.name || "Unknown")
                        .join(", ")}
                    </span>
                  </div>
                  <Separator />
                </>
              )}
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Audience</span>
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-muted-foreground" />
                  {segmentIds.length ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      {segmentIds.map((id) => (
                        <Link key={id} href={`/segments/${id}`}>
                          <span
                            className="font-medium hover:text-primary hover:underline"
                            data-testid="text-segment"
                          >
                            {segments?.find((segment) => segment.id === id)?.name || "Unknown"}
                          </span>
                        </Link>
                      ))}
                    </div>
                  ) : (
                    <span className="font-medium" data-testid="text-segment">
                      All subscribers
                    </span>
                  )}
                </div>
              </div>
              <Separator />
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Sending Speed</span>
                <div className="flex items-center gap-2">
                  <Zap className="h-4 w-4 text-muted-foreground" />
                  <span className="font-medium" data-testid="text-speed">
                    {sendingSpeedLabels[campaign.sendingSpeed] || campaign.sendingSpeed}
                  </span>
                </div>
              </div>
              <Separator />
              <div className="flex justify-between">
                <span className="text-muted-foreground">Scheduled</span>
                <span className="font-medium" data-testid="text-scheduled">
                  {campaign.scheduledAt
                    ? formatParisDateTime(campaign.scheduledAt)
                    : "Not scheduled"}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Eye className="h-5 w-5" />
              Tracking Settings
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3">
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Track Opens</span>
                <Badge variant={campaign.trackOpens ? "default" : "secondary"}>
                  {campaign.trackOpens ? "Enabled" : "Disabled"}
                </Badge>
              </div>
              <Separator />
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Track Clicks</span>
                <Badge variant={campaign.trackClicks ? "default" : "secondary"}>
                  {campaign.trackClicks ? "Enabled" : "Disabled"}
                </Badge>
              </div>
              <Separator />
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Open Tag</span>
                {campaign.openTag ? (
                  <Badge variant="outline" className="gap-1">
                    <Tag className="h-3 w-3" />
                    {campaign.openTag}
                  </Badge>
                ) : (
                  <span className="text-muted-foreground">-</span>
                )}
              </div>
              <Separator />
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Click Tag</span>
                {campaign.clickTag ? (
                  <Badge variant="outline" className="gap-1">
                    <Tag className="h-3 w-3" />
                    {campaign.clickTag}
                  </Badge>
                ) : (
                  <span className="text-muted-foreground">-</span>
                )}
              </div>
              <Separator />
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Unsubscribe Tag</span>
                {campaign.unsubscribeTag ? (
                  <Badge variant="outline" className="gap-1">
                    <Tag className="h-3 w-3" />
                    {campaign.unsubscribeTag}
                  </Badge>
                ) : (
                  <span className="text-muted-foreground">-</span>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BarChart3 className="h-5 w-5" />
              Statistics
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="text-center p-4 bg-muted/50 rounded-lg">
                <div className="text-3xl font-bold text-foreground" data-testid="stat-sent">
                  {campaign.sendState.sent.toLocaleString()}
                </div>
                <div className="text-sm text-muted-foreground">Emails Sent</div>
              </div>
              <div className="text-center p-4 bg-muted/50 rounded-lg">
                <div className="text-3xl font-bold text-destructive" data-testid="stat-failed">
                  {campaign.sendState.failed.toLocaleString()}
                </div>
                <div className="text-sm text-muted-foreground">Failed</div>
              </div>
            </div>
            {(campaign.retryUntil || (campaign.autoRetryCount ?? 0) > 0) && (
              <div className="border rounded-lg p-3 space-y-2" data-testid="retry-status">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <RefreshCw className="h-4 w-4" />
                  Auto-Retry
                </div>
                {(campaign.autoRetryCount ?? 0) > 0 && (
                  <div className="flex justify-between items-center text-sm">
                    <span className="text-muted-foreground">Auto-retry attempts</span>
                    <Badge
                      variant={(campaign.autoRetryCount ?? 0) >= 3 ? "destructive" : "outline"}
                      className="gap-1"
                      data-testid="badge-auto-retry-count"
                    >
                      {campaign.autoRetryCount ?? 0} / 3
                    </Badge>
                  </div>
                )}
                {campaign.retryUntil && (
                  <>
                    <div className="flex justify-between items-center text-sm">
                      <span className="text-muted-foreground flex items-center gap-1">
                        <Timer className="h-3 w-3" />
                        Retry Window
                      </span>
                      {new Date(campaign.retryUntil) > new Date() ? (
                        <Badge variant="outline" className="gap-1 border-blue-500 text-blue-600">
                          Active
                        </Badge>
                      ) : (
                        <Badge variant="secondary" className="gap-1">
                          Expired
                        </Badge>
                      )}
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">Retries Until</span>
                      <span className="font-medium">
                        {formatParisDateTime(campaign.retryUntil)}
                      </span>
                    </div>
                  </>
                )}
                {campaign.failedCount > 0 && (campaign.autoRetryCount ?? 0) < 3 && (
                  <p className="text-xs text-muted-foreground">
                    Failed sends are retried automatically (up to 3 times) before requiring manual action.
                  </p>
                )}
                {(campaign.autoRetryCount ?? 0) >= 3 && campaign.failedCount > 0 && (
                  <p className="text-xs text-destructive">
                    Auto-retry limit reached. Use "Retry Failed Sends" to try again manually.
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ── Failed Sends ──────────────────────────────────────────── */}
      {campaign.failedCount > 0 && (
        <Card data-testid="card-failed-sends">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="flex items-center gap-2">
                  <AlertCircle className="h-5 w-5 text-destructive" />
                  Failed Sends
                  <Badge variant="destructive" data-testid="badge-failed-count">
                    {campaign.failedCount.toLocaleString()}
                  </Badge>
                </CardTitle>
                <CardDescription className="mt-1">
                  These recipients did not receive the email. You can retry them without
                  re-sending to subscribers who already received it.
                </CardDescription>
              </div>
              <Button
                variant="outline"
                onClick={() => retryFailedMutation.mutate()}
                disabled={retryFailedMutation.isPending}
                data-testid="button-retry-failed"
                className="shrink-0"
              >
                <RotateCcw className={`h-4 w-4 mr-2 ${retryFailedMutation.isPending ? "animate-spin" : ""}`} />
                {retryFailedMutation.isPending ? "Queuing…" : "Retry Failed Sends"}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Error summary — grouped by reason */}
            {errorsData && errorsData.summary.length > 0 && (
              <div data-testid="table-error-summary">
                <h4 className="text-sm font-semibold mb-2 text-muted-foreground uppercase tracking-wide">
                  Failure Reasons
                </h4>
                <div className="rounded-md border overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/50">
                      <tr>
                        <th className="text-left px-4 py-2 font-medium">Error</th>
                        <th className="text-right px-4 py-2 font-medium w-24">Count</th>
                      </tr>
                    </thead>
                    <tbody>
                      {errorsData.summary.map((item, i) => (
                        <tr key={i} className="border-t" data-testid={`row-error-summary-${i}`}>
                          <td className="px-4 py-2 text-muted-foreground break-all">{item.message}</td>
                          <td className="px-4 py-2 text-right font-mono">
                            <Badge variant="secondary">{item.count.toLocaleString()}</Badge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Individual failed emails */}
            <div data-testid="table-failed-emails">
              <h4 className="text-sm font-semibold mb-2 text-muted-foreground uppercase tracking-wide">
                Failed Emails
                <span className="ml-2 font-normal normal-case">
                  ({campaign.failedCount.toLocaleString()} total)
                </span>
              </h4>

              {errorsLoading ? (
                <div className="space-y-2">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <Skeleton key={i} className="h-10 w-full" />
                  ))}
                </div>
              ) : errorsData && errorsData.errors.length > 0 ? (
                <>
                  <div className="rounded-md border overflow-hidden">
                    <table className="w-full text-sm">
                      <thead className="bg-muted/50">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Email</th>
                          <th className="text-left px-4 py-2 font-medium">Error</th>
                          <th className="text-right px-4 py-2 font-medium w-40">Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {errorsData.errors.map((log) => (
                          <tr key={log.id} className="border-t" data-testid={`row-failed-email-${log.id}`}>
                            <td className="px-4 py-2 font-mono text-xs">{log.email || "—"}</td>
                            <td className="px-4 py-2 text-muted-foreground text-xs break-all max-w-xs">
                              {log.message}
                            </td>
                            <td className="px-4 py-2 text-right text-xs text-muted-foreground whitespace-nowrap">
                              {new Date(log.timestamp).toLocaleString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Pagination */}
                  {totalErrorPages > 1 && (
                    <div className="flex items-center justify-between pt-2">
                      <span className="text-xs text-muted-foreground">
                        Page {errorsPage} of {totalErrorPages}
                      </span>
                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setErrorsPage(p => Math.max(1, p - 1))}
                          disabled={errorsPage <= 1}
                          data-testid="button-errors-prev"
                        >
                          <ChevronLeft className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setErrorsPage(p => Math.min(totalErrorPages, p + 1))}
                          disabled={errorsPage >= totalErrorPages}
                          data-testid="button-errors-next"
                        >
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-sm text-muted-foreground py-4 text-center" data-testid="text-no-error-logs">
                  {campaign.failedCount > 0
                    ? `No detailed error logs available — they may have been cleared by the maintenance job. The ${campaign.failedCount.toLocaleString()} failed sends are still queued and can be retried.`
                    : "No detailed error logs found."}
                </p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Email Content Preview ───────────────────────────────── */}
      <Card>
        <CardHeader>
          <CardTitle>Email Content Preview</CardTitle>
          <CardDescription>Preview of the email HTML content</CardDescription>
        </CardHeader>
        <CardContent>
          {campaign.htmlContent ? (
            <div className="border rounded-lg overflow-hidden bg-[#fdfcf7]">
              <iframe
                srcDoc={withBaseHref(campaign.htmlContent)}
                className="w-full min-h-[500px] border-0"
                title="Email Preview"
                sandbox="allow-same-origin"
                data-testid="iframe-email-preview"
              />
            </div>
          ) : (
            <div className="flex items-center justify-center py-16 text-muted-foreground">
              No HTML content available
            </div>
          )}
        </CardContent>
      </Card>

      {(campaign.unsubscribeText || campaign.companyAddress) && (
        <Card>
          <CardHeader>
            <CardTitle>Footer Information</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {campaign.unsubscribeText && (
              <div>
                <span className="text-sm text-muted-foreground">Unsubscribe Text</span>
                <p className="font-medium">{campaign.unsubscribeText}</p>
              </div>
            )}
            {campaign.companyAddress && (
              <div>
                <span className="text-sm text-muted-foreground">Company Address</span>
                <p className="font-medium whitespace-pre-wrap">{campaign.companyAddress}</p>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
