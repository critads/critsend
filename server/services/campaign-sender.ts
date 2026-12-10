import { storage } from "../storage";
import {
  sendEmailBatchNullsink,
  precomputeBaseHtml,
  sendEmailWithNullsink,
  closeTransporter,
  verifyTransporter,
  preregisterCampaignLinks,
} from "../email-service";
import { logger } from "../logger";
import {
  campaignReconciliationDiscrepancy,
  finalizeBatchRetryTotal,
  finalizeFallbackTotal,
  finalizeFallbackRowsTotal,
  pressureGuardSenderDeferredRatio,
  pressureGuardSenderThrottledTotal,
} from "../metrics";
import type { InsertNullsinkCapture, Subscriber } from "@shared/schema";
import { jobEvents } from "../job-events";
import { zeroDupSendGuardEnabled, classifySmtpFailure } from "../config/send-guard";
import { messageQueue } from "../message-queue";
import { classifyDbError, SenderRetriesExhaustedError } from "../db-errors";
import { db } from "../db";
import { sql } from "drizzle-orm";
import { prioritizeFinalizationDurabilityError } from "./campaign-job-error-policy";
import { runAfterDurableFinalization } from "./step-durability";
import { classifyAudienceBatch } from "./orange-wanadoo-risk";
import {
  checkpointCampaignAcquisitionPool,
  getCampaignAcquisitionPoolRecipientsCursor,
  recordAcquisitionPoolSendOutcomes,
  reserveAcquisitionPoolForCampaign,
  resolveCampaignBrandKey,
} from "./acquisition-pool-selector";
import {
  CAMPAIGN_PRESSURE_FORCE_AFTER_HOURS,
  isCampaignPressureDeadlineReached,
} from "./pressure-guard";

const MAX_AUTO_RETRIES = 3;
const SENDER_MAX_ATTEMPTS = 3;

// ── Snowball Auto-Throttle (Task #154) ────────────────────────────────
// When 10+ campaigns target overlapping audiences, the main sender keeps
// reserving fresh contacts that are immediately deferred behind their own
// 6h pressure window — faster than the drain worker can evacuate them.
// Constated 2026-05-15: 951k deferred sends, drain at 0/min, 99.6% blocked
// by their own freshly-bumped last_sent_at because the main sender kept
// stamping new windows on the same shared contacts in parallel.
//
// Mitigation: per-campaign auto-throttle. Before each fetch of a new
// audience batch, we compute the ratio
//     deferred_now / (deferred_now + sent + failed)
// using the per-campaign partial index `campaign_sends_pressure_campaign_eligible_idx`
// and the cached `campaigns.{sent_count,failed_count}` counters (no full
// scan). When the ratio exceeds PRESSURE_RATIO_THROTTLE_THRESHOLD AND the
// absolute deferred count exceeds PRESSURE_RATIO_THROTTLE_MIN_DEFERRED,
// the sender sleeps PRESSURE_RATIO_THROTTLE_SLEEP_MS, bumps the
// `pressureGuardSenderThrottledTotal` counter, and `continue`s the loop
// (which re-checks campaign status / heartbeat / shouldStop). The drain
// keeps working in the background; once the ratio recovers below the
// threshold, the sender resumes naturally.
//
// Disable by setting PRESSURE_RATIO_THROTTLE_DISABLED=true (operator
// override for incident debugging or workloads where overlap is impossible).
function envBoolDisabled(name: string): boolean {
  const raw = (process.env[name] || "").toLowerCase().trim();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}
function envFloat(name: string, defaultValue: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) return defaultValue;
  return v;
}
function envIntBounded(name: string, defaultValue: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) return defaultValue;
  return Math.floor(v);
}
const SNOWBALL_THROTTLE_DISABLED = envBoolDisabled("PRESSURE_RATIO_THROTTLE_DISABLED");
const SNOWBALL_THROTTLE_THRESHOLD = envFloat("PRESSURE_RATIO_THROTTLE_THRESHOLD", 0.5, 0.01, 0.99);
const SNOWBALL_THROTTLE_MIN_DEFERRED = envIntBounded("PRESSURE_RATIO_THROTTLE_MIN_DEFERRED", 1000, 1, 10_000_000);
const SNOWBALL_THROTTLE_SLEEP_MS = envIntBounded("PRESSURE_RATIO_THROTTLE_SLEEP_MS", 30_000, 1_000, 10 * 60_000);

// Recipient-loss incident (4 campaigns stopped at ~50K of 80K–155K and
// were marked 'completed'): an in-loop "fairness yield" used to release
// the job slot when the sender's own queue had 0 ready sends and only
// pressure-guard helds remained, on the assumption the drain worker would
// finish the rest. But it fired BEFORE the segment cursor was fully
// enumerated, so the drain worker — which only checks the already-reserved
// queue (pending+attempting == 0), never enumeration completeness — marked
// the campaign 'completed' while every segment member past the cursor was
// never enrolled into campaign_sends. The un-enumerated tail was silently
// dropped. The yield has been removed: slot release is now gated on cursor
// exhaustion via the post-loop pressure-guard deferred-hold (see "Holding
// 'sending' status" below), which only runs after the loop breaks on an
// empty batch — i.e. after every member is enrolled. Correctness (no
// dropped recipients) takes priority over the mid-enumeration slot fairness
// the yield provided; a cursor-persisting resumable yield could restore
// that fairness without data loss as a future enhancement.

// Exported snapshot for the UI/API (Task #156). Centralised here because
// these are the same values the running sender uses to make throttle
// decisions — exposing them ensures the campaign detail page shows the
// real, currently-configured threshold rather than a hard-coded duplicate
// that could drift from the sender behaviour.
export const SNOWBALL_THROTTLE_CONFIG = {
  disabled: SNOWBALL_THROTTLE_DISABLED,
  threshold: SNOWBALL_THROTTLE_THRESHOLD,
  minDeferred: SNOWBALL_THROTTLE_MIN_DEFERRED,
  sleepMs: SNOWBALL_THROTTLE_SLEEP_MS,
} as const;

// Task #160: per-process 30s TTL cache for the snowball ratio query.
// The sender loop iterates frequently; without this cache the COUNT(*)
// FILTER scan would run on every iteration and add measurable load to
// the main pool. The numbers don't change meaningfully on a sub-30s
// timescale at the throttle threshold (the drain processes batches of
// hundreds, not units, per tick).
const SNOWBALL_CACHE_TTL_MS = envIntBounded("PRESSURE_RATIO_CACHE_TTL_MS", 30_000, 1_000, 5 * 60_000);
const snowballCache = new Map<string, { ts: number; deferred: number; processed: number }>();

async function retryDbOp<T>(fn: () => Promise<T>, label: string, maxAttempts = SENDER_MAX_ATTEMPTS): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      const classified = classifyDbError(err);
      if (!classified.transient || attempt >= maxAttempts) {
        if (classified.transient) {
          throw new SenderRetriesExhaustedError(err, classified, attempt);
        }
        throw err;
      }
      const delay = Math.pow(2, attempt - 1) * 1000;
      logger.warn(`${label} DB operation failed (attempt ${attempt}/${maxAttempts}, kind=${classified.kind}, code=${classified.code ?? 'n/a'}), retrying in ${delay}ms: ${classified.message}`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw new Error('Unreachable');
}

const FALLBACK_CONCURRENCY = 5;
const BATCH_TIERS = [500, 100, 25];

export class FinalizationDurabilityError extends Error {
  readonly senderFinalizationIncomplete = true;

  constructor(readonly lostRowCount: number, details: string[]) {
    super(
      `Finalization could not durably resolve ${lostRowCount} send row(s): `
      + details.slice(0, 5).join("; "),
    );
    this.name = "FinalizationDurabilityError";
  }
}

export async function tieredFinalizeFallback(
  campaignId: string,
  successBatch: string[],
  failedBatch: string[],
  logPrefix: string,
  initialError: Error,
  // Zero-Duplicate Send Guard: ambiguous rows (possibly delivered) must be
  // finalized as terminal-never-resend even on this rare DB-error fallback
  // path, or they'd be written as plain retryable 'failed' and risk a resend.
  ambiguousBatch: string[] = [],
): Promise<void> {
  let remaining: { id: string; kind: "success" | "failed" | "ambiguous" }[] = [
    ...successBatch.map(id => ({ id, kind: "success" as const })),
    ...failedBatch.map(id => ({ id, kind: "failed" as const })),
    ...ambiguousBatch.map(id => ({ id, kind: "ambiguous" as const })),
  ];
  const originalTotal = remaining.length;

  for (let tierIdx = 0; tierIdx < BATCH_TIERS.length; tierIdx++) {
    const batchSize = BATCH_TIERS[tierIdx];
    if (batchSize >= remaining.length) continue;

    const level = String(tierIdx + 1);
    finalizeBatchRetryTotal.inc({ level });
    logger.warn(`${logPrefix} Tiered retry level ${level}: splitting ${remaining.length} rows into batches of ${batchSize} (original error: ${initialError.message})`);

    const stillPending: typeof remaining = [];
    let tierFailed = false;

    for (let i = 0; i < remaining.length; i += batchSize) {
      const chunk = remaining.slice(i, i + batchSize);
      const chunkSuccess = chunk.filter(c => c.kind === "success").map(c => c.id);
      const chunkFailed = chunk.filter(c => c.kind === "failed").map(c => c.id);
      const chunkAmbiguous = chunk.filter(c => c.kind === "ambiguous").map(c => c.id);
      try {
        await storage.bulkFinalizeSends(campaignId, chunkSuccess, chunkFailed, chunkAmbiguous);
      } catch (err: any) {
        tierFailed = true;
        stillPending.push(...chunk);
        logger.warn(`${logPrefix} Tiered retry level ${level} chunk failed (offset ${i}, size ${chunk.length}): ${err.message}`);
      }
    }

    if (!tierFailed) {
      logger.info(`${logPrefix} Tiered retry level ${level} succeeded (batch size ${batchSize}, ${remaining.length} rows)`);
      return;
    }

    remaining = stillPending;
    if (remaining.length === 0) {
      logger.info(`${logPrefix} Tiered retry level ${level}: all chunks resolved despite partial failures`);
      return;
    }
    logger.warn(`${logPrefix} Tiered retry level ${level}: ${remaining.length} rows still pending after partial failure`);
  }

  finalizeFallbackTotal.inc();
  logger.warn(`${logPrefix} All tiered retries exhausted, falling back to individual writes (${remaining.length}/${originalTotal} rows, concurrency ${FALLBACK_CONCURRENCY})`);

  let active = 0;
  let idx = 0;
  const errors: string[] = [];
  const items = remaining;

  await new Promise<void>((resolve) => {
    function next() {
      while (active < FALLBACK_CONCURRENCY && idx < items.length) {
        const item = items[idx++];
        active++;
        const isAmbiguous = item.kind === "ambiguous";
        storage.finalizeSend(campaignId, item.id, item.kind === "success", isAmbiguous ? "ambiguous" : undefined)
          .then(() => {
            finalizeFallbackRowsTotal.inc({ outcome: "ok" });
          })
          .catch(() =>
            storage.forceFailPendingSend(campaignId, item.id, isAmbiguous ? "ambiguous" : undefined)
              .then((updated) => {
                if (!updated) {
                  throw new Error(`No active send row found for subscriber ${item.id}`);
                }
                finalizeFallbackRowsTotal.inc({ outcome: "force_failed" });
              })
              .catch((err: Error) => {
                finalizeFallbackRowsTotal.inc({ outcome: "lost" });
                errors.push(`${item.id}: ${err.message}`);
              })
          )
          .finally(() => {
            active--;
            if (idx >= items.length && active === 0) {
              resolve();
            } else {
              next();
            }
          });
      }
    }
    if (items.length === 0) return resolve();
    next();
  });

  if (errors.length > 0) {
    logger.error(`${logPrefix} Individual fallback completed with ${errors.length} permanent failures: ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? ` (+${errors.length - 5} more)` : ""}`);
    // Never report this flush as durable and never advance a step cursor past
    // these rows. The caller's fatal path marks the campaign failed; this
    // custom non-transient error must not trigger an automatic job replay,
    // which could duplicate SMTP outcomes that reached the wire but could not
    // be persisted.
    throw new FinalizationDurabilityError(errors.length, errors);
  } else {
    logger.info(`${logPrefix} Individual fallback completed successfully (${items.length} rows)`);
  }
}

