import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Check, ChevronsUpDown, Plus, Tag, Mail, Calendar, Globe, Layers, X, Activity, Sparkles, RefreshCw, Loader2, Lock } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { RefBrandInput } from "@/components/ref-brand-input";
import type { SegmentCondition, SegmentGroup, SegmentRulesV2, SegmentSimilarity } from "@shared/schema";
import {
  fieldOperatorsV2,
  operatorLabelsV2,
  migrateRulesV1toV2,
  SENT_RECENCY_DEFAULT_DAYS,
  makeMandatoryDelCondition,
  isMandatoryDelCondition,
  ensureMandatoryDelRule,
} from "@shared/schema";
import { useEffect, useRef, useState } from "react";

export const fieldLabels: Record<string, string> = {
  tags: "Tags",
  refs: "Refs",
  email: "Email",
  date_added: "Date Added",
  ip_address: "IP Address",
  engagement: "Engagement",
};

export const fieldIcons: Record<string, typeof Tag> = {
  tags: Tag,
  refs: Layers,
  email: Mail,
  date_added: Calendar,
  ip_address: Globe,
  engagement: Activity,
};

export const unaryOperators = [
  "is_empty",
  "is_not_empty",
  "has_any_tag",
  "has_no_tags",
  "has_any_ref",
  "has_no_refs",
  "engaged_recently",
  "not_engaged_recently",
  "engaged_lapsed",
  "dormant",
  "clicked_recently",
  "top_active_clicker",
  "ultra_active_clicker",
  "not_opened_from_bot_ip",
];

export function makeEmptyCondition(): SegmentCondition {
  return { type: "condition", field: "email", operator: "contains", value: "", value2: null };
}

export function makeEmptyGroup(): SegmentGroup {
  return { type: "group", combinator: "AND", children: [makeEmptyCondition()] };
}

export function defaultRootGroup(): SegmentGroup {
  return {
    type: "group",
    combinator: "AND",
    children: [makeMandatoryDelCondition(), makeEmptyCondition()],
  };
}

export function getRulesAsV2(rules: unknown): SegmentGroup {
  if (rules && typeof rules === "object" && (rules as any).version === 2) {
    return ensureMandatoryDelRule(rules as SegmentRulesV2).root;
  }
  if (Array.isArray(rules) && rules.length > 0) {
    return ensureMandatoryDelRule(migrateRulesV1toV2(rules)).root;
  }
  return defaultRootGroup();
}

export const sentRecencyOperators = ["sent_in_last_days", "not_sent_in_last_days"];

export function isConditionValid(c: SegmentCondition): boolean {
  if (unaryOperators.includes(c.operator)) return true;
  if (c.operator === "unsubscribed_from_fewer_campaigns" || sentRecencyOperators.includes(c.operator)) {
    return typeof c.value === "string" && /^[1-9]\d*$/.test(c.value.trim());
  }
  if (typeof c.value === "string") return c.value.trim().length > 0;
  if (Array.isArray(c.value)) return c.value.length > 0;
  return false;
}

export function isSimilarityValid(rule: SegmentSimilarity): boolean {
  return Boolean(
    rule.sourceRef.trim()
    && rule.analysisId
    && rule.analyzedAt
    && rule.resolvedRefs.length > 0
    && rule.resolvedRefs.length <= 3,
  );
}

export function hasValidCondition(group: SegmentGroup): boolean {
  for (const child of group.children) {
    if (child.type === "similarity" && isSimilarityValid(child)) return true;
    if (
      child.type === "condition"
      && isConditionValid({ ...child, value2: child.value2 ?? null })
    ) return true;
    if (child.type === "group" && hasValidCondition(child)) return true;
  }
  return false;
}

export function hasInvalidSimilarity(group: SegmentGroup): boolean {
  return group.children.some((child) => (
    child.type === "similarity"
      ? !isSimilarityValid(child)
      : child.type === "group" && hasInvalidSimilarity(child)
  ));
}

type SimilarityAnalysisResponse = {
  analysisId: string;
  sourceRef: string;
  analyzedAt: string;
  resolvedRefs: string[];
  candidates: SegmentSimilarity["candidates"];
  sourceCount: number;
  referenceCount: number;
  status: "ready" | "insufficient_source" | "no_reliable_affinity";
  calibration: "production-v1";
  methodology: string;
  cached: boolean;
};

