/**
 * In-memory tracking-event buffer with batched flusher.
 *
 * The HTTP tracking endpoints (open pixel, click redirect, unsubscribe page)
 * push events into this buffer and respond to the client immediately. A timer
 * drains the buffer every FLUSH_INTERVAL_MS into batched multi-row INSERTs
 * against the dedicated trackingPool, turning N synchronous DB writes per
 * second into ~one batched write per type per flush window.
 *
 * Properties:
 *   • Never blocks the request path — enqueue is O(1) and synchronous.
 *   • (campaignId, subscriberId, type) dedupe window collapses Gmail's
 *     "fetch the same open pixel 4 times in 2 seconds" behavior into one row.
 *   • Bounded queue length with drop-oldest + throttled warn — memory-safe
 *     during sustained overload.
 *   • Inside the flusher, the openTag / clickTag / unsubscribeTag side effects
 *     fire only for events that recordFirstOpen/Click marked as truly first
 *     (UPDATE … RETURNING semantics preserved).
 *   • Process-local LRU for getCampaignLinkDestination keeps warm clicks
 *     entirely off the database.
 */
import type { TrackingContext } from "./repositories/campaign-repository";
import { trackingPool, flushPool, getTrackingPoolStats, getFlushPoolStats, safeTrackingQuery } from "./tracking-pool";
import { isPoolCheckoutError } from "./db";
import { isTransientConnError } from "./services/conn-retry";
import { logger } from "./logger";
import {
  UNSUBSCRIBE_COOLING_OFF_DAYS,
  BLOCKED_UNSUBSCRIBE_IPS,
  blockedUnsubMarkerTag,
  COMPLAINT_IPS,
  COMPLAINT_IP_SUPPRESSION_DAYS,
} from "./config/suppression";
import {
  trackingBufferEnqueued,
  trackingBufferFlushed,
  trackingBufferDropped,
  trackingBufferDeduped,
  trackingBufferQueueDepth,
  trackingPoolInUse,
  trackingLinkCacheHits,
} from "./metrics";

export type TrackingEventType = "open" | "click" | "unsubscribe" | "complaint";

interface BaseEvent {
  type: TrackingEventType;
  campaignId: string;
  subscriberId: string;
  link?: string;
  ctx?: TrackingContext;
  enqueuedAt: number;
  openTag?: string | null;
  clickTag?: string | null;
  unsubscribeTag?: string | null;
  _retryCount?: number;
}

function formatUtcTimestamp(epochMs: number): string {
  return new Date(epochMs)
    .toISOString()
    .replace("T", " ")
    .replace("Z", "");
}

const FLUSH_INTERVAL_MS = Number(process.env.TRACKING_FLUSH_INTERVAL_MS || 1500);
const MAX_QUEUE = Number(process.env.TRACKING_BUFFER_MAX || 50_000);
const MAX_BATCH_PER_TYPE = Number(process.env.TRACKING_FLUSH_BATCH_MAX || 5_000);
const DEDUPE_WINDOW_MS = Number(process.env.TRACKING_DEDUPE_WINDOW_MS || 60_000);
const DROP_WARN_INTERVAL_MS = 10_000;
const LINK_CACHE_MAX = Number(process.env.TRACKING_LINK_CACHE_MAX || 5_000);
const MAX_FLUSH_RETRIES = Number(process.env.TRACKING_MAX_FLUSH_RETRIES || 3);
// During a transient DB outage we retry a failed flush WITHOUT consuming the
// bounded MAX_FLUSH_RETRIES budget — instead we retain events and keep retrying
// until they age past this window. Default 30 min comfortably outlasts a typical
// DB restart / failover so brief blips no longer cost open/click events.
const MAX_EVENT_AGE_MS = Number(process.env.TRACKING_MAX_EVENT_AGE_MS || 1_800_000);
const BACKOFF_MAX_INTERVAL_MS = Number(process.env.TRACKING_BACKOFF_MAX_MS || 10_000);
const POOL_PRESSURE_THRESHOLD = 0.85;

// ── Queue ────────────────────────────────────────────────────────────────
let queue: BaseEvent[] = [];
let lastDropWarnAt = 0;
let droppedSinceLastWarn = 0;

// ── Dedupe map: key → timestamp of last accepted event ──────────────────
// Pruned opportunistically inside enqueue + on flush.
const dedupe = new Map<string, number>();

// ── LRU for link destinations (Map preserves insertion order) ───────────
const linkCache = new Map<string, string>();

/**
 * True when a flush failure is a transient DB-connectivity problem — pool
 * checkout timeout, connection reset/refused, or the DB restarting/failing over
 * — as opposed to a genuine/poison error (constraint violation, malformed data).
 *
 * Transient failures are retried indefinitely (age-bounded by MAX_EVENT_AGE_MS)
 * so a multi-minute DB outage no longer drops open/click events the moment the
 * small MAX_FLUSH_RETRIES budget is spent. Genuine errors keep the bounded
 * count-based cap so a poison batch can't loop forever.
 */
export function isTransientFlushError(err: unknown): boolean {
  return isPoolCheckoutError(err) || isTransientConnError(err);
}

function dedupeKey(e: { campaignId: string; subscriberId: string; type: TrackingEventType; link?: string }): string {
  // Clicks include the link so a subscriber clicking two different links in
  // the same email within the dedupe window still records both events
  // (otherwise per-link click analytics regress). Opens have no link, and
  // unsubscribes/complaints are intrinsically per-subscriber-per-campaign.
  if (e.type === "click") return `${e.campaignId}|${e.subscriberId}|click|${e.link ?? ""}`;
  return `${e.campaignId}|${e.subscriberId}|${e.type}`;
}

function pruneDedupe(now: number): void {
  // Cheap full sweep is fine — entries auto-expire after DEDUPE_WINDOW_MS,
  // and we cap growth so the map can't balloon unbounded.
  if (dedupe.size < 100_000) return;
  const cutoff = now - DEDUPE_WINDOW_MS;
  for (const [k, ts] of dedupe) {
    if (ts < cutoff) dedupe.delete(k);
  }
}

/**
 * Enforce MAX_QUEUE after the flusher requeues a failed batch. The normal
 * enqueue() path already drops-oldest at the cap, but requeued events are
 * pushed directly onto the queue and bypass that check; during a sustained
 * outage the requeue + live-traffic combination could otherwise grow the queue
 * unbounded. We drop the OLDEST events (newer ones are closer to the user's
 * actual current behavior), clear their dedupe entries, and count them as
 * queue_full so the metric reason stays accurate.
 */
function enforceQueueCap(): void {
  if (queue.length <= MAX_QUEUE) return;
  const overflow = queue.length - MAX_QUEUE;
  const evicted = queue.splice(0, overflow);
  for (const ev of evicted) dedupe.delete(dedupeKey(ev));
  trackingBufferDropped.inc({ reason: "queue_full" }, overflow);
  droppedSinceLastWarn += overflow;
  const now = Date.now();
  if (now - lastDropWarnAt > DROP_WARN_INTERVAL_MS) {
    logger.warn(
      `[TRACKING BUFFER] Queue over cap (${MAX_QUEUE}) after requeue; dropped ${droppedSinceLastWarn} oldest events in last ${Math.round((now - lastDropWarnAt) / 1000)}s`,
    );
    lastDropWarnAt = now;
    droppedSinceLastWarn = 0;
  }
}

/**
 * Enqueue a tracking event. Returns true if accepted, false if dropped
 * (queue full or duplicate inside the dedupe window).
 *
 * Always non-blocking and exception-safe so callers can ignore the result.
 */
