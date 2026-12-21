import { z } from "zod";

export const ACQUISITION_POOL_SOURCE_STATUSES = ["active", "paused"] as const;
export type AcquisitionPoolSourceStatus = (typeof ACQUISITION_POOL_SOURCE_STATUSES)[number];

export const ACQUISITION_POOL_MEMBER_STATUSES = [
  "pending",
  "active",
  "qualified",
  "exhausted",
  "excluded",
] as const;
export type AcquisitionPoolMemberStatus = (typeof ACQUISITION_POOL_MEMBER_STATUSES)[number];

export const ACQUISITION_POOL_SEND_STATUSES = [
  "reserved",
  "sent",
  "failed",
  "cancelled",
] as const;
export type AcquisitionPoolSendStatus = (typeof ACQUISITION_POOL_SEND_STATUSES)[number];

export const ACQUISITION_POOL_DEFAULTS = {
  defaultCampaignPercent: 1,
  maxSendsPerRollingWeek: 2,
  rollingWeekDays: 7,
  minGapHours: 72,
  maxAttemptsNonOpener: 10,
  maxAttemptsOpener: 20,
  windowDaysFromFirstSend: 120,
  maxSendsPerBrand: 1,
} as const;

export const ACQUISITION_POOL_DEFAULT_FROM_NAME = "Critelab presente";

/**
 * Enables the acquisition pool by default (1 %) ONLY when the campaign's
 * From Name matches "Critelab presente" (case-, accent-, and whitespace-insensitive).
 * Operators can still toggle it manually on any campaign before launch.
 */
export function shouldDefaultEnableAcquisitionPool(fromName: string | null | undefined): boolean {
  if (!fromName) return false;
  const normalized = fromName
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return normalized === "critelab presente";
}

export const createAcquisitionPoolSourceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Le nom de la source est requis")
    .max(255, "Le nom ne doit pas dépasser 255 caractères"),
  description: z
    .string()
    .trim()
    .max(1000, "La description ne doit pas dépasser 1000 caractères")
    .optional()
    .nullable(),
});

export const updateAcquisitionPoolSourceStatusSchema = z.object({
  status: z.enum(ACQUISITION_POOL_SOURCE_STATUSES),
});

export interface AcquisitionPoolSourceSummary {
  id: string;
  name: string;
  description: string | null;
  status: AcquisitionPoolSourceStatus;
  pausedAt: string | null;
  importedTotal: number;
  addedCount: number;
  skippedExistingCount: number;
  skippedInvalidCount: number;
  pendingCount: number;
  activeCount: number;
  remainingCount: number;
  qualifiedCount: number;
  exhaustedCount: number;
  excludedCount: number;
  sendsCount: number;
  opensCount: number;
  clicksCount: number;
  unsubscribesCount: number;
  complaintsCount: number;
  bouncesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AcquisitionPoolOverview {
  totals: {
    pending: number;
    active: number;
    remaining: number;
    qualified: number;
    exhausted: number;
    excluded: number;
    totalMembers: number;
    activeSources: number;
    pausedSources: number;
  };
  rules: typeof ACQUISITION_POOL_DEFAULTS;
  sources: AcquisitionPoolSourceSummary[];
}

export interface AcquisitionPoolMemberRow {
  subscriberId: string;
  email: string;
  sourceId: string;
  status: AcquisitionPoolMemberStatus;
  isOpener: boolean;
  sendsCount: number;
  firstSentAt: string | null;
  lastSentAt: string | null;
  qualifiedAt: string | null;
  qualifiedBrandRef: string | null;
  exitedAt: string | null;
  exitReason: string | null;
  createdAt: string;
}

export interface AcquisitionPoolImportResult {
  source: AcquisitionPoolSourceSummary;
  totalRowsRead: number;
  addedCount: number;
  skippedExistingCount: number;
  skippedInvalidCount: number;
  skippedDuplicateInFileCount: number;
}

export const simulateAcquisitionPoolSchema = z.object({
  segmentIds: z.array(z.string().min(1)).default([]),
  excludeSegmentIds: z.array(z.string().min(1)).default([]),
  percent: z.coerce.number().min(0.1).max(50).default(ACQUISITION_POOL_DEFAULTS.defaultCampaignPercent),
  campaignId: z.string().optional(),
  campaignName: z.string().optional(),
  clickTag: z.string().nullable().optional(),
  openTag: z.string().nullable().optional(),
  unsubscribeTag: z.string().nullable().optional(),
});

export interface AcquisitionPoolSimulationSourceBreakdown {
  sourceId: string;
  sourceName: string;
  eligibleCount: number;
  selectedCount: number;
}

export interface AcquisitionPoolSimulationExclusions {
  pausedSource: number;
  cooldown72h: number;
  weeklyCap2in7d: number;
  brandAlreadySent: number;
  attemptsExhausted: number;
  window60dExpired: number;
  suppressedOrBlocked: number;
}

export interface AcquisitionPoolSimulationResult {
  mainAudienceCount: number;
  percent: number;
  targetCount: number;
  brandKey: string | null;
  eligibleCount: number;
  selectedCount: number;
  bySource: AcquisitionPoolSimulationSourceBreakdown[];
  exclusionReasons: AcquisitionPoolSimulationExclusions;
}

export interface CampaignAcquisitionPoolSummary {
  enabled: boolean;
  percent: number;
  reservedCount: number;
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
  opensCount: number;
  clicksCount: number;
  qualifiedCount: number;
  unsubscribesCount: number;
  complaintsCount: number;
  bouncesCount: number;
  bySource: Array<{
    sourceId: string;
    sourceName: string;
    reservedCount: number;
    sentCount: number;
    opensCount: number;
    clicksCount: number;
  }>;
}