function SimilarityRow({
  rule,
  onChange,
  onRemove,
  testIdPrefix,
}: {
  rule: SegmentSimilarity;
  onChange: (rule: SegmentSimilarity) => void;
  onRemove: () => void;
  testIdPrefix: string;
}) {
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const requestGeneration = useRef(0);
  const mounted = useRef(true);
  const latestRule = useRef(rule);
  const latestOnChange = useRef(onChange);
  latestRule.current = rule;
  latestOnChange.current = onChange;
  useEffect(() => () => {
    mounted.current = false;
    requestGeneration.current += 1;
  }, []);

  const analyze = async (refresh: boolean) => {
    const sourceRef = rule.sourceRef.trim();
    if (!sourceRef) {
      setMessage("Enter the exact-case source ref first.");
      return;
    }
    const generation = ++requestGeneration.current;
    const ruleId = rule.ruleId;
    setLoading(true);
    setMessage(null);
    try {
      const response = await apiRequest("POST", "/api/segments/ref-similarity-analysis", { sourceRef, refresh });
      const result = await response.json() as SimilarityAnalysisResponse;
      if (!mounted.current || requestGeneration.current !== generation || latestRule.current.ruleId !== ruleId
          || latestRule.current.sourceRef.trim() !== sourceRef) return;
      if (result.status !== "ready") {
        setMessage(result.status === "insufficient_source"
          ? `Insufficient data: ${result.sourceCount.toLocaleString()} source subscribers (minimum: 100).`
          : "No statistically reliable affinity met the calibrated thresholds.");
        latestOnChange.current({
          ...latestRule.current,
          sourceRef,
          analysisId: "",
          resolvedRefs: [],
          analyzedAt: "",
          candidates: [],
          calibration: "production-v1",
        } as SegmentSimilarity);
        return;
      }
      latestOnChange.current({
        type: "similarity",
        ruleId,
        sourceRef: result.sourceRef,
        analysisId: result.analysisId,
        resolvedRefs: result.resolvedRefs,
        analyzedAt: result.analyzedAt,
        candidates: result.candidates,
        calibration: result.calibration,
      });
      setMessage(result.cached ? "Cached bounded analysis reused." : "Fresh bounded analysis saved.");
    } catch (error) {
      if (mounted.current && requestGeneration.current === generation) {
        setMessage(error instanceof Error ? error.message : "Similarity analysis failed.");
      }
    } finally {
      if (mounted.current && requestGeneration.current === generation) setLoading(false);
    }
  };

  return (
    <div className="w-full rounded-md border border-primary/30 bg-primary/5 p-3 space-y-3" data-testid={`${testIdPrefix}-similarity`}>
      <div className="flex items-center gap-2 flex-wrap">
        <Sparkles className="h-4 w-4 text-primary" />
        <span className="font-medium text-sm">Similar to</span>
        <Input
          value={rule.sourceRef}
          placeholder="Exact-case source ref"
          className="min-w-[180px] flex-1 bg-background"
          onChange={(event) => {
            requestGeneration.current += 1;
            setLoading(false);
            onChange({
            ...latestRule.current,
            sourceRef: event.target.value,
            analysisId: "",
            resolvedRefs: [],
            analyzedAt: "",
            candidates: [],
          } as SegmentSimilarity);
          }}
          data-testid={`${testIdPrefix}-source-ref`}
        />
        <Button type="button" variant="outline" size="sm" onClick={() => analyze(Boolean(rule.analysisId))} disabled={loading}>
          {loading ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : rule.analysisId ? <RefreshCw className="mr-1 h-4 w-4" /> : <Sparkles className="mr-1 h-4 w-4" />}
          {rule.analysisId ? "Recalculate" : "Analyze"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={() => {
            mounted.current = false;
            requestGeneration.current += 1;
            onRemove();
          }}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Production-calibrated: common and additional support ≥ max(20, 0.5% of source), lift ≥ 1.25, with non-overlapping 95% confidence bounds.
      </p>
      {rule.candidates.length > 0 && (
        <div className="space-y-1">
          {rule.candidates.map((candidate) => (
            <div key={candidate.ref} className="grid grid-cols-2 items-center gap-1 rounded bg-background px-2 py-1 text-xs sm:grid-cols-[1fr_1fr_1fr_1fr_1fr_0.8fr_auto]">
              <strong>{candidate.ref}</strong>
              <span>common {candidate.commonCount.toLocaleString()}</span>
              <span>additional {candidate.additionalCount.toLocaleString()}</span>
              <span>source {(candidate.sourceFrequency * 100).toFixed(2)}%</span>
              <span>outside source {(candidate.referenceFrequency * 100).toFixed(2)}%</span>
              <span>lift {candidate.lift.toFixed(2)}×</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 justify-self-end"
                disabled={rule.candidates.length === 1}
                title={rule.candidates.length === 1 ? "Remove the whole Similar to block instead" : `Remove ${candidate.ref}`}
                aria-label={`Remove ${candidate.ref}`}
                onClick={() => {
                  const current = latestRule.current;
                  latestOnChange.current({
                    ...current,
                    resolvedRefs: current.resolvedRefs.filter((ref) => ref !== candidate.ref),
                    candidates: current.candidates.filter((item) => item.ref !== candidate.ref),
                  });
                }}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">
            Matches any resolved ref and always excludes subscribers carrying “{rule.sourceRef}”. DEL is ignored by analysis. Another OR branch can still widen the complete segment.
          </p>
          <p className="text-xs text-muted-foreground">Analyzed {new Date(rule.analyzedAt).toLocaleString()}</p>
        </div>
      )}
      {message && <p className="text-xs text-muted-foreground" role="status">{message}</p>}
    </div>
  );
}

interface RecentSentCampaign {
  id: string;
  name: string;
  firstSendAt: string;
  status: string;
}

export function recentSentCampaignsUrl(selectedCampaignId: string): string {
  return selectedCampaignId
    ? `/api/campaigns/recent-sent?include=${encodeURIComponent(selectedCampaignId)}`
    : "/api/campaigns/recent-sent";
}

function RecentSentCampaignSelect({
  value,
  onChange,
  testId,
}: {
  value: string;
  onChange: (value: string) => void;
  testId: string;
}) {
  const [open, setOpen] = useState(false);
  const requestUrl = recentSentCampaignsUrl(value);
  const { data, isLoading, isError } = useQuery<{ campaigns: RecentSentCampaign[] }>({
    queryKey: ["/api/campaigns/recent-sent", value || null],
    queryFn: async () => (await apiRequest("GET", requestUrl)).json(),
    staleTime: 60_000,
  });
  const campaigns = data?.campaigns ?? [];
  const selectedCampaignMissing =
    Boolean(value) && !campaigns.some((campaign) => campaign.id === value);
  const selectedCampaign = campaigns.find((campaign) => campaign.id === value);
  const formatCampaignDate = (firstSendAt: string) => new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(firstSendAt));
  const campaignLabel = (campaign: RecentSentCampaign) =>
    `${formatCampaignDate(campaign.firstSendAt)} · ${campaign.name}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="min-w-[280px] flex-1 justify-between font-normal"
          data-testid={testId}
        >
          <span className={cn("truncate", !value && "text-muted-foreground")}>
            {isLoading
              ? "Loading campaigns…"
              : selectedCampaign
                ? campaignLabel(selectedCampaign)
                : selectedCampaignMissing
                  ? "Previously selected campaign · unavailable"
                  : "Select a campaign sent in the last 60 days"}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
        <Command>
          <CommandInput
            placeholder="Search campaigns..."
            data-testid={`${testId}-search`}
          />
          <CommandList>
            {isError ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                Unable to load campaigns
              </div>
            ) : isLoading ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                Loading campaigns…
              </div>
            ) : (
              <>
                <CommandEmpty>
                  {campaigns.length === 0
                    ? "No campaigns sent in the last 60 days"
                    : "No campaigns found"}
                </CommandEmpty>
                <CommandGroup>
                  {selectedCampaignMissing && (
                    <CommandItem value="Previously selected campaign unavailable" disabled>
                      Previously selected campaign · unavailable
                    </CommandItem>
                  )}
                  {campaigns.map((campaign) => (
                    <CommandItem
                      key={campaign.id}
                      value={campaignLabel(campaign)}
                      onSelect={() => {
                        onChange(campaign.id);
                        setOpen(false);
                      }}
                    >
                      <Check
                        className={cn(
                          "mr-2 h-4 w-4 shrink-0",
                          value === campaign.id ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="truncate">
                        {campaignLabel(campaign)}
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function ConditionRow({
  condition,
  onChange,
  onRemove,
  testIdPrefix,
  locked = false,
}: {
  condition: SegmentCondition;
  onChange: (c: SegmentCondition) => void;
  onRemove: () => void;
  testIdPrefix: string;
  locked?: boolean;
}) {
  const operators = fieldOperatorsV2[condition.field as keyof typeof fieldOperatorsV2] || [];
  const isUnary = unaryOperators.includes(condition.operator);
  const isBetween = condition.operator === "between";
  const isDays =
    condition.operator === "in_last_days" ||
    condition.operator === "not_in_last_days" ||
    sentRecencyOperators.includes(condition.operator);
  const isCampaignCount = condition.operator === "unsubscribed_from_fewer_campaigns";
  const isSpecificCampaign =
    condition.operator === "opened_campaign" ||
    condition.operator === "clicked_campaign" ||
    condition.operator === "not_received_campaign";
  const isDate = condition.operator === "before" || condition.operator === "after";
  const isTagText = condition.operator === "has_tag" || condition.operator === "not_has_tag" || condition.operator === "tag_contains" || condition.operator === "tag_not_contains";
  const isRefText = condition.operator === "has_ref" || condition.operator === "not_has_ref" || condition.operator === "ref_contains";
  // Click-based operators ignore bot-attributed clicks server-side: clicks by
  // subscribers detected by the complaint IP are not counted. Surface it so a
  // smaller count than the raw click stats is not mistaken for a bug.
  const isBotFilteredClickOperator =
    condition.operator === "clicked_recently" ||
    condition.operator === "top_active_clicker" ||
    condition.operator === "ultra_active_clicker";

  const handleFieldChange = (field: string) => {
    const newOps = fieldOperatorsV2[field as keyof typeof fieldOperatorsV2];
    const opValid = (newOps as readonly string[]).includes(condition.operator);
    onChange({
      ...condition,
      field: field as SegmentCondition["field"],
      operator: opValid ? condition.operator : newOps[0],
      value: "",
      value2: null,
    });
  };

  const handleOperatorChange = (op: string) => {
    const wasUnary = unaryOperators.includes(condition.operator);
    const nowUnary = unaryOperators.includes(op);
    const campaignOperators = ["opened_campaign", "clicked_campaign", "not_received_campaign"];
    const changesCampaignSelector =
      campaignOperators.includes(op) ||
      campaignOperators.includes(condition.operator);
    // "Email received" operators start with the standard 60-day window so the
    // common case ("no email in the last 60 days") is one click; the number
    // stays editable. Switching between the two keeps the typed window.
    const entersSentRecency =
      sentRecencyOperators.includes(op) && !sentRecencyOperators.includes(condition.operator);
    onChange({
      ...condition,
      operator: op as SegmentCondition["operator"],
      value: entersSentRecency
        ? String(SENT_RECENCY_DEFAULT_DAYS)
        : nowUnary ? null : wasUnary || changesCampaignSelector ? "" : condition.value,
      value2: op === "between" ? (condition.value2 || "") : null,
    });
  };

  const FieldIcon = fieldIcons[condition.field] || Tag;

  if (locked) {
    return (
      <div className="flex gap-2 items-center flex-wrap rounded-md border border-dashed bg-muted/40 px-2.5 py-1.5" data-testid={`${testIdPrefix}-locked-del`}>
        <Select value={condition.field} disabled>
          <SelectTrigger className="w-36" data-testid={`${testIdPrefix}-field`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="refs">Refs</SelectItem>
          </SelectContent>
        </Select>
        <Select value={condition.operator} disabled>
          <SelectTrigger className="w-44" data-testid={`${testIdPrefix}-operator`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="not_has_ref">{operatorLabelsV2.not_has_ref}</SelectItem>
          </SelectContent>
        </Select>
        <Input
          value={typeof condition.value === "string" ? condition.value : "DEL"}
          disabled
          className="w-28 font-mono"
          data-testid={`${testIdPrefix}-value`}
        />
        <Badge variant="secondary" className="gap-1 text-xs">
          <Lock className="h-3 w-3" />
          Obligatoire
        </Badge>
      </div>
    );
  }

  return (
    <div className="flex gap-2 items-center flex-wrap">
      <Select value={condition.field} onValueChange={handleFieldChange}>
        <SelectTrigger className="w-36" data-testid={`${testIdPrefix}-field`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(fieldLabels).map(([key, label]) => {
            const Icon = fieldIcons[key] || Tag;
            return (
              <SelectItem key={key} value={key}>
                <span className="flex items-center gap-1">
                  <Icon className="h-3 w-3" /> {label}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>

      <Select value={condition.operator} onValueChange={handleOperatorChange}>
        <SelectTrigger className="w-44" data-testid={`${testIdPrefix}-operator`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {operators.map((op) => (
            <SelectItem key={op} value={op}>
              {operatorLabelsV2[op]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {!isUnary && (
        <>
          {isSpecificCampaign && Array.isArray(condition.value) ? (
            // Multi-campaign exclusion written by the Smart segment assistant
            // (one anti-join over every recent send). Shown read-only: the
            // picker below only edits a single campaign.
            <Badge
              variant="secondary"
              className="h-9 px-3 font-normal"
              title={condition.value.join("\n")}
              data-testid={`${testIdPrefix}-value`}
            >
              {condition.value.length} campagnes exclues (Smart segment)
            </Badge>
          ) : isSpecificCampaign ? (
            <RecentSentCampaignSelect
              value={typeof condition.value === "string" ? condition.value : ""}
              onChange={(value) => onChange({ ...condition, value })}
              testId={`${testIdPrefix}-value`}
            />
          ) : isBetween ? (
            <div className="flex gap-2 flex-1 min-w-[150px]">
              <Input
                type="date"
                value={typeof condition.value === "string" ? condition.value : ""}
                onChange={(e) => onChange({ ...condition, value: e.target.value })}
                className="flex-1"
                data-testid={`${testIdPrefix}-value`}
              />
              <Input
                type="date"
                value={condition.value2 || ""}
                onChange={(e) => onChange({ ...condition, value2: e.target.value })}
                className="flex-1"
                data-testid={`${testIdPrefix}-value2`}
              />
            </div>
          ) : isDays || isCampaignCount ? (
            <Input
              type="number"
              min={1}
              step={1}
              placeholder={isCampaignCount ? "Campaigns" : "Days"}
              value={typeof condition.value === "string" ? condition.value : ""}
              onChange={(e) => onChange({ ...condition, value: e.target.value })}
              className="w-24"
              data-testid={`${testIdPrefix}-value`}
            />
          ) : isDate ? (
            <Input
              type="date"
              value={typeof condition.value === "string" ? condition.value : ""}
              onChange={(e) => onChange({ ...condition, value: e.target.value })}
              className="flex-1 min-w-[150px]"
              data-testid={`${testIdPrefix}-value`}
            />
          ) : isTagText ? (
            <Input
              placeholder={condition.operator === "tag_contains" || condition.operator === "tag_not_contains" ? "Search in tags..." : "Tag value..."}
              value={typeof condition.value === "string" ? condition.value : ""}
              onChange={(e) =>
                onChange({ ...condition, value: e.target.value.toUpperCase() })
              }
              className="flex-1 min-w-[150px]"
              data-testid={`${testIdPrefix}-value`}
            />
          ) : isRefText ? (
            <RefBrandInput
              value={typeof condition.value === "string" ? condition.value : ""}
              placeholder={condition.operator === "ref_contains" ? "Search in refs..." : "Ref value..."}
              onChange={(value) => onChange({ ...condition, value })}
              testId={`${testIdPrefix}-value`}
            />
          ) : (
            <Input
              placeholder={
                condition.field === "email"
                  ? "e.g., @gmail.com"
                  : condition.field === "ip_address"
                  ? "e.g., 192.168.1"
                  : "Value..."
              }
              value={typeof condition.value === "string" ? condition.value : ""}
              onChange={(e) => onChange({ ...condition, value: e.target.value })}
              className="flex-1 min-w-[150px]"
              data-testid={`${testIdPrefix}-value`}
            />
          )}
        </>
      )}

      <Button
        variant="ghost"
        size="icon"
        onClick={onRemove}
        data-testid={`${testIdPrefix}-remove`}
      >
        <X className="h-4 w-4" />
      </Button>

      {isBotFilteredClickOperator && (
        <p
          className="basis-full text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-bot-click-hint`}
        >
          Clicks by subscribers ever detected by the complaint IP 195.154.17.225 are not counted
          (scanner clicks come from rotating IPs, so only the subscriber-level detection is reliable).
        </p>
      )}

      {sentRecencyOperators.includes(condition.operator) && (
        <p
          className="basis-full text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-sent-recency-hint`}
        >
          Based on each contact's last send date, tracked since 14 May 2026. Any campaign send counts
          (whatever the outcome); "received no email" also includes contacts never sent to since then.
        </p>
      )}
    </div>
  );
}