export function enqueueTrackingEvent(
  event: Omit<BaseEvent, "enqueuedAt">,
  opts: { skipDedupe?: boolean } = {},
): boolean {
  try {
    const now = Date.now();

    // Dedupe collapses Gmail's "fetch the same pixel 4 times in 2 seconds"
    // pattern. Callers can opt out via { skipDedupe: true } — required for
    // explicit complaint-bot bypass so a complaint event is never silently
    // dropped because a normal "open" with the same key was just enqueued.
    if (!opts.skipDedupe) {
      const key = dedupeKey(event);
      const last = dedupe.get(key);
      if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
        trackingBufferDeduped.inc({ type: event.type });
        return false;
      }
      dedupe.set(key, now);
      pruneDedupe(now);
    }

    if (queue.length >= MAX_QUEUE) {
      // Drop oldest to make room — newer events are more useful (closer to
      // the user's actual behavior right now). Also clear its dedupe entry so
      // a subsequent retry isn't silently suppressed for the next 60s.
      const evicted = queue.shift();
      if (evicted) dedupe.delete(dedupeKey(evicted));
      droppedSinceLastWarn++;
      trackingBufferDropped.inc({ reason: "queue_full" });
      if (now - lastDropWarnAt > DROP_WARN_INTERVAL_MS) {
        logger.warn(
          `[TRACKING BUFFER] Queue full (${MAX_QUEUE}); dropped ${droppedSinceLastWarn} events in last ${Math.round((now - lastDropWarnAt) / 1000)}s`,
        );
        lastDropWarnAt = now;
        droppedSinceLastWarn = 0;
      }
    }

    queue.push({ ...event, enqueuedAt: now });
    trackingBufferEnqueued.inc({ type: event.type });
    trackingBufferQueueDepth.set(queue.length);
    return true;
  } catch (err: any) {
    // Never throw out of a tracking endpoint
    logger.error(`[TRACKING BUFFER] enqueue failed: ${err?.message || err}`);
    return false;
  }
}

// ── Link destination cache ───────────────────────────────────────────────

/**
 * Sentinel thrown by getLinkDestinationCached when the tracking pool was
 * saturated (checkout timeout) on every attempt. The click route detects
 * this and translates it into 503 + Retry-After:1 so the recipient's
 * browser auto-retries instead of receiving a generic 500 "Tracking error".
 */
export class TrackingPoolUnavailableError extends Error {
  readonly code = "TRACKING_POOL_UNAVAILABLE";
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "TrackingPoolUnavailableError";
  }
}

export function isTrackingPoolUnavailable(err: unknown): err is TrackingPoolUnavailableError {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "TRACKING_POOL_UNAVAILABLE"
  );
}

/**
 * LRU lookup for campaign_links.destination_url. On a miss, fetches from the
 * tracking pool (so the main pool is never touched by tracking traffic).
 *
 * Resilience: a single transient tracking-pool checkout timeout is retried
 * once after a small backoff before surfacing as TrackingPoolUnavailableError.
 * Most tracking-pool saturation events are short bursts (a flush cycle
 * holding all 6 slots for a fraction of a second), so the retry usually
 * succeeds without the recipient ever noticing. When BOTH attempts fail,
 * the route returns 503 + Retry-After:1 instead of a generic 500.
 */
const linkInflight = new Map<string, Promise<string | null>>();

export async function getLinkDestinationCached(linkId: string): Promise<string | null> {
  if (linkCache.has(linkId)) {
    const url = linkCache.get(linkId)!;
    linkCache.delete(linkId);
    linkCache.set(linkId, url);
    trackingLinkCacheHits.inc({ result: "hit" });
    return url;
  }
  trackingLinkCacheHits.inc({ result: "miss" });

  const existing = linkInflight.get(linkId);
  if (existing) return existing;

  const promise = _fetchLinkFromDB(linkId).finally(() => linkInflight.delete(linkId));
  linkInflight.set(linkId, promise);
  return promise;
}

async function _fetchLinkFromDB(linkId: string): Promise<string | null> {
  const sql = `SELECT destination_url FROM campaign_links WHERE id = $1`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await safeTrackingQuery(sql, [linkId]);
      if (result.rows.length === 0) return null;
      const url = result.rows[0].destination_url as string;
      linkCache.set(linkId, url);
      if (linkCache.size > LINK_CACHE_MAX) {
        const oldest = linkCache.keys().next().value;
        if (oldest !== undefined) linkCache.delete(oldest);
      }
      return url;
    } catch (err) {
      lastErr = err;
      if (!isPoolCheckoutError(err)) throw err;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 100));
        logger.warn(
          `[TRACKING BUFFER] getLinkDestinationCached(${linkId}) tracking-pool checkout timeout — retrying once`,
        );
        continue;
      }
    }
  }
  throw new TrackingPoolUnavailableError(
    `Tracking pool unavailable resolving link ${linkId} after retry`,
    lastErr,
  );
}

export function primeLinkCache(entries: Iterable<[string, string]>): void {
  for (const [id, url] of entries) {
    if (!linkCache.has(id)) linkCache.set(id, url);
    if (linkCache.size > LINK_CACHE_MAX) {
      const oldest = linkCache.keys().next().value;
      if (oldest !== undefined) linkCache.delete(oldest);
    }
  }
}

// ── Flusher ──────────────────────────────────────────────────────────────

let flushTimer: NodeJS.Timeout | null = null;
let poolSampleTimer: NodeJS.Timeout | null = null;
let flushing = false;
let consecutiveFlushFailures = 0;
let currentFlushInterval = FLUSH_INTERVAL_MS;
// Side-effect promises (recordFirstOpen tag enqueues, suppression UPDATEs)
// fired by the current flusher cycle. Tracked so graceful shutdown can
// await them before closing the tracking pool — otherwise the pool can
// close mid-write and we lose first-open marks / suppressions.
//
// Each entry is removed from the set as soon as it settles, so the set
// only ever holds *currently-in-flight* side effects (no unbounded
// accumulation over uptime).
const pendingSideEffects: Set<Promise<unknown>> = new Set();

/**
 * Drain the buffer and persist events in batched multi-row INSERTs.
 * Groups events by type so we issue one INSERT per type per cycle.
 *
 * Side effects (recordFirstOpen tag, recordFirstClick tag, suppressed_until,
 * tag operations) are batched too — see _processSideEffects.
 */
async function flush(): Promise<void> {
  if (flushing) return;
  if (queue.length === 0) {
    trackingBufferQueueDepth.set(0);
    return;
  }

  const flushStats = getFlushPoolStats();
  const poolUtilization = flushStats.max > 0 ? (flushStats.total - flushStats.idle) / flushStats.max : 0;
  if (poolUtilization > POOL_PRESSURE_THRESHOLD && flushStats.waiting > 2) {
    adjustFlushInterval(true);
    return;
  }

  flushing = true;
  const batch = queue.length > MAX_BATCH_PER_TYPE * 4
    ? queue.splice(0, MAX_BATCH_PER_TYPE * 4)
    : (() => { const b = queue; queue = []; return b; })();
  trackingBufferQueueDepth.set(queue.length);

  let hadFailure = false;
  try {
    const buckets: Record<TrackingEventType, Map<string, BaseEvent>> = {
      open: new Map(),
      click: new Map(),
      unsubscribe: new Map(),
      complaint: new Map(),
    };
    let complaintSequence = 0;
    for (const ev of batch) {
      const k = `${ev.campaignId}|${ev.subscriberId}|${ev.link ?? ""}`;
      if (ev.type === "complaint") {
        // Complaint requests intentionally bypass enqueue dedupe. Preserve
        // every detection so the suppression transaction can use the true
        // latest timestamp even when the same pair fires repeatedly in one
        // flush batch.
        buckets.complaint.set(`${k}|${complaintSequence++}`, ev);
      } else if (!buckets[ev.type].has(k)) {
        buckets[ev.type].set(k, ev);
      }
    }

    for (const type of ["open", "click", "unsubscribe", "complaint"] as TrackingEventType[]) {
      const events = [...buckets[type].values()];
      if (events.length === 0) continue;
      try {
        await flushType(type, events);
      } catch (err: any) {
        hadFailure = true;
        logger.error(`[TRACKING BUFFER] flushType(${type}) outer error: ${err?.message || err}`);
      }
    }
  } catch (err: any) {
    hadFailure = true;
    logger.error(`[TRACKING BUFFER] flush failed: ${err?.message || err}`);
  } finally {
    flushing = false;
    trackingPoolInUse.set(getTrackingPoolStats().total - getTrackingPoolStats().idle + flushPool.totalCount - flushPool.idleCount);
    adjustFlushInterval(hadFailure);
  }
}