export const SPEED_CONFIG: Record<string, { emailsPerMinute: number; concurrency: number }> = {
  drip: { emailsPerMinute: 100, concurrency: 1 },
  very_slow: { emailsPerMinute: 250, concurrency: 3 },
  slow: { emailsPerMinute: 500, concurrency: 5 },
  medium: { emailsPerMinute: 2000, concurrency: 30 },
  fast: { emailsPerMinute: 5000, concurrency: 80 },
  godzilla: { emailsPerMinute: 60000, concurrency: 250 },
};

/**
 * Optional liveness/cancellation hooks supplied by the worker (Task #199).
 * - `onProgress`: called on every heartbeat tick so the worker's per-process
 *   watchdog can tell a genuinely-running campaign from a wedged one.
 * - `signal`: aborted by the watchdog/duplicate-guard when this job's slot is
 *   force-released; the send loop checks it and stops cleanly if it can reach
 *   a checkpoint (a never-settling `await` still can't, which is why the
 *   worker also releases the in-memory slot independently).
 */
export interface CampaignJobHooks {
  onProgress?: () => void;
  signal?: AbortSignal;
}

export async function processCampaignInternal(campaignId: string, jobId?: string, hooks?: CampaignJobHooks) {
  const logPrefix = `[CAMPAIGN ${campaignId}${jobId ? ` job:${jobId.substring(0, 8)}` : ''}]`;

  logger.info(`${logPrefix} processCampaignInternal started`);

  const campaign = await storage.getCampaign(campaignId);
  if (!campaign) {
    logger.warn(`${logPrefix} Campaign not found - aborting`);
    return;
  }
  if (campaign.status !== "sending") {
    logger.warn(`${logPrefix} Campaign status is '${campaign.status}', expected 'sending' - aborting`);
    return;
  }
  const stepExecutionVersion = (campaign as any).stepExecutionVersion ?? 0;
  const audienceAlreadyExhausted = !!(
    campaign.prioritizeActiveClickers && (campaign as any).warmAudienceExhaustedAt
  );
  // Brand unsubscribe thresholds are alert-only (2026-09-29): the sender no
  // longer counts the brand's unsubscribes nor pauses a campaign for it. Rows
  // still carrying pause_reason 'brand_unsubscribe_limit' were paused before
  // that change and are resumed by the operator like any other paused campaign.

  const nowMs = Date.now();
  const isStaleRetryUntil = campaign.retryUntil && campaign.retryUntil.getTime() <= nowMs;
  if (!campaign.retryUntil || isStaleRetryUntil) {
    const retryDeadline = new Date(nowMs + 12 * 60 * 60 * 1000);
    await storage.updateCampaign(campaignId, { retryUntil: retryDeadline });
    campaign.retryUntil = retryDeadline;
    if (isStaleRetryUntil) {
      logger.info(`${logPrefix} Stale retryUntil detected (in the past) - reset to ${retryDeadline.toISOString()}`);
    } else {
      logger.info(`${logPrefix} Set retry deadline to ${retryDeadline.toISOString()}`);
    }
  }

  // Auto-resend (Task #56): a follow-up child has parentCampaignId set and
  // gets its audience from the parent's openers, NOT from a segment query.
  // Originals require a segmentId; children inherit segmentId from parent for
  // display only, so we don't strictly require it on the child but most will
  // still have it set.
  const isFollowUp = !!campaign.parentCampaignId;
  if (!isFollowUp && !campaign.segmentId) {
    logger.error(`${logPrefix} No segment assigned - marking as failed`);
    await storage.updateCampaignStatusAtomic(campaignId, "failed");
    return;
  }

  let mta: Awaited<ReturnType<typeof storage.getMta>> | null = null;
  if (campaign.mtaId) {
    mta = await storage.getMta(campaign.mtaId);
    if (!mta) {
      logger.error(`${logPrefix} MTA ${campaign.mtaId} not found - marking as failed`);
      await storage.updateCampaignStatusAtomic(campaignId, "failed");
      return;
    }

    const isNullsinkMta = (mta as any).mode === "nullsink";
    if (!isNullsinkMta) {
      logger.info(`${logPrefix} Verifying SMTP connection to MTA '${mta.name}'...`);
      const verifyResult = await verifyTransporter(mta);
      if (!verifyResult.success) {
        logger.error(`${logPrefix} SMTP verification failed: ${verifyResult.error} - pausing campaign`);
        closeTransporter(mta.id); // Evict stale pool entry so recovery checker uses a fresh connection
        await storage.updateCampaign(campaignId, { status: "paused", pauseReason: "mta_down" });
        return;
      }
      logger.info(`${logPrefix} SMTP verification OK`);
    } else {
      logger.info(`${logPrefix} Nullsink MTA '${mta.name}' - skipping SMTP verification (V3 in-memory)`);
    }
  } else {
    logger.error(`${logPrefix} No MTA assigned - marking as failed`);
    await storage.updateCampaignStatusAtomic(campaignId, "failed");
    return;
  }

  // Marketing Pressure Guard (Task #144): assert bootstrap readiness before
  // we issue the first reserve. If bootstrap is still pending or has
  // deferred (DDL failed / advisory lock contention), we re-throw so the
  // job-level handler requeues with backoff — the campaign stays in
  // 'sending' status, no rows are dispatched, and the 6h guard invariant
  // cannot be silently bypassed during a fragile startup window.
  const { getPressureGuardBootstrapState } = await import("./pressure-guard");
  const pgState = getPressureGuardBootstrapState();
  if (pgState !== "ready") {
    const msg = `Pressure-guard bootstrap not ready (state=${pgState}); requeuing campaign ${campaignId}`;
    logger.warn(`${logPrefix} ${msg}`);
    throw new Error(msg);
  }

  // FIFO ordering by campaigns.created_at (Task #153) is enforced at
  // three lower levels: (1) campaign_jobs.claimNextJob ORDER BY
  // campaigns.created_at, (2) per-subscriber pg_advisory_xact_lock at
  // CAS, (3) the `blocked_by_older` CTE inside
  // pressureGuardReserveSendSlots (also keyed on created_at). We
  // intentionally do NOT serialize all newer campaigns at the sender
  // entry point — campaigns are only contended on shared subscribers,
  // and per-subscriber serialization is sufficient. Global serialization
  // would needlessly stall newer campaigns whose audiences don't overlap
  // with older ones.
  // Audience size and optional warm plan are frozen before the hot loop.
  // Enabled original campaigns use the plan's repeatable-read audience count,
  // avoiding a second full count and keeping the 30% cap aligned with total.
  let total: number;
  const campaignSegmentIds = (campaign as any).segmentIds ?? [campaign.segmentId!];
  // Canonical multi-exclusion list; the legacy single column is only the
  // fallback for a row that predates the exclusion bootstrap.
  const campaignExcludeSegmentIds: string[] = (campaign as any).excludeSegmentIds
    ?? (campaign.excludeSegmentId ? [campaign.excludeSegmentId] : []);
  // This durable snapshot is created once, including when there are no
  // similarity rules ({}). Resumes therefore never silently adopt refs from a
  // later explicit segment re-analysis.
  const similaritySnapshot = isFollowUp
    ? {}
    : await storage.freezeCampaignSimilaritySnapshot(campaignId);
  let audiencePhase: "warm" | "normal" | "acquisition_pool" = "normal";
  let warmCursorId: string | undefined;
  let acquisitionPoolPending = false;
  const acquisitionPoolEnabled = Boolean(!isFollowUp && (campaign as any).acquisitionPoolEnabled);
  if (isFollowUp) {
    total = await storage.countOpenersForParentCampaign(campaign.parentCampaignId!);
  } else if (campaign.prioritizeActiveClickers) {
    if (audienceAlreadyExhausted) {
      total = (campaign as any).warmEligibleCount ?? 0;
      audiencePhase = "normal";
      logger.info(`${logPrefix} Audience exhaustion marker present; bypassing warm planning and audience enumeration`);
    } else try {
      const plan = await storage.planCampaignWarmStart(
        campaignId,
        campaignSegmentIds,
        campaignExcludeSegmentIds,
        stepExecutionVersion,
        similaritySnapshot,
      );
      total = plan.eligibleCount;
      audiencePhase = plan.phase;
      warmCursorId = plan.cursorId ?? undefined;
      logger.info(`${logPrefix} Warm-start plan: phase=${plan.phase}, eligible=${plan.eligibleCount}, selected=${plan.cap}, cutoff=${plan.cutoff.toISOString()}`);
    } catch (err: any) {
      logger.warn(`${logPrefix} Warm-start planning failed; requeueing without changing the opted-in send order: ${err?.message || err}`);
      throw err;
    }
  } else {
    total = await storage.countSubscribersForSegments(
      campaignSegmentIds,
      campaignExcludeSegmentIds,
      similaritySnapshot,
    );
  }
  if (isFollowUp) {
    logger.info(`${logPrefix} Follow-up of parent '${campaign.parentCampaignId}' — ${total} openers eligible`);
  } else if (campaignExcludeSegmentIds.length) {
    logger.info(`${logPrefix} Segment '${campaign.segmentId}' minus exclusion(s) '${campaignExcludeSegmentIds.join("', '")}' — ${total} subscribers eligible`);
  } else {
    logger.info(`${logPrefix} Segment '${campaign.segmentId}' has ${total} subscribers`);
  }

  if (acquisitionPoolEnabled && (campaign as any).acquisitionPoolPhase !== "done") {
    const poolPercent = Number((campaign as any).acquisitionPoolPercent ?? 1);
    const { brandKey } = resolveCampaignBrandKey(campaign);
    const poolRes = await reserveAcquisitionPoolForCampaign({
      campaignId,
      mainAudienceCount: total,
      percent: poolPercent,
      brandKey,
    });
    if (poolRes.reservedCount > 0) {
      acquisitionPoolPending = true;
      total += poolRes.reservedCount;
      logger.info(`${logPrefix} Acquisition pool active: ${poolRes.reservedCount} reserved (${poolPercent}%, alreadyReserved=${poolRes.alreadyReserved})`);
    }
  }

  if (total === 0) {
    logger.warn(`${logPrefix} Segment has 0 subscribers - marking as completed`);
    if (campaign.prioritizeActiveClickers) {
      const exhausted = await storage.markCampaignWarmAudienceExhausted(
        campaignId, stepExecutionVersion, (campaign as any).stepProcessedCount ?? 0, (campaign as any).stepCursorId ?? null,
      );
      if (!exhausted) {
        logger.warn(`${logPrefix} Lost execution ownership while marking empty audience exhausted`);
        return;
      }
    }
    await storage.updateCampaignStatusAtomic(campaignId, "completed", "sending");
    await storage.updateCampaign(campaignId, { completedAt: new Date(), pendingCount: 0, urgentMode: false, urgentFlushJobId: null });
    return;
  }

  // Task #152/#153 NOTE: this rewrites campaigns.started_at on every
  // (re)launch, including auto-resume after a PM2 restart. Multiple
  // campaigns resumed in parallel will all get a started_at clustered in
  // the same minute, which would destroy the FIFO order for any consumer
  // that ranks campaigns by started_at. As of Task #153, ALL FIFO
  // consumers (pressure-guard drain in server/workers/pressure-guard-
  // worker.ts, the main job claimer in server/repositories/job-repository.ts
  // claimNextJob, and the `blocked_by_older` CTE in
  // server/services/pressure-guard.ts) order by campaigns.created_at
  // instead. If you add another FIFO consumer, key it on created_at too —
  // never on started_at.
  if (!audienceAlreadyExhausted) {
    await storage.updateCampaign(campaignId, {
      pendingCount: total,
      startedAt: new Date(),
    });
  }

  const speedKey = campaign.sendingSpeed || "medium";
  const speedConfig = SPEED_CONFIG[speedKey] || SPEED_CONFIG.medium;
  const { emailsPerMinute, concurrency } = speedConfig;
  const isNullsink = mta && (mta as any).mode === "nullsink";

  const BATCH_SIZE = isNullsink ? 15000 : 10000;
  const FLUSH_THRESHOLD = 500;
  const FLUSH_INTERVAL_MS = isNullsink ? 5000 : 3000;
  const HEARTBEAT_INTERVAL = 30000;
  const STATUS_CHECK_INTERVAL = 10000;
  const MAX_CONSECUTIVE_FAILURES = 10;

  logger.info(`${logPrefix} Starting V3 engine - Speed: ${speedKey}, Rate: ${emailsPerMinute}/min, Concurrency: ${concurrency}, Mode: ${isNullsink ? 'nullsink-batch' : 'smtp'}, BatchSize: ${BATCH_SIZE}, FlushAt: ${FLUSH_THRESHOLD}`);

  // Step-by-step sending (Task #242): restore the cursor saved at the
  // previous auto-pause so this step continues from where it left off
  // rather than re-scanning already-processed contacts (which would
  // exhaust the new step budget before sending a single new recipient).
  //
  // TWO cursors are maintained:
  //   cursorId            — in-memory fetch/prefetch cursor. Advances to the
  //                         end of batchCapped at the START of each batch so
  //                         prefetch can issue the next DB read immediately.
  //                         NEVER written to the DB during mid-batch checkpoints
  //                         because the batch may not be fully processed yet.
  //   stepDurableCursorId — checkpoint cursor persisted by persistStepCount().
  //                         Advances to cursorId only AFTER `await flushPromise`
  //                         confirms that the PREVIOUS batch's sends are
  //                         finalized in the DB. If the process crashes mid-batch,
  //                         cursorId (the batch start) is the safe restart point,
  //                         so we never permanently skip un-sent recipients.
  let cursorId: string | undefined = audiencePhase === "warm"
    ? warmCursorId
    : ((campaign as any).stepCursorId ?? undefined);
  let stepDurableCursorId: string | undefined = (campaign as any).stepCursorId ?? undefined;
  let processedCount = 0;
  let totalSent = 0;
  let totalFailed = 0;
  let consecutiveSmtpFailures = 0;
  const startTime = Date.now();
  let shouldStop = false;

  // Step-by-step sending (Task #242).
  //
  // stepSendLimit: contacts to process before auto-pausing. null = disabled.
  // stepProcessedCount: counter for the CURRENT step, reset to 0 on resume.
  //   Initialized from the DB so a crash mid-step restores correct progress.
  // stepCursorId: subscriber id at which to resume the audience scan.
  //   Saved to the DB at auto-pause so the NEXT step starts from where it
  //   left off rather than re-scanning already-processed contacts from the
  //   beginning (which would exhaust the new step budget before any new sends).
  const stepSendLimit: number | null = (campaign as any).stepSendLimit ?? null;
  let stepProcessedCount: number = (campaign as any).stepProcessedCount ?? 0;
  let durableStepProcessedCount = stepProcessedCount;
  let stepLimitReached = false;

  /**
   * Persist the step counter AND the DURABLE cursor atomically (non-fatal).
   *
   * Writes stepDurableCursorId — the end of the last FULLY flushed batch —
   * NOT cursorId (the current fetch cursor).  This guarantees that if the
   * process crashes between this persist and the end of the current batch,
   * the restart reloads a cursor that points BEFORE the in-flight batch, so
   * those contacts are re-fetched rather than permanently skipped.
   */
  async function persistStepCount(): Promise<boolean> {
    try {
      const saveCursor = stepDurableCursorId ?? null;
      const result = await db.execute(sql`
        UPDATE campaigns
           SET step_processed_count = ${durableStepProcessedCount},
               step_cursor_id = ${saveCursor}
         WHERE id = ${campaignId}
           AND status = 'sending'
           AND (NOT prioritize_active_clickers OR warm_phase = 'normal')
           AND step_execution_version = ${stepExecutionVersion}
           AND (
             (step_cursor_id IS NULL AND ${saveCursor}::text IS NULL)
             OR (${saveCursor}::text IS NOT NULL AND (step_cursor_id IS NULL OR step_cursor_id <= ${saveCursor}))
           )
         RETURNING id
      `);
      if (result.rows.length === 0) shouldStop = true;
      return result.rows.length > 0;
    } catch (err: any) {
      logger.warn(`${logPrefix} [STEP] stepProcessedCount/cursor persist failed: ${err?.message || err}`);
      throw err;
    }
  }

  /**
   * Pause with step_limit atomically, persisting both the counter and the
   * cursor so the next step can resume exactly where this one left off.
   * Only fires when the campaign is still 'sending' (guards against a
   * concurrent manual End/Pause overwriting a terminal status).
   */
  async function persistStepPause(): Promise<void> {
    const saveCursor = stepDurableCursorId ?? null;
    logger.info(`${logPrefix} [STEP] Step limit reached (${stepProcessedCount}/${stepSendLimit}), cursor=${saveCursor} — pausing campaign`);
    const paused = await db.execute(sql`
      UPDATE campaigns
         SET status = 'paused',
             pause_reason = 'step_limit',
             step_processed_count = ${durableStepProcessedCount},
             step_cursor_id = ${saveCursor}
       WHERE id = ${campaignId} AND status = 'sending'
         AND step_execution_version = ${stepExecutionVersion}
         AND (
           (${audiencePhase} = 'warm' AND warm_phase = 'warm')
           OR (${audiencePhase} = 'normal' AND (NOT prioritize_active_clickers OR warm_phase = 'normal'))
           OR (${audiencePhase} = 'acquisition_pool')
         )
       RETURNING id
    `);
    if (paused.rows.length === 0) {
      logger.warn(`${logPrefix} [STEP] Lost execution ownership while pausing`);
    }
    shouldStop = true;
  }

  /**
   * Increment the step counter by `n`, persist if due, and trigger auto-pause
   * if the limit is reached.  Must only be called while `shouldStop` is false.
   */
  async function accountStepProcessed(n: number): Promise<void> {
    if (stepSendLimit === null || stepLimitReached) return;
    stepProcessedCount += n;
    if (stepProcessedCount >= stepSendLimit && !stepLimitReached) {
      stepLimitReached = true;
      // The current capped batch has now been fully attempted, but its SMTP
      // outcomes may still be buffered. Flush them before advancing the
      // durable cursor and publishing the paused state. Otherwise a crash
      // between the pause UPDATE and the normal post-loop flush could save a
      // cursor past rows that are still only pending/attempting.
      if (flushPromise) await flushPromise;
      await flushBuffer();
      if (audiencePhase === "warm") {
        durableStepProcessedCount = stepProcessedCount;
        const checkpointed = await storage.checkpointCampaignWarmStart(
          campaignId,
          cursorId ?? null,
          "warm",
          stepExecutionVersion,
          durableStepProcessedCount,
        );
        if (!checkpointed) {
          logger.warn(`${logPrefix} [STEP] Lost warm checkpoint ownership; stopping stale worker`);
          shouldStop = true;
          return;
        }
      } else if (audiencePhase === "acquisition_pool") {
        durableStepProcessedCount = stepProcessedCount;
        await checkpointCampaignAcquisitionPool(campaignId, cursorId ?? null, "pending").catch((e: any) => {
          logger.warn(`${logPrefix} [STEP] Acquisition pool checkpoint failed (non-fatal): ${e?.message || e}`);
        });
      } else {
        stepDurableCursorId = cursorId;
        durableStepProcessedCount = stepProcessedCount;
      }
      await persistStepPause();
    }
  }

  // Default email headers are now injected centrally inside `sendEmail`
  // (server/email-service.ts) for EVERY outbound path, so the bulk sender no
  // longer fetches/passes them here. Fetching them once at campaign start used
  // to freeze a snapshot for the whole run — an operator editing a default
  // header mid-campaign would not see it applied. The central 60s-cached
  // source picks up edits within the cache TTL. This map is left empty for
  // any future per-campaign custom headers (it merges on top of defaults).
  const customHeadersMap: Record<string, string> = {};

  const trackingOpts: {
    trackOpens: boolean;
    trackClicks: boolean;
    trackingDomain?: string | null;
    openTrackingDomain?: string | null;
    openTag?: string | null;
    clickTag?: string | null;
    linkMap: Map<string, string>;
    batchClickTokens?: Map<string, Map<string, string>>;
    batchUnsubTokens?: Map<string, string>;
  } = {
    trackOpens: campaign.trackOpens,
    trackClicks: campaign.trackClicks,
    trackingDomain: mta?.trackingDomain,
    openTrackingDomain: mta?.openTrackingDomain,
    openTag: campaign.openTag,
    clickTag: campaign.clickTag,
    linkMap: new Map<string, string>(),
  };

  // Pre-register all unique destination URLs once per campaign so every subscriber
  // gets an opaque ?lid= token in their click tracking links (no URL exposed).
  if (campaign.trackClicks && mta?.trackingDomain) {
    try {
      trackingOpts.linkMap = await preregisterCampaignLinks(
        campaign.htmlContent,
        campaignId,
        storage.batchGetOrCreateCampaignLinks.bind(storage)
      );
      logger.info(`${logPrefix} Pre-registered ${trackingOpts.linkMap.size} click tracking link(s)`);
    } catch (err: any) {
      logger.warn(`${logPrefix} preregisterCampaignLinks failed, falling back to legacy url= format: ${err.message}`);
    }
  }

  let precomputedHtml: string | undefined;
  if (isNullsink && mta) {
    precomputedHtml = precomputeBaseHtml(campaign, mta);
  }

  const pendingSuccessIds: string[] = [];
  const pendingFailedIds: string[] = [];
  // Zero-Duplicate Send Guard: rows whose SMTP outcome was AMBIGUOUS (possibly
  // delivered). Buffered separately so the flush finalizes them as
  // terminal-never-resend (status='failed' + class='ambiguous'). Always empty
  // while the flag is OFF, so OFF behaviour is unchanged.
  const pendingAmbiguousIds: string[] = [];
  const guardOn = zeroDupSendGuardEnabled();
  const pendingCaptures: InsertNullsinkCapture[] = [];
  let lastFlushTime = Date.now();
  let flushPromise: Promise<void> | null = null;

  async function flushBuffer(): Promise<void> {
    if (flushPromise) {
      await flushPromise;
    }
    if (pendingSuccessIds.length === 0 && pendingFailedIds.length === 0 && pendingAmbiguousIds.length === 0) return;

    const successBatch = pendingSuccessIds.splice(0);
    const failedBatch = pendingFailedIds.splice(0);
    const ambiguousBatch = pendingAmbiguousIds.splice(0);
    const captureBatch = pendingCaptures.splice(0);

    const doFlush = async () => {
      try {
        const flushOps: Promise<void>[] = [
          retryDbOp(() => storage.bulkFinalizeSends(campaignId, successBatch, failedBatch, ambiguousBatch), `${logPrefix} flushBuffer`),
        ];
        if (captureBatch.length > 0) {
          flushOps.push(storage.bulkCreateNullsinkCaptures(captureBatch).catch((e: any) => {
            logger.error(`${logPrefix} Bulk nullsink capture insert failed: ${e.message}`);
          }));
        }
        await Promise.all(flushOps);
      } catch (err: any) {
        logger.error(`${logPrefix} Bulk finalize failed, entering tiered fallback: ${err.message}`);
        await tieredFinalizeFallback(campaignId, successBatch, failedBatch, logPrefix, err, ambiguousBatch);
      }
      if (acquisitionPoolEnabled) {
        recordAcquisitionPoolSendOutcomes(
          campaignId,
          successBatch,
          [...failedBatch, ...ambiguousBatch],
        ).catch((e: any) => {
          logger.warn(`${logPrefix} Acquisition pool outcome sync failed (non-fatal): ${e?.message || e}`);
        });
      }
      lastFlushTime = Date.now();
    };

    flushPromise = doFlush();
    await flushPromise;
    flushPromise = null;
  }

  async function flushBufferAsync(): Promise<void> {
    if (flushPromise) return;
    if (pendingSuccessIds.length === 0 && pendingFailedIds.length === 0 && pendingAmbiguousIds.length === 0) return;

    const successBatch = pendingSuccessIds.splice(0);
    const failedBatch = pendingFailedIds.splice(0);
    const ambiguousBatch = pendingAmbiguousIds.splice(0);
    const captureBatch = pendingCaptures.splice(0);

    flushPromise = (async () => {
      try {
        const flushOps: Promise<void>[] = [
          retryDbOp(() => storage.bulkFinalizeSends(campaignId, successBatch, failedBatch, ambiguousBatch), `${logPrefix} flushBufferAsync`),
        ];
        if (captureBatch.length > 0) {
          flushOps.push(storage.bulkCreateNullsinkCaptures(captureBatch).catch((e: any) => {
            logger.error(`${logPrefix} Bulk nullsink capture insert failed: ${e.message}`);
          }));
        }
        await Promise.all(flushOps);
      } catch (err: any) {
        logger.error(`${logPrefix} Async flush failed, entering tiered fallback: ${err.message}`);
        await tieredFinalizeFallback(campaignId, successBatch, failedBatch, logPrefix, err, ambiguousBatch);
      }
      if (acquisitionPoolEnabled) {
        recordAcquisitionPoolSendOutcomes(
          campaignId,
          successBatch,
          [...failedBatch, ...ambiguousBatch],
        ).catch((e: any) => {
          logger.warn(`${logPrefix} Acquisition pool outcome sync failed (non-fatal): ${e?.message || e}`);
        });
      }
      lastFlushTime = Date.now();
      flushPromise = null;
    })();
  }

  function shouldFlush(): boolean {
    const bufferSize = pendingSuccessIds.length + pendingFailedIds.length + pendingAmbiguousIds.length;
    return bufferSize >= FLUSH_THRESHOLD || (bufferSize > 0 && Date.now() - lastFlushTime >= FLUSH_INTERVAL_MS);
  }

  let cachedStatus: string = "sending";
  let lastStatusCheck = Date.now();
  let lastHeartbeat = Date.now();

  async function checkStatusAndHeartbeat(forceExecutionCheck = false): Promise<void> {
    // Task #199: report liveness to the worker watchdog on every checkpoint
    // (this function is called frequently inside the send loop) so a wedged
    // entry is only flagged when the loop truly stops advancing.
    hooks?.onProgress?.();
    // The watchdog/duplicate-guard aborts this job's signal when it
    // force-releases the slot; honour it as a clean stop.
    if (hooks?.signal?.aborted && !shouldStop) {
      logger.warn(`${logPrefix} Abort signal received - stopping send loop`);
      shouldStop = true;
    }
    const now = Date.now();
    if (jobId && now - lastHeartbeat >= HEARTBEAT_INTERVAL) {
      await retryDbOp(() => storage.heartbeatJob(jobId!), `${logPrefix} heartbeat`);
      lastHeartbeat = now;
    }
    if (forceExecutionCheck || now - lastStatusCheck >= STATUS_CHECK_INTERVAL) {
      const state = await retryDbOp(
        () => db.execute(sql`
          SELECT status, step_execution_version
          FROM campaigns
          WHERE id=${campaignId}
        `),
        `${logPrefix} executionCheck`,
      );
      const row = state.rows[0] as { status?: string; step_execution_version?: number | string } | undefined;
      cachedStatus = row?.status || "cancelled";
      lastStatusCheck = now;
      if (cachedStatus !== "sending") {
        logger.info(`${logPrefix} Status changed to '${cachedStatus}' - stopping send loop`);
        shouldStop = true;
      } else if (Number(row?.step_execution_version) !== stepExecutionVersion) {
        logger.info(
          `${logPrefix} Execution generation changed from ${stepExecutionVersion} to `
          + `${row?.step_execution_version ?? "missing"} - stopping stale worker`,
        );
        shouldStop = true;
      }
    }
  }

  let prefetchPromise: Promise<Subscriber[]> | null = null;

  // Audience iterator: openers-of-parent for follow-ups, segment cursor
  // otherwise. Both share the (subscriber.id ASC, afterId cursor) contract so
  // the rest of the loop is unchanged.
  function fetchAudienceBatch(cursor: string | undefined): Promise<Subscriber[]> {
    if (audiencePhase === "warm") {
      return storage.getCampaignWarmRecipientsCursor(campaignId, BATCH_SIZE, cursor);
    }
    if (audiencePhase === "acquisition_pool") {
      return getCampaignAcquisitionPoolRecipientsCursor(campaignId, BATCH_SIZE, cursor);
    }
    if (isFollowUp) {
      return storage.getOpenersForParentCampaignCursor(campaign!.parentCampaignId!, BATCH_SIZE, cursor);
    }
    return storage.getSubscribersForSegmentsCursor(
      campaignSegmentIds,
      BATCH_SIZE,
      cursor,
      campaignExcludeSegmentIds,
      false,
      campaign!.prioritizeActiveClickers && audiencePhase === "normal" ? campaignId : undefined,
      similaritySnapshot,
    );
  }

  function startPrefetch(cursor: string | undefined): void {
    prefetchPromise = fetchAudienceBatch(cursor);
  }

  async function getNextBatch(cursor: string | undefined): Promise<Subscriber[]> {
    if (prefetchPromise) {
      try {
        const batch = await prefetchPromise;
        prefetchPromise = null;
        return batch;
      } catch (err) {
        prefetchPromise = null;
        throw err;
      }
    }
    return fetchAudienceBatch(cursor);
  }

  let batchNumber = 0;

  try {
    while (!shouldStop) {
      await checkStatusAndHeartbeat(true);
      if (shouldStop) break;

      // Snowball auto-throttle (Task #154): if this campaign's currently-
      // deferred backlog dominates its already-processed work, pause
      // briefly to let the drain catch up before reserving more contacts
      // (which would just deepen the same backlog).
      if (!SNOWBALL_THROTTLE_DISABLED) {
        try {
          // Task #160: read BOTH numerator and denominator real-time from
          // campaign_sends (single COUNT(*) FILTER scan over the
          // composite index campaign_sends_campaign_status_idx). The
          // previous implementation read `processed` from the cumulative
          // `campaigns.sent_count + failed_count` — those are derived
          // counters maintained incrementally, and any drift (constated
          // 2026-05-15 prod incident: ratio plateaued at 0.801 even after
          // the drain finished consuming the deferred backlog) leaves the
          // sender sleeping forever in the throttle branch. Using the
          // single source of truth eliminates that failure mode.
          //
          // 30s in-memory cache per campaign keeps the per-iteration cost
          // bounded — the sender loop wakes ~every 250ms, the throttle
          // branch is hit ~every iteration, but the underlying numbers
          // don't change meaningfully on a sub-30s timescale at the
          // throttle threshold.
          const cached = snowballCache.get(campaignId);
          const nowMs = Date.now();
          let deferredNow: number;
          let processedNow: number;
          if (cached && nowMs - cached.ts < SNOWBALL_CACHE_TTL_MS) {
            deferredNow = cached.deferred;
            processedNow = cached.processed;
          } else {
            const ratioRow = await retryDbOp(
              () => db.execute(sql`
                SELECT
                  COUNT(*) FILTER (
                    WHERE status = 'pending' AND eligible_at IS NOT NULL
                  )::bigint AS deferred,
                  COUNT(*) FILTER (
                    WHERE status IN ('sent', 'failed', 'bounced')
                  )::bigint AS processed
                FROM campaign_sends
                WHERE campaign_id = ${campaignId}
              `),
              `${logPrefix} snowballRatioCheck`,
            );
            const row = ratioRow.rows[0] as { deferred?: string | number; processed?: string | number } | undefined;
            deferredNow = Number(row?.deferred ?? 0);
            processedNow = Number(row?.processed ?? 0);
            snowballCache.set(campaignId, { ts: nowMs, deferred: deferredNow, processed: processedNow });
          }
          const denom = deferredNow + processedNow;
          const ratio = denom > 0 ? deferredNow / denom : 0;
          pressureGuardSenderDeferredRatio.set({ campaign_id: campaignId }, ratio);

          if (deferredNow >= SNOWBALL_THROTTLE_MIN_DEFERRED && ratio > SNOWBALL_THROTTLE_THRESHOLD) {
            pressureGuardSenderThrottledTotal.inc({ campaign_id: campaignId });
            // Persist the engagement on the campaign row so the UI can
            // render "Throttled N times" even after a process restart
            // (Prometheus counters are in-memory and reset on pm2 reload).
            // Best-effort: failure to persist must not abort the throttle.
            db.execute(sql`UPDATE campaigns SET snowball_throttled_count = snowball_throttled_count + 1 WHERE id = ${campaignId}`)
              .catch((e: any) => logger.warn(`${logPrefix} snowball counter UPDATE failed (non-fatal): ${e?.message || e}`));
            logger.warn(
              `${logPrefix} Snowball auto-throttle engaged: deferred=${deferredNow}, processed=${processedNow}, ratio=${ratio.toFixed(3)} > ${SNOWBALL_THROTTLE_THRESHOLD} — sleeping ${SNOWBALL_THROTTLE_SLEEP_MS}ms to let pressure-guard drain catch up`,
            );
            const sleepUntil = Date.now() + SNOWBALL_THROTTLE_SLEEP_MS;
            while (Date.now() < sleepUntil && !shouldStop) {
              const wait = Math.min(5_000, sleepUntil - Date.now());
              await new Promise(r => setTimeout(r, wait));
              await checkStatusAndHeartbeat();
            }
            continue;
          }
        } catch (err: any) {
          // Non-fatal: if we can't compute the ratio, fall through and let
          // the regular send loop proceed. The drain worker is still
          // running independently, so the worst case is we don't throttle
          // this iteration.
          logger.warn(`${logPrefix} Snowball ratio check failed (non-fatal, proceeding): ${err?.message || err}`);
        }
      }

      if (consecutiveSmtpFailures >= MAX_CONSECUTIVE_FAILURES && mta) {
        logger.error(`${logPrefix} ${consecutiveSmtpFailures} consecutive SMTP failures - pausing`);
        await storage.updateCampaign(campaignId, { status: "paused", pauseReason: "mta_down" });
        closeTransporter(mta.id);
        await storage.logError({ type: "campaign_paused", severity: "warning", message: `Campaign auto-paused after ${consecutiveSmtpFailures} consecutive SMTP failures`, campaignId, details: `MTA: ${mta.name}, sent: ${totalSent}, failed: ${totalFailed}` }).catch((err: any) => {
          logger.warn(`${logPrefix} logError DB write failed: ${err.message}`);
        });
        shouldStop = true;
        break;
      }

      // Step-by-step sending (Task #242): early-exit BEFORE any batch fetch
      // when the persisted counter is already at or above the limit.  This
      // handles crash-recovery: if persistStepCount() wrote the final count
      // but the subsequent pause UPDATE hadn't committed, the campaign restarts
      // as 'sending' with stepProcessedCount == stepSendLimit.  Without this
      // check the sender would reserve one recipient, deliver it, and only
      // then pause — exceeding the operator's intent.
      if (stepSendLimit !== null && !stepLimitReached && stepProcessedCount >= stepSendLimit) {
        stepLimitReached = true;
        logger.info(`${logPrefix} [STEP] Persisted count (${stepProcessedCount}) >= limit (${stepSendLimit}) at loop top — pausing without further reservation`);
        await persistStepPause();
        break;
      }

      if (audienceAlreadyExhausted) {
        logger.info(`${logPrefix} Normal audience was already durably exhausted; skipping enumeration`);
        break;
      }
      const batch = await retryDbOp(() => getNextBatch(cursorId), `${logPrefix} getNextBatch`);
      if (batch.length === 0) {
        if (audiencePhase === "warm") {
          const transitioned = await storage.checkpointCampaignWarmStart(
            campaignId, cursorId ?? null, "normal", stepExecutionVersion, durableStepProcessedCount,
          );
          if (!transitioned) {
            logger.warn(`${logPrefix} Warm phase transition lost monotonic checkpoint race; stopping stale worker`);
            shouldStop = true;
            break;
          }
          audiencePhase = "normal";
          cursorId = (campaign as any).stepCursorId ?? undefined;
          prefetchPromise = null;
          logger.info(`${logPrefix} Warm-start phase exhausted; switching durably to normal audience order`);
          continue;
        }
        if (audiencePhase === "normal" && acquisitionPoolPending) {
          audiencePhase = "acquisition_pool";
          cursorId = (campaign as any).acquisitionPoolCursorId ?? undefined;
          prefetchPromise = null;
          logger.info(`${logPrefix} Normal audience exhausted; switching to reserved acquisition pool snapshot`);
          continue;
        }
        if (audiencePhase === "acquisition_pool") {
          await checkpointCampaignAcquisitionPool(campaignId, cursorId ?? null, "done").catch((e: any) => {
            logger.warn(`${logPrefix} Acquisition pool done checkpoint failed (non-fatal): ${e?.message || e}`);
          });
          acquisitionPoolPending = false;
          logger.info(`${logPrefix} Acquisition pool snapshot exhausted`);
        }
        if (campaign.prioritizeActiveClickers) {
          const exhausted = await storage.markCampaignWarmAudienceExhausted(
            campaignId,
            stepExecutionVersion,
            durableStepProcessedCount,
            stepDurableCursorId ?? null,
          );
          if (!exhausted) {
            logger.warn(`${logPrefix} Lost execution ownership while marking audience exhaustion`);
            shouldStop = true;
          }
        }
        logger.info(`${logPrefix} No more subscribers to process (batchNumber: ${batchNumber})`);
        break;
      }
      batchNumber++;

      // Step-by-step sending (Task #242): cap the slice BEFORE the cursor
      // advances and BEFORE the pressure-guard reservation, so the total of
      // (deferred + reserved) contacts for this step never exceeds the step
      // budget. The cursor only advances as far as the last capped contact,
      // ensuring the remaining contacts in the outer batch are picked up in
      // the next step. Without this cap:
      //   - An entire 10k/15k batch would be reserved (and some deferred)
      //     before the limit check fires, leaking sends into the background.
      //   - cursorId would advance past the uncapped tail, permanently
      //     skipping those recipients.
      let batchCapped = (stepSendLimit !== null && !stepLimitReached)
        ? batch.slice(0, Math.max(1, stepSendLimit - stepProcessedCount))
        : batch;

      // Capture the old fetch cursor BEFORE advancing it.
      // prevCursorId is the end of the PREVIOUS batch (= start of this one).
      const prevCursorId = cursorId;

      // Fetch cursor advances to end of batchCapped so:
      //   (a) the step cap is enforced (uncapped tail not touched this step), and
      //   (b) prefetch for the NEXT outer batch can start immediately.
      // In-memory only — NOT yet written to the DB.
      cursorId = batchCapped[batchCapped.length - 1].id;

      // Task #282: classify every path (including urgent campaigns) before
      // pressure reservation. Observe mode persists would-block telemetry and
      // returns the byte-for-byte audience; enforce mode applies deterministic
      // cooling/probation eligibility.
      const riskInputCount = batchCapped.length;
      const riskClassified = await retryDbOp(
        () => classifyAudienceBatch(
          campaignId,
          audiencePhase === "warm" ? `warm:${cursorId!}` : cursorId!,
          batchCapped,
          { decrementPendingForBlocked: true },
        ),
        `${logPrefix} orangeWanadooRisk`,
      );
      batchCapped = riskClassified.subscribers;
      const riskSkippedCount = riskInputCount - batchCapped.length;
      logger.info(
        `${logPrefix} [ORANGE_WANADOO] mode=${riskClassified.summary.mode} `
        + `tiers=${JSON.stringify(riskClassified.summary.countsByTier)} skipped=${riskSkippedCount} `
        + `warnings=${riskClassified.summary.warnings.join(",") || "none"}`,
      );
      if (riskSkippedCount > 0) {
        processedCount += riskSkippedCount;
        await accountStepProcessed(riskSkippedCount);
        if (shouldStop) break;
      }
      if (batchCapped.length === 0) {
        if (audiencePhase === "warm") {
          durableStepProcessedCount = stepProcessedCount;
          const checkpointed = await storage.checkpointCampaignWarmStart(
            campaignId, cursorId ?? null, "warm", stepExecutionVersion, durableStepProcessedCount,
          );
          if (!checkpointed) {
            logger.warn(`${logPrefix} Lost warm checkpoint ownership after risk filtering; stopping stale worker`);
            shouldStop = true;
            break;
          }
        } else if (audiencePhase === "acquisition_pool") {
          durableStepProcessedCount = stepProcessedCount;
          await checkpointCampaignAcquisitionPool(campaignId, cursorId ?? null, "pending").catch((e: any) => {
            logger.warn(`${logPrefix} Acquisition pool checkpoint failed after risk filtering (non-fatal): ${e?.message || e}`);
          });
        } else {
          stepDurableCursorId = cursorId;
          durableStepProcessedCount = stepProcessedCount;
          if (!await persistStepCount()) break;
        }
        startPrefetch(cursorId);
        continue;
      }

      // Serialize prefetch with the previous batch's background finalize so a
      // single campaign never holds two main-pool connections at the same time.
      // This is what lets WORKER_PG_POOL_MAX cover MAX_CONCURRENT_CAMPAIGNS
      // 1:1 instead of needing 2× headroom.
      // Durable cursor checkpoint: after flushPromise resolves, the PREVIOUS
      // batch's sends are fully finalized in the DB (sent/failed rows written).
      // We can now safely advance the durable cursor to prevCursorId — the END
      // of the previous batch — and immediately persist both count and cursor.
      //
      // This means:
      //   • If the process crashes later during THIS batch, restart reloads a
      //     cursor that points to prevCursorId (start of this batch), re-fetches
      //     the whole batch, and does NOT permanently skip any recipients.
      //   • If persistStepCount() fires mid-batch (via accountStepProcessed),
      //     it writes (count, prevCursorId), which is conservative but safe.
      await runAfterDurableFinalization(flushPromise, async () => {
        if (audiencePhase === "normal" && stepSendLimit !== null && !stepLimitReached) {
          stepDurableCursorId = prevCursorId;
          await persistStepCount();
        }
      });

      startPrefetch(cursorId);

      const subscriberIds = batchCapped.map(s => s.id);
      // Marketing Pressure Guard (Task #144): atomic CAS on
      // subscribers.last_sent_at filters contacts who received an email
      // from any other campaign within the past 6h. Losers are inserted
      // as deferred pending rows for the pressure-guard-worker to drain.
      //
      // No bypass: if the reserve query fails we re-throw so the
      // job-level handler requeues with exponential backoff. We will NOT
      // fall back to the legacy reserveSendSlot path — that would let
      // sends slip past the 6h guard exactly when the system is fragile.
      // Bootstrap readiness is asserted before the first batch (see the
      // call site at the top of sendCampaignWithJob).
      const reservedIds: string[] = await retryDbOp(
        () => storage.pressureGuardReserveSendSlots(campaignId, subscriberIds),
        `${logPrefix} pressureGuardReserve`,
      );

      const reservedSet = new Set(reservedIds);
      // Derive send/skip sets from batchCapped, not from the full batch — the
      // uncapped tail was never submitted to the pressure guard and must not
      // be counted as processed.
      const subscribersToSend = batchCapped.filter(s => reservedSet.has(s.id));
      const skippedCount = batchCapped.length - subscribersToSend.length;
      // The persisted step count and cursor always describe the same durable
      // boundary. If this batch is replayed after a crash, these rows were not
      // included in the restored count and must be counted exactly once now.
      processedCount += skippedCount;
      // Step accounting: pressure-guard-deferred contacts count toward raw
      // processed so the step limit reflects true throughput.
      if (skippedCount > 0) await accountStepProcessed(skippedCount);
      if (shouldStop) break;

      if (subscribersToSend.length === 0) {
        logger.info(`${logPrefix} Batch ${batchNumber}: All ${batchCapped.length} subscribers already processed, skipping`);
        if (!stepLimitReached) {
          durableStepProcessedCount = stepProcessedCount;
          if (audiencePhase === "warm") {
            if (!await storage.checkpointCampaignWarmStart(
              campaignId, cursorId ?? null, "warm", stepExecutionVersion, durableStepProcessedCount,
            )) {
              shouldStop = true;
              break;
            }
          } else if (audiencePhase === "acquisition_pool") {
            await checkpointCampaignAcquisitionPool(campaignId, cursorId ?? null, "pending").catch((e: any) => {
              logger.warn(`${logPrefix} Acquisition pool checkpoint failed on skipped batch (non-fatal): ${e?.message || e}`);
            });
          } else {
            stepDurableCursorId = cursorId;
            if (!await persistStepCount()) break;
          }
        }
        continue;
      }

      logger.info(`${logPrefix} Batch ${batchNumber}: ${subscribersToSend.length} to send (${skippedCount} skipped, cap=${batchCapped.length}/${batch.length})`);

      // ── Generate short tracking tokens for this batch ───────────────────
      if (mta?.trackingDomain) {
        const batchSubIds = subscribersToSend.map(s => s.id);
        const linkIds = [...trackingOpts.linkMap.values()];
        try {
          const [clickTokens, unsubTokens] = await Promise.all([
            linkIds.length > 0 && campaign.trackClicks
              ? storage.batchCreateClickTokens(campaignId, batchSubIds, linkIds)
              : Promise.resolve(new Map<string, Map<string, string>>()),
            storage.batchCreateUnsubscribeTokens(campaignId, batchSubIds),
          ]);
          trackingOpts.batchClickTokens = clickTokens;
          trackingOpts.batchUnsubTokens = unsubTokens;
        } catch (err: any) {
          logger.warn(`${logPrefix} Batch ${batchNumber}: token generation failed, falling back to HMAC links: ${err.message}`);
          trackingOpts.batchClickTokens = undefined;
          trackingOpts.batchUnsubTokens = undefined;
        }
      }

      if (isNullsink && mta) {
        const SUB_BATCH = 2500;
        for (let i = 0; i < subscribersToSend.length; i += SUB_BATCH) {
          if (shouldStop) break;

          // Cap sub-batch to the remaining step budget so small limits are
          // honoured to within one sub-batch, not one full outer batch.
          const stepRemaining = stepSendLimit !== null && !stepLimitReached
            ? Math.max(0, stepSendLimit - stepProcessedCount)
            : Infinity;
          const subBatch = subscribersToSend.slice(i, i + Math.min(SUB_BATCH, stepRemaining || 1));
          const results = sendEmailBatchNullsink(mta, subBatch, campaign, trackingOpts, customHeadersMap, precomputedHtml);

          for (const r of results) {
            processedCount++;
            if (r.success) {
              totalSent++;
              pendingSuccessIds.push(r.subscriberId);
              consecutiveSmtpFailures = 0;
            } else {
              totalFailed++;
              pendingFailedIds.push(r.subscriberId);
              consecutiveSmtpFailures++;
            }
            if (r.capture) {
              pendingCaptures.push(r.capture);
            }
          }
          // Step accounting for nullsink sub-batch.
          await accountStepProcessed(subBatch.length);
          if (shouldStop) break;

          if (shouldFlush()) {
            await flushBufferAsync();
          }

          if (i > 0 && i % (SUB_BATCH * 4) === 0) {
            await checkStatusAndHeartbeat();
          }
        }
      }
      else if (mta) {
        const batchDelayMs = Math.max(0, Math.floor((concurrency / emailsPerMinute) * 60000));

        for (let i = 0; i < subscribersToSend.length; i += concurrency) {
          if (shouldStop) break;

          // Cap chunk to the remaining step budget so small limits are
          // honoured to within one concurrency slice.
          const stepRemaining = stepSendLimit !== null && !stepLimitReached
            ? Math.max(0, stepSendLimit - stepProcessedCount)
            : Infinity;
          const chunk = subscribersToSend.slice(i, i + Math.min(concurrency, stepRemaining || 1));

          await retryDbOp(
            () => storage.bulkInsertCampaignSendAttempts(campaignId, chunk.map(s => s.id)),
            `${logPrefix} markAttempting`
          );

          const results = await Promise.allSettled(
            chunk.map(subscriber => {
              return (async () => {
                try {
                  const result = await sendEmailWithNullsink(mta, subscriber, campaign, trackingOpts, customHeadersMap);
                  return { success: result.success, subscriberId: subscriber.id, email: subscriber.email, error: result.error, outcomeClass: result.outcomeClass };
                } catch (error: any) {
                  return { success: false, subscriberId: subscriber.id, email: subscriber.email, error: error.message, outcomeClass: guardOn ? classifySmtpFailure(error) : undefined };
                }
              })();
            })
          );

          for (let j = 0; j < results.length; j++) {
            processedCount++;
            const result = results[j];
            if (result.status === "fulfilled") {
              if (result.value.success) {
                totalSent++;
                pendingSuccessIds.push(result.value.subscriberId);
                consecutiveSmtpFailures = 0;
              } else {
                totalFailed++;
                if (guardOn && result.value.outcomeClass === "ambiguous") {
                  pendingAmbiguousIds.push(result.value.subscriberId);
                } else {
                  pendingFailedIds.push(result.value.subscriberId);
                }
                consecutiveSmtpFailures++;
                storage.logError({ type: "send_failed", severity: "error", message: `Failed: ${result.value.error}`, email: result.value.email, campaignId, subscriberId: result.value.subscriberId }).catch((err: any) => {
                  logger.warn(`${logPrefix} logError DB write failed: ${err.message}`);
                });
              }
            } else {
              totalFailed++;
              // Promise rejection here means the per-send wrapper threw OUTSIDE its
              // own try/catch — a truly unknown outcome. Under the guard, treat as
              // ambiguous (never resend) rather than retryable.
              if (guardOn) {
                pendingAmbiguousIds.push(chunk[j].id);
              } else {
                pendingFailedIds.push(chunk[j].id);
              }
              consecutiveSmtpFailures++;
            }
          }
          // Step accounting for SMTP chunk.
          await accountStepProcessed(chunk.length);

          if (shouldFlush()) {
            await flushBufferAsync();
          }

          if (shouldStop) break;

          if (batchDelayMs > 0 && i + concurrency < subscribersToSend.length) {
            await new Promise(resolve => setTimeout(resolve, batchDelayMs));
          }

          if (i > 0 && i % (concurrency * 10) === 0) {
            await checkStatusAndHeartbeat();
          }
        }
      }

      if (flushPromise) {
        await flushPromise;
      }
      await flushBuffer();
      if (shouldStop) break;
      if (audiencePhase === "warm") {
        warmCursorId = cursorId;
        durableStepProcessedCount = stepProcessedCount;
        const checkpointed = await storage.checkpointCampaignWarmStart(
          campaignId,
          warmCursorId ?? null,
          "warm",
          stepExecutionVersion,
          durableStepProcessedCount,
        );
        if (!checkpointed) {
          logger.warn(`${logPrefix} Lost warm checkpoint ownership after finalization; stopping stale worker`);
          shouldStop = true;
          break;
        }
      } else if (audiencePhase === "acquisition_pool") {
        durableStepProcessedCount = stepProcessedCount;
        await checkpointCampaignAcquisitionPool(campaignId, cursorId ?? null, "pending").catch((e: any) => {
          logger.warn(`${logPrefix} Acquisition pool batch checkpoint failed (non-fatal): ${e?.message || e}`);
        });
      } else {
        stepDurableCursorId = cursorId;
        durableStepProcessedCount = stepProcessedCount;
      }
      // Persist step counter at the end of each outer batch (belt-and-
      // suspenders alongside the periodic persist in accountStepProcessed).
      if (audiencePhase === "normal" && !stepLimitReached) {
        await persistStepCount();
      }

      const elapsed = (Date.now() - startTime) / 1000;
      const rate = processedCount / elapsed * 60;
      logger.info(`${logPrefix} Progress ${processedCount}/${total} (${rate.toFixed(0)}/min) - Sent: ${totalSent}, Failed: ${totalFailed}`);

      jobEvents.emitProgress({
        jobType: "campaign",
        jobId: campaignId,
        campaignId,
        status: "processing",
        processedRows: processedCount,
        totalRows: total,
        sentCount: totalSent,
        failedCount: totalFailed,
        pendingCount: total - processedCount,
      });
    }
  } catch (error: any) {
    logger.error(`${logPrefix} Fatal error in send loop: ${error.message}`, { stack: error.stack });
    let propagatedError: any = error;

    try {
      if (flushPromise) await flushPromise;
      await flushBuffer();
    } catch (flushErr: any) {
      logger.error(`${logPrefix} Emergency flush failed: ${flushErr.message}`);
      propagatedError = prioritizeFinalizationDurabilityError(error, flushErr);
    }

    // NOTE: do NOT call closeTransporter(mta.id) here. The transporterPool is
    // a process-wide cache shared by all concurrent campaigns sending via the
    // same MTA. Closing it on a fatal error in this campaign yanks the pool
    // out from under every other campaign mid-sendMail() and produces a
    // cascade of "Cannot use a pool after calling end on the pool" errors,
    // marking 10+ campaigns failed in the same millisecond. Same reasoning
    // for closeNullsinkTransporter(). Nodemailer's socketTimeout handles
    // idle connection cleanup; on process exit pools die with the process.

      const fatalClassified = (propagatedError as any)?.senderFinalizationIncomplete
        ? {
            transient: false,
            kind: "finalization_incomplete",
            code: undefined,
            message: propagatedError.message,
          }
        : (propagatedError as any)?.senderRetriesExhausted
      ? (propagatedError as any).classification
      : classifyDbError(propagatedError);
    if (fatalClassified.transient) {
      logger.warn(`${logPrefix} Transient DB error — re-throwing for job-level requeue (sent: ${totalSent}, failed: ${totalFailed}, processed: ${processedCount}/${total}) [kind=${fatalClassified.kind}, code=${fatalClassified.code ?? 'n/a'}]`);
    } else {
      await storage.updateCampaignStatusAtomic(campaignId, "failed", "sending").catch((err: any) => {
        logger.warn(`${logPrefix} Failed to mark campaign as failed: ${err.message}`);
      });
      await storage.logError({
        type: "campaign_fatal",
        severity: "error",
        message: `Campaign send failed: ${propagatedError.message}`,
        campaignId,
        details: `sent: ${totalSent}, failed: ${totalFailed}, processed: ${processedCount}/${total}`,
      }).catch((err: any) => {
        logger.warn(`${logPrefix} logError DB write failed: ${err.message}`);
      });
    }

    jobEvents.emitProgress({
      jobType: "campaign",
      jobId: campaignId,
      campaignId,
      status: "failed",
      processedRows: processedCount,
      totalRows: total,
      sentCount: totalSent,
      failedCount: totalFailed,
      errorMessage: propagatedError.message || "Unknown error",
    });

    throw propagatedError;
  }

  if (flushPromise) {
    await flushPromise;
  }
  await flushBuffer();

  // NOTE: do NOT call closeTransporter(mta.id) here on normal completion.
  // See the long comment in the catch block above — the transporterPool is a
  // process-wide cache shared by all concurrent campaigns on this MTA, so
  // closing it on success kills any peer campaign mid-sendMail().

  // After flushBuffer() all current-run sends are finalized (sent/failed).
  // Explicit retry carry-overs can remain pending when their subscriber IDs
  // sit before the durable audience cursor. Convert ONLY rows carrying retry
  // history back to failed so the retry phase below can pick them up.
  //
  // Never age ordinary pending rows into failed here or at sender startup:
  // pressureGuardReserveSendSlots creates the whole outer batch as pending
  // before SMTP dispatch. If the job restarts mid-batch, those rows are valid
  // resumable work, not failures.
  try {
    const carryOverPending = await storage.recoverRetryCarryoverPendingSends(campaignId);
    if (carryOverPending > 0) {
      totalFailed += carryOverPending;
      logger.info(`${logPrefix} Recovered ${carryOverPending} carry-over pending send(s) for retry phase`);
    }
  } catch (recoveryErr: unknown) {
    const msg = recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr);
    logger.warn(`${logPrefix} Carry-over pending recovery failed (non-fatal): ${msg}`);
  }

  try {
    const dbCounts = await retryDbOp(
      () => storage.getCampaignSendCounts(campaignId),
      `${logPrefix} syncTotalFailed`
    );
    if (dbCounts.failed > totalFailed) {
      logger.info(`${logPrefix} Syncing totalFailed: in-memory=${totalFailed}, DB=${dbCounts.failed} (carry-over from previous crashed passes)`);
      totalFailed = dbCounts.failed;
    }
  } catch (syncErr: unknown) {
    const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
    logger.warn(`${logPrefix} Failed-count DB sync failed (non-fatal): ${msg}`);
  }

  const RETRY_WINDOW_MS = 12 * 60 * 60 * 1000;
  // `campaign` was loaded before the first send and can still have
  // firstSendAt=null even though the DB set it during this run. Refresh once
  // before retries so a long-running sender cannot inherit a 12h retry window
  // that extends beyond the campaign wall-clock deadline.
  const deadlineSnapshot = await storage.getCampaign(campaignId);
  const firstSendAtForDeadline = deadlineSnapshot?.firstSendAt ?? campaign.firstSendAt;
  const configuredRetryDeadline = campaign.retryUntil ? campaign.retryUntil.getTime() : Date.now() + RETRY_WINDOW_MS;
  const campaignDeadlineMs = firstSendAtForDeadline
    ? new Date(firstSendAtForDeadline).getTime() + CAMPAIGN_PRESSURE_FORCE_AFTER_HOURS * 60 * 60 * 1000
    : Number.POSITIVE_INFINITY;
  const retryDeadline = Math.min(configuredRetryDeadline, campaignDeadlineMs);

  if (totalFailed > 0 && !shouldStop && Date.now() < retryDeadline) {
    logger.info(`${logPrefix} Starting retry phase for ${totalFailed} failed emails (deadline: ${new Date(retryDeadline).toISOString()})`);

    let retryPass = 0;
    const retrySubscriberIsEligible = (subscriber: Subscriber): boolean => {
      const tags = Array.isArray(subscriber.tags) ? subscriber.tags : [];
      const suppressed = subscriber.suppressedUntil
        ? new Date(subscriber.suppressedUntil).getTime() > Date.now()
        : false;
      const unsubscribeTag = campaign.unsubscribeTag;
      return !suppressed
        && !tags.includes("BCK")
        && !(unsubscribeTag && tags.includes(unsubscribeTag));
    };

    while (!shouldStop && Date.now() < retryDeadline) {
      const failedSends = await retryDbOp(
        () => storage.getFailedSendsForRetry(campaignId, BATCH_SIZE),
        `${logPrefix} getFailedSendsForRetry`
      );

      if (failedSends.length === 0) {
        logger.info(`${logPrefix} Retry phase complete - all failed sends recovered`);
        break;
      }

      retryPass++;
      logger.info(`${logPrefix} Retry pass ${retryPass}: ${failedSends.length} failed sends to retry`);

      // Apply the same Orange/Wanadoo policy before changing a failed row
      // back to pending. Policy-blocked rows were already failed, so marking
      // their terminal class deliberately leaves campaign counters unchanged.
      const retryRisk = await retryDbOp(
        () => classifyAudienceBatch(
          campaignId,
          `retry:${failedSends[0].subscriberId}:${failedSends[failedSends.length - 1].subscriberId}:${failedSends.length}`,
          failedSends.map((s) => ({ id: s.subscriberId, email: s.email })),
        ),
        `${logPrefix} orangeWanadooRetryRisk`,
      );
      const retryRiskAllowed = new Set(retryRisk.subscribers.map((subscriber) => subscriber.id));
      const policyBlockedIds = failedSends
        .map((send) => send.subscriberId)
        .filter((id) => !retryRiskAllowed.has(id));
      if (policyBlockedIds.length > 0) {
        await db.execute(sql`
          UPDATE campaign_sends SET smtp_outcome_class='policy_blocked'
          WHERE campaign_id=${campaignId} AND status='failed'
            AND subscriber_id = ANY(${`{${policyBlockedIds.map((id) => `"${id}"`).join(",")}}`}::text[])
        `);
        logger.info(`${logPrefix} Retry pass ${retryPass}: terminalized ${policyBlockedIds.length} Orange/Wanadoo policy-blocked sends`);
      }
      const retrySubIds = failedSends
        .map((send) => send.subscriberId)
        .filter((id) => retryRiskAllowed.has(id));
      if (retrySubIds.length === 0) {
        logger.info(`${logPrefix} Retry pass ${retryPass}: no failed sends remained eligible after risk policy`);
        break;
      }
      const markedIds = await retryDbOp(
        () => storage.bulkMarkSendsForRetry(campaignId, retrySubIds),
        `${logPrefix} bulkMarkSendsForRetry`
      );
      const markedSet = new Set(markedIds);
      const retryableSends = failedSends.filter((send) => markedSet.has(send.subscriberId));
      // A live unsubscribe/suppression can win the race between retry
      // selection and transition to pending. Do not send rows that lost the
      // guarded transition; leaving them failed avoids a hot retry loop and
      // preserves the terminal failed counter.
      if (retryableSends.length === 0) {
        logger.info(`${logPrefix} Retry pass ${retryPass}: no sends remained eligible after guarded retry transition`);
        break;
      }
      logger.info(`${logPrefix} Retry pass ${retryPass}: Marked ${retryableSends.length} sends for retry`);

      for (let i = 0; i < retryableSends.length; i += concurrency) {
        if (shouldStop) break;

        const chunk = retryableSends.slice(i, i + concurrency);
        // Last line of defense for state that changed after retry selection:
        // do not put a newly suppressed, bounced, or campaign-unsubscribed
        // recipient on the SMTP wire. These rows are pending at this point,
        // so terminalizing them also keeps campaign counters truthful.
        const chunkIds = chunk.map((send) => send.subscriberId);
        const liveEligible = await db.execute(sql`
          SELECT s.id
          FROM subscribers s
          WHERE s.id=ANY(${`{${chunkIds.map((id) => `"${id}"`).join(",")}}`}::text[])
            AND (s.suppressed_until IS NULL OR s.suppressed_until <= NOW())
            AND NOT ('BCK'=ANY(COALESCE(s.tags,ARRAY[]::text[])))
            AND (${campaign.unsubscribeTag}::text IS NULL
              OR NOT (${campaign.unsubscribeTag}::text=ANY(COALESCE(s.tags,ARRAY[]::text[]))))
            AND NOT EXISTS (
              SELECT 1 FROM campaign_stats unsub
              WHERE unsub.campaign_id=${campaignId}
                AND unsub.subscriber_id=s.id
                AND unsub.type='unsubscribe'
            )
        `);
        const liveEligibleIds = new Set(liveEligible.rows.map((row: any) => String(row.id)));
        const rejectedRetryIds = chunkIds.filter((id) => !liveEligibleIds.has(id));
        if (rejectedRetryIds.length > 0) {
          const rejectedArray = `{${rejectedRetryIds.map((id) => `"${id}"`).join(",")}}`;
          const terminalized = await db.execute(sql`
            UPDATE campaign_sends SET status='failed', smtp_outcome_class='policy_blocked'
            WHERE campaign_id=${campaignId} AND status='pending'
              AND subscriber_id=ANY(${rejectedArray}::text[])
            RETURNING subscriber_id
          `);
          if (terminalized.rows.length > 0) {
            await db.execute(sql`
              UPDATE campaigns SET pending_count=GREATEST(pending_count-${terminalized.rows.length},0),
                failed_count=failed_count+${terminalized.rows.length}
              WHERE id=${campaignId}
            `);
          }
        }
        const rejectedSet = new Set(rejectedRetryIds);
        const dispatchChunk = chunk.filter((send) => !rejectedSet.has(send.subscriberId));
        if (dispatchChunk.length === 0) continue;

        if (isNullsink && mta) {
          const subscriberObjects = await Promise.all(
            dispatchChunk.map(async (s) => {
              const sub = await storage.getSubscriber(s.subscriberId);
              return sub;
            })
          );
          const validSubs: Subscriber[] = [];
          subscriberObjects.forEach((subscriber, index) => {
            if (subscriber && retrySubscriberIsEligible(subscriber)) {
              validSubs.push(subscriber);
            } else {
              pendingFailedIds.push(dispatchChunk[index].subscriberId);
            }
          });

          if (validSubs.length > 0) {
            const results = sendEmailBatchNullsink(mta, validSubs, campaign, trackingOpts, customHeadersMap, precomputedHtml);
            for (const r of results) {
              if (r.success) {
                totalSent++;
                totalFailed--;
                pendingSuccessIds.push(r.subscriberId);
              } else {
                pendingFailedIds.push(r.subscriberId);
              }
              if (r.capture) pendingCaptures.push(r.capture);
            }
          }
        } else if (mta) {
          await retryDbOp(
            () => storage.bulkInsertCampaignSendAttempts(campaignId, dispatchChunk.map(s => s.subscriberId)),
            `${logPrefix} retryMarkAttempting`
          );

          const results = await Promise.allSettled(
            dispatchChunk.map(async (s) => {
              const sub = await storage.getSubscriber(s.subscriberId);
              if (!sub) return { success: false, subscriberId: s.subscriberId, email: s.email, error: 'Subscriber not found', outcomeClass: undefined };
              if (!retrySubscriberIsEligible(sub)) {
                return {
                  success: false,
                  subscriberId: sub.id,
                  email: sub.email,
                  error: "Subscriber became suppressed or unsubscribed before retry dispatch",
                  outcomeClass: undefined,
                };
              }
              try {
                const result = await sendEmailWithNullsink(mta, sub, campaign, trackingOpts, customHeadersMap);
                return { success: result.success, subscriberId: sub.id, email: sub.email, error: result.error, outcomeClass: result.outcomeClass };
              } catch (error: any) {
                return { success: false, subscriberId: sub.id, email: sub.email, error: error.message, outcomeClass: guardOn ? classifySmtpFailure(error) : undefined };
              }
            })
          );

          for (const result of results) {
            if (result.status === 'fulfilled') {
              if (result.value.success) {
                totalSent++;
                totalFailed--;
                pendingSuccessIds.push(result.value.subscriberId);
              } else if (guardOn && result.value.outcomeClass === "ambiguous") {
                // Terminal: stays counted as failed in the DB (class='ambiguous')
                // but is excluded from future retry selection, so it is never
                // resent. No totalFailed change (DB still counts it as failed).
                pendingAmbiguousIds.push(result.value.subscriberId);
              } else {
                pendingFailedIds.push(result.value.subscriberId);
              }
            }
          }
        }

        if (shouldFlush()) {
          await flushBufferAsync();
        }
      }

      if (flushPromise) await flushPromise;
      await flushBuffer();

      await checkStatusAndHeartbeat();
      if (shouldStop) break;

      const backoffMs = Math.min(30000 * Math.pow(2, retryPass - 1), 15 * 60 * 1000);
      logger.info(`${logPrefix} Retry pass ${retryPass} done. Waiting ${Math.round(backoffMs / 1000)}s before next pass`);

      const backoffEnd = Date.now() + backoffMs;
      while (Date.now() < backoffEnd && !shouldStop) {
        const waitTime = Math.min(HEARTBEAT_INTERVAL, backoffEnd - Date.now());
        await new Promise(r => setTimeout(r, waitTime));
        await checkStatusAndHeartbeat();
      }
    }

    if (Date.now() >= retryDeadline) {
      logger.info(`${logPrefix} Retry window expired after 12 hours`);
    }
  }

  // ── Auto-requeue: if failed sends remain and the campaign wasn't manually
  //    stopped, automatically re-enqueue up to MAX_AUTO_RETRIES times so the
  //    operator doesn't have to click "Retry Failed Sends" by hand.
  const campaignDeadlineReached = isCampaignPressureDeadlineReached(firstSendAtForDeadline);
  if (totalFailed > 0 && !shouldStop && !campaignDeadlineReached) {
    try {
      const freshCampaign = await storage.getCampaign(campaignId);
      const currentAutoRetries = freshCampaign?.autoRetryCount ?? 0;
      if (currentAutoRetries < MAX_AUTO_RETRIES) {
        const newCount = currentAutoRetries + 1;
        logger.info(`${logPrefix} Auto-retry ${newCount}/${MAX_AUTO_RETRIES}: requeueing ${totalFailed} failed send(s)`);
        const requeued = await storage.autoRequeueCampaignFailed(campaignId, newCount);
        if (requeued) {
          await messageQueue.notify("campaign_jobs", { campaignId });
          logger.info(`${logPrefix} Auto-retry job enqueued (attempt ${newCount}/${MAX_AUTO_RETRIES})`);
          return;
        }
      } else {
        logger.warn(`${logPrefix} Auto-retry limit reached (${MAX_AUTO_RETRIES}/${MAX_AUTO_RETRIES}). ${totalFailed} send(s) remain permanently failed.`);
      }
    } catch (autoRetryErr: unknown) {
      const msg = autoRetryErr instanceof Error ? autoRetryErr.message : String(autoRetryErr);
      logger.error(`${logPrefix} Auto-requeue failed (non-fatal, will mark completed): ${msg}`);
    }
  } else if (totalFailed > 0 && campaignDeadlineReached) {
    logger.warn(
      `${logPrefix} 72h deadline drain active: skipping automatic requeue for ` +
      `${totalFailed} failed send(s)`,
    );
  }

  if (!shouldStop) {
    try {
      const sendCounts = await storage.getCampaignSendCounts(campaignId);
      const expectedTotal = total;
      const actualTotal = sendCounts.total;
      const discrepancy = expectedTotal - actualTotal;
      const discrepancyPct = expectedTotal > 0 ? Math.abs(discrepancy) / expectedTotal * 100 : 0;

      logger.info(`${logPrefix} RECONCILIATION: expected=${expectedTotal}, actual=${actualTotal} (sent=${sendCounts.sent}, failed=${sendCounts.failed}, pending=${sendCounts.pending}, attempting=${sendCounts.attempting}), discrepancy=${discrepancy} (${discrepancyPct.toFixed(2)}%)`);
      campaignReconciliationDiscrepancy.set({ campaign_id: campaignId }, discrepancyPct);

      if (discrepancyPct > 1 && Math.abs(discrepancy) > 10) {
        logger.warn(`${logPrefix} RECONCILIATION MISMATCH: ${discrepancyPct.toFixed(2)}% discrepancy (${Math.abs(discrepancy)} recipients). Expected ${expectedTotal} from segment, but campaign_sends has ${actualTotal} records.`);
      }
      if (sendCounts.pending > 0) {
        logger.warn(`${logPrefix} RECONCILIATION: ${sendCounts.pending} sends still in pending/reserved status after completion`);
      }
      if (sendCounts.attempting > 0) {
        logger.warn(`${logPrefix} RECONCILIATION: Campaign ${campaignId} completed with ${sendCounts.attempting} sends stuck in 'attempting' state — possible crash during send. Manual review recommended.`);
      }
    } catch (err: any) {
      logger.warn(`${logPrefix} Reconciliation check failed: ${err.message}`);
    }

    // Pressure-guard gate (Task #144): if there are still deferred rows
    // (status='pending' AND eligible_at IS NOT NULL) the campaign is NOT
    // truly done — the pressure-guard worker still owes those subscribers
    // a send attempt. Leaving status='sending' lets the worker keep
    // draining and the existing post-deferred completion path
    // (job-poll re-trigger or worker-completion handler) will mark
    // 'completed' once the deferred queue empties.
    const deferredCheck = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM campaign_sends
      WHERE campaign_id = ${campaignId}
        AND status = 'pending' AND eligible_at IS NOT NULL
    `);
    const deferredRemaining = Number((deferredCheck.rows[0] as { n?: number } | undefined)?.n ?? 0);
    if (deferredRemaining > 0) {
      logger.info(`${logPrefix} Holding 'sending' status: ${deferredRemaining} deferred send(s) still queued by pressure guard`);
      jobEvents.emitProgress({
        jobType: "campaign",
        jobId: campaignId,
        campaignId,
        status: "sending",
        processedRows: processedCount,
        totalRows: total,
        sentCount: totalSent,
        failedCount: totalFailed,
        pendingCount: deferredRemaining,
      });
      return;
    }

    // DB-authoritative failed-gate (2026-06-09): symmetric to the pressure-guard
    // worker's post-drain failed check (pressure-guard-worker.ts). The in-memory
    // auto-requeue above keys off `totalFailed`, which under-counts when the
    // failures were finalized by an earlier crashed/requeued run (or when this
    // finalizing run never accumulated them in memory). With the worker holding
    // the only DB-authoritative gate, the two completion paths RACED: this sender
    // path could flip the campaign to 'completed' off a stale `totalFailed` before
    // the worker's gate fired, stranding tens of thousands of un-retried `failed`
    // rows after a transient MTA outage (observed: a campaign "completed" with
    // 106k failures at retry_count=0). Read the real failed count straight from
    // the DB and auto-requeue instead of completing while retry budget remains —
    // so NEITHER completion path can ever abandon failed sends with budget left.
    const failedGate = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM campaign_sends
      WHERE campaign_id = ${campaignId} AND status = 'failed'
    `);
    const dbFailedRemaining = Number((failedGate.rows[0] as { n?: number } | undefined)?.n ?? 0);
    if (dbFailedRemaining > 0 && !campaignDeadlineReached) {
      const freshForFailGate = await storage.getCampaign(campaignId);
      const currentAutoRetries = freshForFailGate?.autoRetryCount ?? 0;
      if (currentAutoRetries < MAX_AUTO_RETRIES) {
        const newCount = currentAutoRetries + 1;
        const requeued = await storage.autoRequeueCampaignFailed(campaignId, newCount);
        if (requeued) {
          await messageQueue.notify("campaign_jobs", { campaignId });
          logger.info(`${logPrefix} DB failed-gate auto-retry ${newCount}/${MAX_AUTO_RETRIES}: requeued ${dbFailedRemaining} failed send(s) before completion`);
          return;
        }
      } else {
        logger.warn(`${logPrefix} DB failed-gate: auto-retry limit reached (${MAX_AUTO_RETRIES}/${MAX_AUTO_RETRIES}); ${dbFailedRemaining} failed send(s) remain for manual retry`);
      }
    } else if (dbFailedRemaining > 0) {
      logger.warn(
        `${logPrefix} DB failed-gate: 72h deadline drain active; ` +
        `${dbFailedRemaining} failed send(s) remain for manual retry`,
      );
    }

    const completionRetryBudget = campaignDeadlineReached ? 0 : MAX_AUTO_RETRIES;
    const wasCompleted = await storage.completeCampaignIfDrained(campaignId, completionRetryBudget);
    if (wasCompleted) {
      const finalCampaign = await storage.getCampaign(campaignId);
      logger.info(`${logPrefix} COMPLETED: ${finalCampaign?.sentCount} sent, ${finalCampaign?.failedCount} failed`);
      // Auto-resend (Task #56): an ORIGINAL parent that has follow-up enabled
      // gets followUpScheduledAt stamped at completion. The spawner worker
      // (server/workers.ts pollFollowUpCampaigns) will pick it up after the
      // configured delay. Children skip this branch (parentCampaignId set).
      if (!isFollowUp && campaign.followUpEnabled) {
        try {
          await storage.markFollowUpScheduled(campaignId, campaign.followUpDelayHours ?? 36);
          logger.info(`${logPrefix} Follow-up scheduled in ${campaign.followUpDelayHours ?? 36}h`);
        } catch (err: any) {
          logger.warn(`${logPrefix} markFollowUpScheduled failed (non-fatal): ${err?.message || err}`);
        }
      }
      jobEvents.emitProgress({
        jobType: "campaign",
        jobId: campaignId,
        campaignId,
        status: "completed",
        processedRows: processedCount,
        totalRows: total,
        sentCount: finalCampaign?.sentCount || totalSent,
        failedCount: finalCampaign?.failedCount || totalFailed,
        pendingCount: 0,
      });
    } else {
      logger.warn(`${logPrefix} Failed to atomically set status to 'completed' - campaign may have been paused/cancelled`);
    }
  } else {
    logger.info(`${logPrefix} Stopped at ${processedCount} processed, sent: ${totalSent}, failed: ${totalFailed}`);
    jobEvents.emitProgress({
      jobType: "campaign",
      jobId: campaignId,
      campaignId,
      status: "cancelled",
      processedRows: processedCount,
      totalRows: total,
      sentCount: totalSent,
      failedCount: totalFailed,
      pendingCount: total - processedCount,
    });
  }
}