export function GroupBuilder({
  group,
  onChange,
  onRemove,
  depth,
  testIdPrefix,
}: {
  group: SegmentGroup;
  onChange: (g: SegmentGroup) => void;
  onRemove?: () => void;
  depth: number;
  testIdPrefix: string;
}) {
  const updateChild = (index: number, child: SegmentCondition | SegmentSimilarity | SegmentGroup) => {
    const newChildren = [...group.children];
    newChildren[index] = child;
    onChange({ ...group, children: newChildren });
  };

  const removeChild = (index: number) => {
    if (group.children.length <= 1) return;
    if (depth === 0 && isMandatoryDelCondition(group.children[index])) return;
    onChange({ ...group, children: group.children.filter((_, i) => i !== index) });
  };

  const addCondition = () => {
    onChange({ ...group, children: [...group.children, makeEmptyCondition()] });
  };

  const addNestedGroup = () => {
    onChange({ ...group, children: [...group.children, makeEmptyGroup()] });
  };

  const addSimilarity = () => {
    onChange({
      ...group,
      children: [...group.children, {
        type: "similarity",
        ruleId: crypto.randomUUID(),
        sourceRef: "",
        analysisId: "",
        resolvedRefs: [],
        analyzedAt: "",
        candidates: [],
        calibration: "production-v1",
      } as SegmentSimilarity],
    });
  };

  const isRoot = depth === 0;
  const hasLockedDelAtRoot = isRoot && group.children.some((c) => isMandatoryDelCondition(c));
  const wrapperClass = isRoot ? "space-y-3" : "border rounded-md p-3 space-y-3";

  return (
    <div className={wrapperClass} data-testid={`${testIdPrefix}-group`}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <Layers className="h-4 w-4 text-muted-foreground" />
          <Select
            value={group.combinator}
            disabled={hasLockedDelAtRoot}
            onValueChange={(v) => onChange({ ...group, combinator: v as "AND" | "OR" })}
          >
            <SelectTrigger className="w-32" data-testid={`${testIdPrefix}-combinator`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="AND">Match ALL</SelectItem>
              <SelectItem value="OR">Match ANY</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex gap-1 flex-wrap">
          <Button
            variant="outline"
            size="sm"
            onClick={addCondition}
            data-testid={`${testIdPrefix}-add-condition`}
          >
            <Plus className="h-4 w-4 mr-1" />
            Condition
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={addSimilarity}
            data-testid={`${testIdPrefix}-add-similarity`}
          >
            <Sparkles className="h-4 w-4 mr-1" />
            Similar audience
          </Button>
          {depth < 3 && (
            <Button
              variant="outline"
              size="sm"
              onClick={addNestedGroup}
              data-testid={`${testIdPrefix}-add-group`}
            >
              <Layers className="h-4 w-4 mr-1" />
              Group
            </Button>
          )}
          {onRemove && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onRemove}
              data-testid={`${testIdPrefix}-remove-group`}
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      {group.children.map((child, index) => (
        <div key={child.type === "similarity" ? child.ruleId : index} className="space-y-2">
          {index > 0 && (
            <Badge
              variant="outline"
              className="text-xs"
              data-testid={`${testIdPrefix}-connector-${index}`}
            >
              {group.combinator}
            </Badge>
          )}
          {child.type === "condition" ? (
            <ConditionRow
              condition={{ ...child, value2: child.value2 ?? null }}
              onChange={(c) => updateChild(index, c)}
              onRemove={() => removeChild(index)}
              testIdPrefix={`${testIdPrefix}-c${index}`}
              locked={isRoot && isMandatoryDelCondition(child)}
            />
          ) : child.type === "similarity" ? (
            <SimilarityRow
              rule={child}
              onChange={(rule) => updateChild(index, rule)}
              onRemove={() => removeChild(index)}
              testIdPrefix={`${testIdPrefix}-s${index}`}
            />
          ) : (
            <GroupBuilder
              group={child}
              onChange={(g) => updateChild(index, g)}
              onRemove={() => removeChild(index)}
              depth={depth + 1}
              testIdPrefix={`${testIdPrefix}-g${index}`}
            />
          )}
        </div>
      ))}
    </div>
  );
}