function adjustFlushInterval(hadFailure: boolean): void {
  if (hadFailure) {
    consecutiveFlushFailures++;
    const newInterval = Math.min(
      FLUSH_INTERVAL_MS * Math.pow(1.5, consecutiveFlushFailures),
      BACKOFF_MAX_INTERVAL_MS,
    );
    if (newInterval !== currentFlushInterval) {
      currentFlushInterval = newInterval;
      rescheduleFlushTimer();
      logger.warn(`[TRACKING BUFFER] flush backoff: interval=${Math.round(currentFlushInterval)}ms (${consecutiveFlushFailures} consecutive failures)`);
    }
  } else if (consecutiveFlushFailures > 0) {
    consecutiveFlushFailures = 0;
    if (currentFlushInterval !== FLUSH_INTERVAL_MS) {
      currentFlushInterval = FLUSH_INTERVAL_MS;
      rescheduleFlushTimer();
      logger.info(`[TRACKING BUFFER] flush interval restored to ${FLUSH_INTERVAL_MS}ms`);
    }
  }
}

function rescheduleFlushTimer(): void {
  if (!flushTimer) return;
  clearInterval(flushTimer);
  flushTimer = setInterval(() => {
    flush().catch((err) => logger.error(`[TRACKING BUFFER] tick failed: ${err?.message || err}`));
  }, currentFlushInterval);
  flushTimer.unref();
}

async function flushType(type: TrackingEventType, events: BaseEvent[]): Promise<void> {
  if (events.length === 0) return;
  // Cap a single flush so a giant burst doesn't construct a 100k-row INSERT.
  // Excess goes back to the queue for the next tick.
  let toWrite = events;
  if (toWrite.length > MAX_BATCH_PER_TYPE) {
    const overflow = toWrite.slice(MAX_BATCH_PER_TYPE);
    toWrite = toWrite.slice(0, MAX_BATCH_PER_TYPE);
    // Push overflow back to head of queue
    queue.unshift(...overflow);
    trackingBufferQueueDepth.set(queue.length);
  }

  try {
    // ── Atomic raw-insert + first-mark (open/click only) ────────────────
    // For open/click we run the campaign_stats INSERT and the
    // campaign_sends.first_open_at / first_click_at UPDATE in the SAME
    // transaction. Without this, a process crash, pool error, or thrown
    // exception between the two writes would land raw events in
    // campaign_stats while the headline counters (which read first_open_at
    // / first_click_at on campaign_sends) silently stayed at 0 forever.
    //
    // Complaint-IP suppressed_until is updated in the same transaction as the
    // raw complaint rows below. A DB failure therefore rolls back and requeues
    // the event instead of permanently losing the campaign block.
    // Insert raw events AND bump the cached campaigns.* counters in the
    // SAME transaction. The cached counters power the /campaigns list page
    // — keeping them in lock-step with raw events here means the list view
    // never disagrees with the analytics aggregate after a flush. For
    // open/click we also mark first_open_at/first_click_at on
    // campaign_sends inside the same txn (existing behavior).
    let firsts: Set<string> | null = null;
    if (type === "open" || type === "click") {
      firsts = await insertBatchAndMarkFirsts(type, toWrite);
    } else {
      await insertBatchAndBumpCounters(type, toWrite);
    }
    trackingBufferFlushed.inc({ type }, toWrite.length);

    // Post-commit tag side effects are intentionally NOT in the txn — a tag
    // enqueue failure must not roll back the raw event row. The complaint-IP
    // suppression itself is already committed atomically above. Tracked in
    // pendingSideEffects so graceful shutdown can await them before closing.
    const sideEffectPromise: Promise<unknown> = processSideEffects(type, toWrite, firsts)
      .catch((err) => {
        logger.error(`[TRACKING BUFFER] side-effects (${type}) failed: ${err?.message || err}`);
      })
      .finally(() => {
        // Self-prune so the set only ever holds in-flight work.
        pendingSideEffects.delete(sideEffectPromise);
      });
    pendingSideEffects.add(sideEffectPromise);
  } catch (err: any) {
    for (const ev of toWrite) dedupe.delete(dedupeKey(ev));

    // Distinguish a transient DB-connectivity blip (DB down/restarting, pool
    // checkout timeout, connection reset) from a genuine/poison error.
    //   • Transient  → retry indefinitely, age-bounded by MAX_EVENT_AGE_MS, so a
    //     multi-minute outage no longer drops events once the small retry budget
    //     is spent. Memory stays bounded by enforceQueueCap() (drop-oldest).
    //   • Non-transient → keep the bounded count-based cap so a batch that can
    //     never succeed (bad data) can't loop forever.
    const transient = isTransientFlushError(err);
    const now = Date.now();
    const retryable: BaseEvent[] = [];
    let permanentlyDropped = 0;
    let staleDropped = 0;
    for (const ev of toWrite) {
      if (transient) {
        if (now - ev.enqueuedAt <= MAX_EVENT_AGE_MS) {
          retryable.push(ev); // keep _retryCount untouched — budget is reserved for poison errors
        } else {
          staleDropped++;
        }
      } else {
        const retries = (ev._retryCount ?? 0) + 1;
        if (retries >= MAX_FLUSH_RETRIES) {
          permanentlyDropped++;
        } else {
          retryable.push({ ...ev, _retryCount: retries });
        }
      }
    }

    if (retryable.length > 0) {
      queue.push(...retryable);
      enforceQueueCap();
      trackingBufferQueueDepth.set(queue.length);
      logger.warn(`[TRACKING BUFFER] ${type} batch (${toWrite.length} rows) failed (${transient ? "transient" : "non-transient"}), requeued ${retryable.length} for retry: ${err?.message || err}`);
    }
    if (permanentlyDropped > 0) {
      trackingBufferDropped.inc({ reason: "flush_error" }, permanentlyDropped);
      logger.error(`[TRACKING BUFFER] ${type} batch: ${permanentlyDropped} events permanently dropped after ${MAX_FLUSH_RETRIES} retries`);
    }
    if (staleDropped > 0) {
      trackingBufferDropped.inc({ reason: "flush_stale" }, staleDropped);
      logger.error(`[TRACKING BUFFER] ${type} batch: ${staleDropped} events dropped after exceeding max age ${Math.round(MAX_EVENT_AGE_MS / 1000)}s during sustained flush failure`);
    }

    throw err;
  }
}

/**
 * Atomic combined insert + first-mark for open/click.
 *
 * Single trackingPool client, single BEGIN/COMMIT, two writes:
 *   1. INSERT INTO campaign_stats   (raw event rows — can be 1–5000 rows)
 *   2. UPDATE campaign_sends        (first_open_at or first_click_at)
 *
 * Returns the set of "campaignId|subscriberId" keys whose row was the
 * first of its kind for this (campaign, subscriber). Tag enqueues fire
 * post-commit based on this set.
 *
 * NOTE (Task #57 fix): the cached campaigns.* engagement-counter bump used
 * to live INSIDE this transaction. That meant the per-campaigns row lock
 * was held for the full duration of the INSERT (up to ~thousands of rows),
 * deadlocking against the campaign-sender's `UPDATE campaigns SET sent_count
 * = sent_count + 1` on the main pool. Under sustained click traffic this
 * cascaded into tracking-pool exhaustion (max=6 → 500 "Tracking error" on
 * /api/track/click) and main-pool starvation (load-shed → 503
 * "service_busy" on /campaigns). The bump now runs as a SHORT post-commit
 * UPDATE in its own tiny transaction with `lock_timeout = 0` (disabled; see
 * bumpCampaignCountersPostCommit). Drift between live and source-of-truth
 * is still self-healed by the 15-min counter-drift reconciler (fill-only
 * via GREATEST), so the worst-case observable effect is a brief stale read
 * on /campaigns, never lost data.
 *
 * NOTE (Task #64 fix): INSERT (campaign_stats) and UPDATE (campaign_sends
 * first_open_at/first_click_at) are now separate transactions. If the
 * mark-firsts UPDATE hits a lock timeout, raw events are still persisted.
 * The 15-min counter-drift reconciler backfills first_open_at/first_click_at
 * from campaign_stats, so the gap self-heals.
 */
async function insertBatchAndMarkFirsts(
  type: "open" | "click",
  events: BaseEvent[],
): Promise<Set<string>> {
  if (events.length === 0) return new Set();
  const client = await flushPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '0'");
    await insertBatchOnClient(client, type, events);
    if (type === "click") await reconcileRiskProfilesBestEffortOnClient(client, events);
    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* swallow */ }
    client.release();
    throw err;
  }
  let firsts = new Set<string>();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '0'");
    firsts = await markFirstsOnClient(client, type, events);
    await client.query("COMMIT");
  } catch (err: any) {
    try { await client.query("ROLLBACK"); } catch { /* swallow */ }
    const code = err?.code;
    const isLockTimeout = code === "55P03";
    if (isLockTimeout) {
      logger.warn(`[TRACKING BUFFER] markFirsts(${type}) lock timeout (raw events saved, reconciler will backfill): ${err?.message || err}`);
    } else {
      logger.error(`[TRACKING BUFFER] markFirsts(${type}) unexpected error (raw events saved): code=${code} ${err?.message || err}`);
    }
  }
  accumulateCounterDeltas(type, events, firsts);
  client.release();
  return firsts;
}

/**
 * Atomic insert + cached counter bump for unsubscribe / complaint events.
 *
 * For these types we don't have a per-(campaign,subscriber) "first" column
 * on campaign_sends. To keep `unsubscribes_count` / `complaints_count`
 * truly equal to COUNT(DISTINCT subscriber_id), we query — inside the same
 * txn, BEFORE the INSERT — which (campaign,subscriber) pairs from this
 * batch already have a row of this type in campaign_stats. Those pairs
 * are *not* counted as new uniques. This makes the live bump exactly
 * idempotent against the source-of-truth, so the fill-only reconciler
 * (which can only RAISE counters via GREATEST) never has to repair
 * overcounts — overcounts simply cannot occur.
 */
async function insertBatchAndBumpCounters(
  type: "unsubscribe" | "complaint",
  events: BaseEvent[],
): Promise<void> {
  if (events.length === 0) return;
  const client = await flushPool.connect();
    let newPairsByCampaign = new Map<string, number>();
    let orangeWanadooPairsByCampaign = new Map<string, number>();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '0'");

    // Collapse to distinct (campaign,subscriber) pairs in this batch.
    const batchPairs: Array<{ cid: string; sid: string; key: string }> = [];
    const seenInBatch = new Set<string>();
    for (const ev of events) {
      const key = `${ev.campaignId}|${ev.subscriberId}`;
      if (seenInBatch.has(key)) continue;
      seenInBatch.add(key);
      batchPairs.push({ cid: ev.campaignId, sid: ev.subscriberId, key });
    }

    // Serialize uniqueness checks for the same event type + campaign/subscriber
    // pair across PM2 instances. Under READ COMMITTED, a transaction waiting
    // here sees the first transaction's committed row in the SELECT below.
    // Sort the 64-bit hashes so batches with overlapping pairs cannot deadlock.
    if (batchPairs.length > 0) {
      const lockKeys = batchPairs.map(
        (pair) => `${type}\u001f${pair.cid}\u001f${pair.sid}`,
      );
      await client.query(
        `SELECT pg_advisory_xact_lock(lock_hash)
           FROM (
             SELECT DISTINCT hashtextextended(lock_key, 0) AS lock_hash
             FROM unnest($1::text[]) AS keys(lock_key)
           ) locks
          ORDER BY lock_hash`,
        [lockKeys],
      );
    }

    // Find pairs that ALREADY have a row of this type in campaign_stats.
    // Those must NOT bump the unique counter (they are duplicates from a
    // previous flush whose dedupe window has long since expired).
    // Uses the (campaign_id, subscriber_id, type) covering index added by
    // the bootstrap migration in server/routes/tracking.ts.
    const alreadyCounted = new Set<string>();
    if (batchPairs.length > 0) {
      const placeholders: string[] = [];
      const params: string[] = [];
      let p = 1;
      for (const pair of batchPairs) {
        placeholders.push(`($${p++}::varchar, $${p++}::varchar)`);
        params.push(pair.cid, pair.sid);
      }
      params.push(type);
      const existingSql = `
        SELECT campaign_id, subscriber_id
          FROM campaign_stats
         WHERE (campaign_id, subscriber_id) IN (${placeholders.join(", ")})
           AND type = $${p}
      `;
      const result = await client.query<{ campaign_id: string; subscriber_id: string }>(
        existingSql,
        params,
      );
      for (const row of result.rows) {
        alreadyCounted.add(`${row.campaign_id}|${row.subscriber_id}`);
      }
    }

    await insertBatchOnClient(client, type, events);
    if (type === "complaint") {
      await applyComplaintIpSuppressionsOnClient(client, events);
      await reconcileRiskProfilesBestEffortOnClient(client, events);
    }

    // Build the per-campaign unique delta from ONLY first-time pairs. The
    // actual UPDATE campaigns runs OUTSIDE this txn (post-commit) so the
    // campaigns row lock isn't held across the INSERT above. See the
    // long comment on insertBatchAndMarkFirsts for the full root-cause story.
    for (const pair of batchPairs) {
      if (alreadyCounted.has(pair.key)) continue;
      newPairsByCampaign.set(pair.cid, (newPairsByCampaign.get(pair.cid) ?? 0) + 1);
    }
    if (type === "complaint") {
      const complaintIpKeys = new Set(
        events
          .filter((event) => COMPLAINT_IPS.has(event.ctx?.ipAddress || ""))
          .map((event) => `${event.campaignId}|${event.subscriberId}`),
      );
      const candidateIds = batchPairs
        .filter((pair) => !alreadyCounted.has(pair.key) && complaintIpKeys.has(pair.key))
        .map((pair) => pair.sid);
      if (candidateIds.length > 0) {
        const target = await client.query<{ id: string }>(
          `SELECT id FROM subscribers
           WHERE id = ANY($1::varchar[])
             AND lower(split_part(email, '@', 2)) IN ('orange.fr', 'wanadoo.fr')`,
          [candidateIds],
        );
        const targetIds = new Set(target.rows.map((row) => row.id));
        for (const pair of batchPairs) {
          if (!alreadyCounted.has(pair.key) && complaintIpKeys.has(pair.key) && targetIds.has(pair.sid)) {
            orangeWanadooPairsByCampaign.set(pair.cid, (orangeWanadooPairsByCampaign.get(pair.cid) ?? 0) + 1);
          }
        }
      }
    }

    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* swallow */ }
    client.release();
    throw err;
  }

  if (newPairsByCampaign.size > 0) {
    accumulateUnsubComplaintDeltas(type, newPairsByCampaign, orangeWanadooPairsByCampaign);
  }
  client.release();
}

/** Recompute only subscribers touched by this flush; never runs during audience enumeration. */
async function reconcileRiskProfilesOnClient(
  client: import("pg").PoolClient,
  events: BaseEvent[],
): Promise<void> {
  const ids = [...new Set(events.map((event) => event.subscriberId))];
  if (ids.length === 0) return;
  await client.query(
    `WITH target AS (
       SELECT id FROM subscribers
       WHERE id = ANY($1::varchar[])
         AND lower(split_part(email, '@', 2)) IN ('orange.fr', 'wanadoo.fr')
     ), agg AS (
       SELECT t.id AS subscriber_id,
         MIN(cs.timestamp) FILTER (WHERE cs.ip_address = $2 AND cs.type IN ('open','complaint')) AS first_detection_at,
         MAX(cs.timestamp) FILTER (WHERE cs.ip_address = $2 AND cs.type IN ('open','complaint')) AS last_detection_at,
         COUNT(*) FILTER (WHERE cs.ip_address = $2 AND cs.type IN ('open','complaint') AND cs.timestamp >= NOW()-INTERVAL '7 days')::int AS d7,
         COUNT(*) FILTER (WHERE cs.ip_address = $2 AND cs.type IN ('open','complaint') AND cs.timestamp >= NOW()-INTERVAL '15 days')::int AS d15,
         COUNT(*) FILTER (WHERE cs.ip_address = $2 AND cs.type IN ('open','complaint') AND cs.timestamp >= NOW()-INTERVAL '30 days')::int AS d30,
         COUNT(DISTINCT cs.campaign_id) FILTER (WHERE cs.type='click' AND cs.timestamp >= NOW()-INTERVAL '30 days')::int AS c30,
         COUNT(DISTINCT cs.campaign_id) FILTER (WHERE cs.type='click' AND cs.timestamp >= NOW()-INTERVAL '90 days')::int AS c90
       FROM target t LEFT JOIN campaign_stats cs ON cs.subscriber_id=t.id
         AND cs.timestamp >= NOW()-INTERVAL '90 days'
       GROUP BY t.id
     )
     INSERT INTO subscriber_risk_profiles (
       subscriber_id, first_detection_at, last_detection_at, detections_7d,
       detections_15d, detections_30d, distinct_clicked_campaigns_30d,
       distinct_clicked_campaigns_90d, updated_at
     )
     SELECT subscriber_id, first_detection_at, last_detection_at, d7, d15, d30, c30, c90, NOW() FROM agg
     ON CONFLICT (subscriber_id) DO UPDATE SET
       first_detection_at=EXCLUDED.first_detection_at,
       last_detection_at=EXCLUDED.last_detection_at,
       detections_7d=EXCLUDED.detections_7d,
       detections_15d=EXCLUDED.detections_15d,
       detections_30d=EXCLUDED.detections_30d,
       distinct_clicked_campaigns_30d=EXCLUDED.distinct_clicked_campaigns_30d,
       distinct_clicked_campaigns_90d=EXCLUDED.distinct_clicked_campaigns_90d,
       updated_at=NOW()`,
    [ids, [...COMPLAINT_IPS][0]],
  );
}

// Profile data is derived convenience state. Never let a missing table during
// asynchronous bootstrap, or a profile-query timeout, roll back the raw click
// / complaint event (nor the complaint suppression in the enclosing txn).
async function reconcileRiskProfilesBestEffortOnClient(
  client: import("pg").PoolClient,
  events: BaseEvent[],
): Promise<void> {
  await client.query("SAVEPOINT risk_profile_update");
  try {
    await reconcileRiskProfilesOnClient(client, events);
    await client.query("RELEASE SAVEPOINT risk_profile_update");
  } catch (err: any) {
    await client.query("ROLLBACK TO SAVEPOINT risk_profile_update");
    await client.query("RELEASE SAVEPOINT risk_profile_update");
    logger.warn(`[TRACKING BUFFER] risk profile update skipped; raw tracking event retained: ${err?.message || err}`);
  }
}

/**
 * Advance complaint-IP suppression deadlines inside the same transaction that
 * persists the complaint events. Event timestamps are passed as UTC timestamp
 * values without a zone because both campaign_stats.timestamp and
 * subscribers.suppressed_until are PostgreSQL `timestamp` columns.
 */
async function applyComplaintIpSuppressionsOnClient(
  client: import("pg").PoolClient,
  events: BaseEvent[],
): Promise<void> {
  const latestDetectionBySubscriber = new Map<string, number>();
  for (const ev of events) {
    const ip = ev.ctx?.ipAddress;
    if (!ip || !COMPLAINT_IPS.has(ip)) continue;
    const previous = latestDetectionBySubscriber.get(ev.subscriberId) ?? 0;
    if (ev.enqueuedAt > previous) {
      latestDetectionBySubscriber.set(ev.subscriberId, ev.enqueuedAt);
    }
  }
  if (latestDetectionBySubscriber.size === 0) return;

  const subscriberIds = [...latestDetectionBySubscriber.keys()];
  const detectedAtUtc = subscriberIds.map((id) =>
    formatUtcTimestamp(latestDetectionBySubscriber.get(id)!)
  );

  await client.query(
    `WITH detections AS (
       SELECT *
       FROM unnest($1::varchar[], $2::timestamp[])
         AS d(subscriber_id, detected_at)
     )
     UPDATE subscribers s
        SET suppressed_until = d.detected_at + make_interval(days => $3)
       FROM detections d
      WHERE s.id = d.subscriber_id
        AND (
          s.suppressed_until IS NULL
          OR s.suppressed_until < d.detected_at + make_interval(days => $3)
        )`,
    [subscriberIds, detectedAtUtc, COMPLAINT_IP_SUPPRESSION_DAYS],
  );
  logger.info(
    `[TRACKING BUFFER] complaint-IP suppression applied to ${subscriberIds.length} subscriber(s) for ${COMPLAINT_IP_SUPPRESSION_DAYS} days`,
  );
}

/**
 * Single UPDATE … FROM (VALUES …) bumping unsubscribes_count / complaints_count
 * by the supplied per-campaign delta map. Caller must have already filtered
 * out pairs that were already counted in a previous flush.
 */
async function bumpUnsubComplaintCountersPostCommit(
  client: import("pg").PoolClient,
  type: "unsubscribe" | "complaint",
  deltaByCampaign: Map<string, number>,
): Promise<void> {
  if (deltaByCampaign.size === 0) return;
  const col = type === "unsubscribe" ? "unsubscribes_count" : "complaints_count";
  const placeholders: string[] = [];
  const values: Array<string | number> = [];
  let p = 1;
  for (const [cid, delta] of deltaByCampaign) {
    if (delta <= 0) continue;
    placeholders.push(`($${p++}::varchar, $${p++}::int)`);
    values.push(cid, delta);
  }
  if (placeholders.length === 0) return;
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '0'");
    await client.query(
      `UPDATE campaigns c
          SET ${col} = c.${col} + v.delta
         FROM (VALUES ${placeholders.join(", ")})
           AS v(campaign_id, delta)
        WHERE c.id = v.campaign_id`,
      values,
    );
    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* swallow */ }
    throw err;
  }
}

/**
 * Bump the cached campaigns.* engagement counters for a batch of events as
 * a SHORT post-commit UPDATE on the supplied client. Caller is responsible
 * for releasing the client.
 *
 * Runs in its own tiny transaction with `lock_timeout = 0` (disabled), so the
 * campaigns row lock is only held for the duration of one UPDATE statement
 * (~milliseconds). The pool's statement_timeout (30s) is the safety net. See the long comment on
 * insertBatchAndMarkFirsts for the full Task #57 root-cause story.
 *
 * For open/click: total_*_count += events grouped by campaign;
 *                 unique_*_count += first-marked rows grouped by campaign.
 * For unsubscribe/complaint: counter += distinct (campaign,subscriber) in batch.
 */
async function bumpCampaignCountersPostCommit(
  client: import("pg").PoolClient,
  type: TrackingEventType,
  events: BaseEvent[],
  firsts: Set<string> | null,
): Promise<void> {
  if (events.length === 0) return;

  const totalByCampaign = new Map<string, number>();
  const uniqueByCampaign = new Map<string, number>();

  if (type === "open" || type === "click") {
    for (const e of events) {
      totalByCampaign.set(e.campaignId, (totalByCampaign.get(e.campaignId) ?? 0) + 1);
    }
    if (firsts) {
      for (const key of firsts) {
        const sep = key.indexOf("|");
        if (sep <= 0) continue;
        const cid = key.slice(0, sep);
        uniqueByCampaign.set(cid, (uniqueByCampaign.get(cid) ?? 0) + 1);
      }
    }
  } else {
    // unsubscribe / complaint — collapse to distinct (campaign,subscriber)
    const seenPair = new Set<string>();
    for (const e of events) {
      const k = `${e.campaignId}|${e.subscriberId}`;
      if (seenPair.has(k)) continue;
      seenPair.add(k);
      uniqueByCampaign.set(e.campaignId, (uniqueByCampaign.get(e.campaignId) ?? 0) + 1);
    }
  }

  const campaignIds = new Set<string>([...totalByCampaign.keys(), ...uniqueByCampaign.keys()]);
  if (campaignIds.size === 0) return;

  let totalCol: string | null = null;
  let uniqueCol: string | null = null;
  if (type === "open") { totalCol = "total_opens_count"; uniqueCol = "unique_opens_count"; }
  else if (type === "click") { totalCol = "total_clicks_count"; uniqueCol = "unique_clicks_count"; }
  else if (type === "unsubscribe") { uniqueCol = "unsubscribes_count"; }
  else if (type === "complaint") { uniqueCol = "complaints_count"; }
  if (!totalCol && !uniqueCol) return;

  // Single UPDATE … FROM (VALUES …) so we issue one round-trip per type.
  const placeholders: string[] = [];
  const values: Array<string | number> = [];
  let p = 1;
  for (const cid of campaignIds) {
    const total = totalByCampaign.get(cid) ?? 0;
    const unique = uniqueByCampaign.get(cid) ?? 0;
    placeholders.push(`($${p++}::varchar, $${p++}::int, $${p++}::int)`);
    values.push(cid, total, unique);
  }

  const setParts: string[] = [];
  if (totalCol) setParts.push(`${totalCol} = c.${totalCol} + v.total_delta`);
  if (uniqueCol) setParts.push(`${uniqueCol} = c.${uniqueCol} + v.unique_delta`);

  const sql = `
    UPDATE campaigns c
       SET ${setParts.join(", ")}
      FROM (VALUES ${placeholders.join(", ")})
        AS v(campaign_id, total_delta, unique_delta)
     WHERE c.id = v.campaign_id
  `;
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '0'");
    await client.query(sql, values);
    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* swallow */ }
    throw err;
  }
}

/**
 * Batched multi-row INSERT into campaign_stats. Builds the parameter list
 * dynamically because pg-node doesn't let us bind an array of ROWs.
 *
 * Schema (campaign_stats):
 *   id (default uuid), campaign_id, subscriber_id, type, link, timestamp,
 *   ip_address, user_agent, country, city, device_type, browser, os
 */
/** Build the INSERT INTO campaign_stats statement + bound parameter list. */
function buildInsertBatchSql(
  type: TrackingEventType,
  events: BaseEvent[],
): { sql: string; values: Array<string | Date | null> } {
  const columns = [
    "campaign_id", "subscriber_id", "type", "link", "timestamp",
    "ip_address", "user_agent", "country", "city", "device_type", "browser", "os",
  ];
  const values: Array<string | Date | null> = [];
  const placeholders: string[] = [];
  let p = 1;
  for (const e of events) {
    const ts = formatUtcTimestamp(e.enqueuedAt);
    placeholders.push(
      `($${p++}, $${p++}, $${p++}, $${p++}, $${p++}::timestamp, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`,
    );
    values.push(
      e.campaignId,
      e.subscriberId,
      type,
      e.link ?? null,
      ts,
      e.ctx?.ipAddress ?? null,
      e.ctx?.userAgent ?? null,
      e.ctx?.country ?? null,
      e.ctx?.city ?? null,
      e.ctx?.deviceType ?? null,
      e.ctx?.browser ?? null,
      e.ctx?.os ?? null,
    );
  }
  const sql = `INSERT INTO campaign_stats (${columns.join(", ")}) VALUES ${placeholders.join(", ")}`;
  return { sql, values };
}

async function insertBatch(type: TrackingEventType, events: BaseEvent[]): Promise<void> {
  if (events.length === 0) return;
  const { sql, values } = buildInsertBatchSql(type, events);
  await flushPool.query(sql, values);
}

/** Same as insertBatch but bound to a specific client (for transactions). */
async function insertBatchOnClient(
  client: import("pg").PoolClient,
  type: TrackingEventType,
  events: BaseEvent[],
): Promise<void> {
  if (events.length === 0) return;
  const { sql, values } = buildInsertBatchSql(type, events);
  await client.query(sql, values);
}

/**
 * Per-type side effects:
 *   open       → bulk recordFirstOpen via UPDATE…FROM…RETURNING; for each
 *                returned (campaign,subscriber) fire openTag if present.
 *   click      → same as open with recordFirstClick + clickTag.
 *   unsubscribe → bulk setSuppressedUntil + per-event unsubscribeTag.
 *   complaint   → per-event unsubscribeTag with no STOP prefix. Complaints
 *                 attributed to COMPLAINT_IPS also set a temporary
 *                 suppressed_until window; FBL/webhook complaints without
 *                 that IP retain tag-only behavior. The campaign-level
 *                 complaints_count and campaign_stats row are unchanged.
 *
 * Tag operations are enqueued via storage.enqueueTagOperation. That call
 * itself writes to the DB, but the volume is at most one per first-open or
 * per unsubscribe — orders of magnitude less than raw open events, so it's
 * safe on the main pool. We still fire-and-forget to keep the flusher
 * responsive.
 */
async function processSideEffects(
  type: TrackingEventType,
  events: BaseEvent[],
  precomputedFirsts: Set<string> | null,
): Promise<void> {
  if (events.length === 0) return;

  if (type === "open") {
    const firsts = precomputedFirsts ?? new Set<string>();
    if (firsts.size > 0) {
      const { storage } = await import("./storage");
      const { checkAndEnrollForTrigger } = await import("./services/automation-engine");
      for (const ev of events) {
        const k = `${ev.campaignId}|${ev.subscriberId}`;
        if (firsts.has(k)) {
          if (ev.openTag) {
            storage
              .enqueueTagOperation(ev.subscriberId, ev.openTag, "open", ev.campaignId)
              .catch((err) => logger.error(`[TRACKING BUFFER] enqueue open tag failed: ${err?.message || err}`));
          }
          checkAndEnrollForTrigger("subscriber_opened", ev.subscriberId, { campaignId: ev.campaignId })
            .catch(() => {});
        }
      }
    }
    try {
      const { processAcquisitionPoolOpens } = await import("./services/acquisition-pool-selector");
      await processAcquisitionPoolOpens(
        events.map((ev) => ({
          campaignId: ev.campaignId,
          subscriberId: ev.subscriberId,
          ipAddress: ev.ctx?.ipAddress ?? null,
        })),
        flushPool,
      );
    } catch (err: any) {
      logger.error(`[TRACKING BUFFER] acquisition pool open hook failed (non-fatal): ${err?.message || err}`);
    }
    return;
  }

  if (type === "click") {
    const firsts = precomputedFirsts ?? new Set<string>();
    if (firsts.size > 0) {
      const { storage } = await import("./storage");
      const { checkAndEnrollForTrigger } = await import("./services/automation-engine");
      for (const ev of events) {
        const k = `${ev.campaignId}|${ev.subscriberId}`;
        if (firsts.has(k)) {
          if (ev.clickTag) {
            storage
              .enqueueTagOperation(ev.subscriberId, ev.clickTag, "click", ev.campaignId)
              .catch((err) => logger.error(`[TRACKING BUFFER] enqueue click tag failed: ${err?.message || err}`));
          }
          checkAndEnrollForTrigger("subscriber_clicked", ev.subscriberId, { campaignId: ev.campaignId })
            .catch(() => {});
        }
      }
    }
    try {
      const { processAcquisitionPoolClicks } = await import("./services/acquisition-pool-selector");
      await processAcquisitionPoolClicks(
        events.map((ev) => ({
          campaignId: ev.campaignId,
          subscriberId: ev.subscriberId,
          ipAddress: ev.ctx?.ipAddress ?? null,
          clickTag: ev.clickTag ?? null,
        })),
        flushPool,
      );
    } catch (err: any) {
      logger.error(`[TRACKING BUFFER] acquisition pool click hook failed (non-fatal): ${err?.message || err}`);
    }
    return;
  }

  if (type === "unsubscribe" || type === "complaint") {
    if (type === "unsubscribe") {
      const subscriberIds = [...new Set(events.map((e) => e.subscriberId))];
      if (subscriberIds.length > 0) {
        try {
          await flushPool.query(
            `UPDATE subscribers SET suppressed_until = NOW() + make_interval(days => $2)
             WHERE id = ANY($1::varchar[])
               AND (suppressed_until IS NULL OR suppressed_until < NOW() + make_interval(days => $2))`,
            [subscriberIds, UNSUBSCRIBE_COOLING_OFF_DAYS],
          );
        } catch (err: any) {
          logger.error(`[TRACKING BUFFER] bulk setSuppressedUntil failed: ${err?.message || err}`);
        }
      }

      // Blocked-IP auto-exclusion: unsubscribes originating from a
      // blocklisted source IP (automated scanners mass-firing the
      // unsubscribe link) permanently exclude the subscriber from every
      // segment/audience via the BCK tag, plus a marker tag recording the
      // source IP. Mirrors the retroactive SQL applied in prod for
      // 185.187.30.19. See server/config/suppression.ts. Webhook/FBL
      // unsubscribes carry no source IP and are unaffected.
      const blockedByIp = new Map<string, Set<string>>();
      for (const ev of events) {
        const ip = ev.ctx?.ipAddress;
        if (ip && BLOCKED_UNSUBSCRIBE_IPS.has(ip)) {
          let ids = blockedByIp.get(ip);
          if (!ids) blockedByIp.set(ip, (ids = new Set()));
          ids.add(ev.subscriberId);
        }
      }
      for (const [ip, ids] of blockedByIp) {
        try {
          await flushPool.query(
            `UPDATE subscribers
                SET tags = ARRAY(SELECT DISTINCT unnest(COALESCE(tags, '{}'::text[]) || $2::text[]))
              WHERE id = ANY($1::varchar[])`,
            [[...ids], ["BCK", blockedUnsubMarkerTag(ip)]],
          );
          logger.warn(
            `[TRACKING BUFFER] blocked-IP unsubscribe: tagged ${ids.size} subscriber(s) BCK (source IP ${ip})`,
          );
        } catch (err: any) {
          logger.error(`[TRACKING BUFFER] blocked-IP BCK tagging failed for ${ip}: ${err?.message || err}`);
        }
      }
    }

    // Both unsubscribe and complaint enqueue the campaign's PLAIN
    // unsubscribeTag (no STOP- prefix). Reason is labelled "unsubscribe"
    // so the tag-queue worker treats both identically.
    const { storage } = await import("./storage");
    for (const ev of events) {
      if (!ev.unsubscribeTag) continue;
      storage
        .enqueueTagOperation(ev.subscriberId, ev.unsubscribeTag, "unsubscribe", ev.campaignId)
        .catch((err) => logger.error(`[TRACKING BUFFER] enqueue ${type} tag failed: ${err?.message || err}`));
    }
    try {
      const { processAcquisitionPoolNegativeSignals } = await import("./services/acquisition-pool-selector");
      await processAcquisitionPoolNegativeSignals(
        events.map((ev) => ({ campaignId: ev.campaignId, subscriberId: ev.subscriberId })),
        type === "complaint" ? "complaint" : "unsubscribed",
        flushPool,
      );
    } catch (err: any) {
      logger.error(`[TRACKING BUFFER] acquisition pool ${type} hook failed (non-fatal): ${err?.message || err}`);
    }
  }
}

/**
 * Bulk first-mark for opens or clicks via UPDATE…FROM(VALUES…)…RETURNING,
 * bound to the supplied client so it can run inside the same transaction
 * that just inserted into campaign_stats. Returns the set of
 * "campaignId|subscriberId" keys whose row was previously NULL (i.e.
 * truly the first event of its kind for that recipient).
 */
async function markFirstsOnClient(
  client: import("pg").PoolClient,
  type: "open" | "click",
  events: BaseEvent[],
): Promise<Set<string>> {
  const pairs = uniquePairs(events);
  if (pairs.length === 0) return new Set();
  const values: string[] = [];
  const placeholders: string[] = [];
  let p = 1;
  for (const [c, s] of pairs) {
    placeholders.push(`($${p++}::varchar, $${p++}::varchar)`);
    values.push(c, s);
  }
  const column = type === "open" ? "first_open_at" : "first_click_at";
  const sql = `
    UPDATE campaign_sends cs
    SET ${column} = NOW()
    FROM (VALUES ${placeholders.join(", ")}) AS v(campaign_id, subscriber_id)
    WHERE cs.campaign_id = v.campaign_id
      AND cs.subscriber_id = v.subscriber_id
      AND cs.${column} IS NULL
    RETURNING cs.campaign_id, cs.subscriber_id
  `;
  const result = await client.query(sql, values);
  const out = new Set<string>();
  for (const row of result.rows) out.add(`${row.campaign_id}|${row.subscriber_id}`);
  return out;
}

function uniquePairs(events: BaseEvent[]): Array<[string, string]> {
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const e of events) {
    const k = `${e.campaignId}|${e.subscriberId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([e.campaignId, e.subscriberId]);
  }
  return out;
}

// ── Coalesced campaign counter bumps ──────────────────────────────────────
// Instead of running a campaigns UPDATE on every 1.5s flush cycle, accumulate
// deltas in memory and flush them on a longer interval (COUNTER_COALESCE_MS,
// default 8s). This reduces contention on the campaigns table by ~5x while
// the 15-min counter-drift reconciler self-heals any gap from a crash.

const COUNTER_COALESCE_MS = Number(process.env.TRACKING_COUNTER_COALESCE_MS || 8_000);

interface CampaignCounterDeltas {
  totalOpens: number;
  uniqueOpens: number;
  totalClicks: number;
  uniqueClicks: number;
  unsubscribes: number;
  complaints: number;
}

const pendingCounterDeltas = new Map<string, CampaignCounterDeltas>();
const pendingOrangeWanadooComplaintDeltas = new Map<string, number>();
let counterCoalesceTimer: NodeJS.Timeout | null = null;

function ensureDelta(campaignId: string): CampaignCounterDeltas {
  let d = pendingCounterDeltas.get(campaignId);
  if (!d) {
    d = { totalOpens: 0, uniqueOpens: 0, totalClicks: 0, uniqueClicks: 0, unsubscribes: 0, complaints: 0 };
    pendingCounterDeltas.set(campaignId, d);
  }
  return d;
}

function accumulateCounterDeltas(
  type: TrackingEventType,
  events: BaseEvent[],
  firsts: Set<string> | null,
): void {
  if (type === "open" || type === "click") {
    const totalByCampaign = new Map<string, number>();
    const uniqueByCampaign = new Map<string, number>();
    for (const e of events) {
      totalByCampaign.set(e.campaignId, (totalByCampaign.get(e.campaignId) ?? 0) + 1);
    }
    if (firsts) {
      for (const key of firsts) {
        const sep = key.indexOf("|");
        if (sep <= 0) continue;
        const cid = key.slice(0, sep);
        uniqueByCampaign.set(cid, (uniqueByCampaign.get(cid) ?? 0) + 1);
      }
    }
    for (const [cid, total] of totalByCampaign) {
      const d = ensureDelta(cid);
      if (type === "open") {
        d.totalOpens += total;
        d.uniqueOpens += (uniqueByCampaign.get(cid) ?? 0);
      } else {
        d.totalClicks += total;
        d.uniqueClicks += (uniqueByCampaign.get(cid) ?? 0);
      }
    }
  }
}

function accumulateUnsubComplaintDeltas(
  type: "unsubscribe" | "complaint",
  deltaByCampaign: Map<string, number>,
  orangeWanadooByCampaign: Map<string, number> = new Map(),
): void {
  for (const [cid, delta] of deltaByCampaign) {
    if (delta <= 0) continue;
    const d = ensureDelta(cid);
    if (type === "unsubscribe") d.unsubscribes += delta;
    else {
      d.complaints += delta;
    }
  }
  if (type === "complaint") {
    for (const [cid, delta] of orangeWanadooByCampaign) {
      pendingOrangeWanadooComplaintDeltas.set(
        cid,
        (pendingOrangeWanadooComplaintDeltas.get(cid) ?? 0) + delta,
      );
    }
  }
}

async function flushCoalescedCounters(): Promise<void> {
  if (pendingCounterDeltas.size === 0) return;
  const snapshot = new Map(pendingCounterDeltas);
  pendingCounterDeltas.clear();

  const placeholders: string[] = [];
  const values: Array<string | number> = [];
  let p = 1;
  for (const [cid, d] of snapshot) {
    placeholders.push(
      `($${p++}::varchar, $${p++}::int, $${p++}::int, $${p++}::int, $${p++}::int, $${p++}::int, $${p++}::int)`,
    );
    values.push(cid, d.totalOpens, d.uniqueOpens, d.totalClicks, d.uniqueClicks, d.unsubscribes, d.complaints);
  }
  if (placeholders.length === 0) return;

  const sql = `
    UPDATE campaigns c
       SET total_opens_count   = c.total_opens_count   + v.d_total_opens,
           unique_opens_count  = c.unique_opens_count  + v.d_unique_opens,
           total_clicks_count  = c.total_clicks_count  + v.d_total_clicks,
           unique_clicks_count = c.unique_clicks_count + v.d_unique_clicks,
           unsubscribes_count  = c.unsubscribes_count  + v.d_unsubs,
            complaints_count    = c.complaints_count    + v.d_complaints
      FROM (VALUES ${placeholders.join(", ")})
        AS v(campaign_id, d_total_opens, d_unique_opens, d_total_clicks, d_unique_clicks, d_unsubs, d_complaints)
     WHERE c.id = v.campaign_id
  `;
  try {
    await flushPool.query(sql, values);
    const orangeSnapshot = new Map(pendingOrangeWanadooComplaintDeltas);
    pendingOrangeWanadooComplaintDeltas.clear();
    for (const [campaignId, delta] of orangeSnapshot) {
      await flushPool.query(
        `UPDATE campaigns SET orange_wanadoo_complaints_count =
           orange_wanadoo_complaints_count + $2 WHERE id=$1`,
        [campaignId, delta],
      );
    }
  } catch (err: any) {
    logger.warn(
      `[TRACKING BUFFER] coalesced counter flush failed (reconciler will fill): ${err?.message || err}`,
    );
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────

export function startTrackingBufferFlusher(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    flush().catch((err) => logger.error(`[TRACKING BUFFER] tick failed: ${err?.message || err}`));
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref();
  counterCoalesceTimer = setInterval(() => {
    flushCoalescedCounters().catch((err) =>
      logger.error(`[TRACKING BUFFER] coalesced counter tick failed: ${err?.message || err}`),
    );
  }, COUNTER_COALESCE_MS);
  counterCoalesceTimer.unref();
  // Sample tracking-pool in-use every 250 ms so the gauge captures real
  // peaks during short bursts (the flush-only update under-reports
  // request-path checkout activity that doesn't coincide with a flush).
  poolSampleTimer = setInterval(() => {
    try {
      const stats = getTrackingPoolStats();
      const fStats = getFlushPoolStats();
      trackingPoolInUse.set(Math.max(0, (stats.total - stats.idle) + (fStats.total - fStats.idle)));
    } catch {}
  }, 250);
  poolSampleTimer.unref();
  logger.info(
    `[TRACKING BUFFER] flusher started: interval=${FLUSH_INTERVAL_MS}ms, counterCoalesce=${COUNTER_COALESCE_MS}ms, maxQueue=${MAX_QUEUE}, maxBatchPerType=${MAX_BATCH_PER_TYPE}, dedupeWindow=${DEDUPE_WINDOW_MS}ms, maxRetries=${MAX_FLUSH_RETRIES}, maxEventAge=${Math.round(MAX_EVENT_AGE_MS / 1000)}s, backoffMax=${BACKOFF_MAX_INTERVAL_MS}ms, sequential=true`,
  );
}

export async function stopTrackingBufferFlusher(): Promise<void> {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (counterCoalesceTimer) {
    clearInterval(counterCoalesceTimer);
    counterCoalesceTimer = null;
  }
  if (poolSampleTimer) {
    clearInterval(poolSampleTimer);
    poolSampleTimer = null;
  }
  // Final drain of coalesced counter deltas before shutdown.
  try {
    await flushCoalescedCounters();
  } catch (err: any) {
    logger.warn(`[TRACKING BUFFER] final coalesced counter flush failed: ${err?.message || err}`);
  }
  // Final drain so we don't lose buffered events on graceful shutdown.
  // We also need to drain side-effect promises from previous cycles AND
  // from this final flush — otherwise the tracking pool can be closed
  // before bulkMarkFirstOpen / setSuppressedUntil / tag enqueues finish,
  // which would silently lose first-open marks and suppressions.
  if (queue.length > 0) {
    logger.info(`[TRACKING BUFFER] draining ${queue.length} events on shutdown`);
    try {
      await flush();
    } catch (err: any) {
      logger.error(`[TRACKING BUFFER] final drain failed: ${err?.message || err}`);
    }
  }
  if (pendingSideEffects.size > 0) {
    logger.info(`[TRACKING BUFFER] awaiting ${pendingSideEffects.size} pending side-effect cycle(s)`);
    try {
      await Promise.allSettled([...pendingSideEffects]);
    } catch {}
    // Self-prune in .finally() should already have emptied the set, but
    // clear defensively in case a side-effect promise rejected before
    // its finally handler ran.
    pendingSideEffects.clear();
  }
}

export function getTrackingBufferStats() {
  return {
    queueDepth: queue.length,
    maxQueue: MAX_QUEUE,
    dedupeMapSize: dedupe.size,
    linkCacheSize: linkCache.size,
  };
}
