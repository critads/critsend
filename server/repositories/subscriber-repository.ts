import {
  subscribers,
  segments,
  segmentExclusionHashes,
  pendingTagOperations,
  type Subscriber,
  type InsertSubscriber,
  type Segment,
  type InsertSegment,
} from "@shared/schema";
import { db, pool } from "../db";
import { eq, like, or, sql, desc, and, not, inArray } from "drizzle-orm";
import { logger } from "../logger";
import { withAdvisoryLock, indexExistsAndValid, LOCK_KEYS, type LockResult } from "../bootstrap-lock";
import { compileSegmentRules, notInAcquisitionPool, notInAcquisitionPoolForAlias } from "../services/segment-compiler";
import { UNSUBSCRIBE_COOLING_OFF_DAYS } from "../config/suppression";
import { type SegmentRulesV2, type SegmentSimilarity, migrateRulesV1toV2 } from "@shared/schema";
import { redisConnection, isRedisConfigured } from "../redis";
import { calculateWarmStartCap } from "../services/campaign-warm-start";

// ─── Segment count cache ────────────────────────────────────────────────────
// Primary: Redis (shared across instances). Fallback: in-memory Map when
// Redis is not configured.
const SEGMENT_COUNT_CACHE_TTL = 300_000; // 5 minutes (ms, in-memory fallback)
const SEGMENT_COUNT_CACHE_TTL_SEC = 300; // 5 minutes (Redis EXPIRE)
const REDIS_SEGMENT_COUNT_PREFIX = "segment:count:";

const segmentCountCache = new Map<string, { count: number; timestamp: number }>();

function segmentCountCacheKey(segmentId: string, exclusionVersion: number): string {
  return `${segmentId}:v${exclusionVersion}`;
}

// Auto-prune expired in-memory entries every 5 minutes (no-op when Redis is used)
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of segmentCountCache) {
    if (now - entry.timestamp > SEGMENT_COUNT_CACHE_TTL) segmentCountCache.delete(key);
  }
}, 300_000).unref();

async function redisGetSegmentCount(segmentId: string, exclusionVersion: number): Promise<number | null> {
  if (!redisConnection) return null;
  try {
    const v = await redisConnection.get(REDIS_SEGMENT_COUNT_PREFIX + segmentCountCacheKey(segmentId, exclusionVersion));
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  } catch (err) {
    logger.warn(`[segmentCount] Redis get failed: ${(err as Error).message}`);
    return null;
  }
}

async function redisSetSegmentCount(segmentId: string, exclusionVersion: number, count: number): Promise<void> {
  if (!redisConnection) return;
  try {
    await redisConnection.set(
      REDIS_SEGMENT_COUNT_PREFIX + segmentCountCacheKey(segmentId, exclusionVersion),
      String(count),
      "EX",
      SEGMENT_COUNT_CACHE_TTL_SEC,
    );
  } catch (err) {
    logger.warn(`[segmentCount] Redis set failed: ${(err as Error).message}`);
  }
}

async function redisDeleteSegmentCount(segmentId?: string): Promise<void> {
  if (!redisConnection) return;
  try {
    if (segmentId) {
      let cursor = "0";
      do {
        const [next, keys] = await redisConnection.scan(
          cursor,
          "MATCH",
          `${REDIS_SEGMENT_COUNT_PREFIX}${segmentId}*`,
          "COUNT",
          100,
        );
        cursor = next;
        if (keys.length > 0) await redisConnection.del(...keys);
      } while (cursor !== "0");
      return;
    }
    let cursor = "0";
    do {
      const [next, keys] = await redisConnection.scan(
        cursor,
        "MATCH",
        `${REDIS_SEGMENT_COUNT_PREFIX}*`,
        "COUNT",
        100,
      );
      cursor = next;
      if (keys.length > 0) await redisConnection.del(...keys);
    } while (cursor !== "0");
  } catch (err) {
    logger.warn(`[segmentCount] Redis del failed: ${(err as Error).message}`);
  }
}

function normalizeRules(rules: any): SegmentRulesV2 | null {
  if (!rules) return null;
  if (rules.version === 2) return rules as SegmentRulesV2;
  if (Array.isArray(rules) && rules.length > 0) return migrateRulesV1toV2(rules);
  return null;
}

// ═══════════════════════════════════════════════════════════════
// SUBSCRIBER CRUD
// ═══════════════════════════════════════════════════════════════

export async function getSubscribers(page: number, limit: number, search?: string): Promise<{ subscribers: Subscriber[]; total: number }> {
  const offset = (page - 1) * limit;
  let query = db.select().from(subscribers);

  if (search) {
    const searchUpper = search.toUpperCase();
    const searchCondition = or(
      like(subscribers.email, `%${search}%`),
      sql`${searchUpper} = ANY(${subscribers.tags})`,
      sql`${searchUpper} = ANY(${subscribers.refs})`
    );
    query = query.where(searchCondition) as typeof query;

    const countQuery = db.select({ count: sql<number>`count(*)` }).from(subscribers).where(searchCondition);
    const [subs, [{ count }]] = await Promise.all([
      query.orderBy(desc(subscribers.importDate)).limit(limit).offset(offset),
      countQuery,
    ]);
    return { subscribers: subs, total: Number(count) };
  }

  const [subs, countResult] = await Promise.all([
    query.orderBy(desc(subscribers.importDate)).limit(limit).offset(offset),
    pool.query(`SELECT reltuples::bigint AS count FROM pg_class WHERE relname = 'subscribers'`),
  ]);

  const total = Number(countResult.rows[0]?.count ?? 0);
  return { subscribers: subs, total: Math.max(total, 0) };
}

export async function getSubscriber(id: string): Promise<Subscriber | undefined> {
  const [sub] = await db.select().from(subscribers).where(eq(subscribers.id, id));
  return sub;
}

export async function getSubscriberByEmail(email: string): Promise<Subscriber | undefined> {
  const [sub] = await db.select().from(subscribers).where(eq(subscribers.email, email.toLowerCase()));
  return sub;
}

export async function getSubscribersByEmails(emails: string[]): Promise<Map<string, Subscriber>> {
  const result = new Map<string, Subscriber>();
  if (emails.length === 0) return result;
  const lowerEmails = emails.map(e => e.toLowerCase());
  const rows = await db.select().from(subscribers).where(inArray(subscribers.email, lowerEmails));
  for (const row of rows) {
    result.set(row.email.toLowerCase(), row);
  }
  return result;
}

// Cached promise for the automation engine module to avoid resolving the
// dynamic import on every createSubscriber call (hot path during CSV imports).
// Dynamic import is required to break the circular dep: automation-engine →
// storage → repositories → subscriber-repository.
let _automationEnginePromise: Promise<typeof import("../services/automation-engine")> | null = null;
function getAutomationEngine() {
  if (!_automationEnginePromise) {
    _automationEnginePromise = import("../services/automation-engine");
  }
  return _automationEnginePromise;
}

export async function createSubscriber(data: InsertSubscriber): Promise<Subscriber> {
  const [sub] = await db.insert(subscribers).values({
    ...data,
    email: data.email.toLowerCase(),
  }).returning();
  getAutomationEngine()
    .then(({ checkAndEnrollForTrigger }) => checkAndEnrollForTrigger("subscriber_added", sub.id))
    .catch(() => {});
  return sub;
}

export async function updateSubscriber(id: string, data: Partial<InsertSubscriber>): Promise<Subscriber | undefined> {
  const [sub] = await db.update(subscribers).set(data).where(eq(subscribers.id, id)).returning();
  return sub;
}

export async function setSuppressedUntil(subscriberId: string): Promise<void> {
  await db.execute(
    sql`UPDATE subscribers SET suppressed_until = NOW() + make_interval(days => ${UNSUBSCRIBE_COOLING_OFF_DAYS}) WHERE id = ${subscriberId}`
  );
}

export async function deleteSubscriber(id: string): Promise<void> {
  // campaign_sends and campaign_stats cascade from subscriber FK
  await db.execute(sql`DELETE FROM nullsink_captures WHERE subscriber_id = ${id}`);
  await db.execute(sql`DELETE FROM error_logs WHERE subscriber_id = ${id}`);
  await db.delete(subscribers).where(eq(subscribers.id, id));
}

export async function deleteAllSubscribers(): Promise<number> {
  await db.execute(sql`DELETE FROM error_logs WHERE subscriber_id IS NOT NULL`);
  await db.execute(sql`DELETE FROM nullsink_captures`);
  await db.execute(sql`DELETE FROM automation_enrollments`);
  // campaign_sends, campaign_stats, pending_tag_operations cascade from subscribers FK
  const result = await db.execute(sql`DELETE FROM subscribers`);
  return result.rowCount || 0;
}

export async function bulkDeleteByEmails(emails: string[]): Promise<{ deleted: number; notFound: number }> {
  if (emails.length === 0) return { deleted: 0, notFound: 0 };
  const lowerEmails = [...new Set(emails.map(e => e.toLowerCase().trim()).filter(Boolean))];
  const BATCH = 5000;
  let totalDeleted = 0;

  for (let i = 0; i < lowerEmails.length; i += BATCH) {
    const batch = lowerEmails.slice(i, i + BATCH);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const idResult = await client.query(
        `SELECT id FROM subscribers WHERE email = ANY($1::text[])`,
        [batch]
      );
      const ids = idResult.rows.map((r: { id: string }) => r.id);
      if (ids.length > 0) {
        await client.query(`DELETE FROM error_logs WHERE subscriber_id = ANY($1::text[])`, [ids]);
        await client.query(`DELETE FROM nullsink_captures WHERE subscriber_id = ANY($1::text[])`, [ids]);
        await client.query(`DELETE FROM automation_enrollments WHERE subscriber_id = ANY($1::text[])`, [ids]);
        const delResult = await client.query(
          `DELETE FROM subscribers WHERE id = ANY($1::text[])`,
          [ids]
        );
        totalDeleted += delResult.rowCount || 0;
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  return { deleted: totalDeleted, notFound: lowerEmails.length - totalDeleted };
}

export async function countByEmails(emails: string[]): Promise<number> {
  if (emails.length === 0) return 0;
  const lowerEmails = [...new Set(emails.map(e => e.toLowerCase().trim()).filter(Boolean))];
  const result = await pool.query(
    `SELECT COUNT(*) AS cnt FROM subscribers WHERE email = ANY($1::text[])`,
    [lowerEmails]
  );
  return parseInt(result.rows[0]?.cnt || '0', 10);
}

// ═══════════════════════════════════════════════════════════════
// SEGMENT OPERATIONS
// ═══════════════════════════════════════════════════════════════

// This expression is the canonical Task #257 contract:
// SHA-256(UTF-8(lower(trim(email)))). It is evaluated transiently and is never
// selected into or written to a table.
const subscriberEmailSha256 = sql`encode(digest(convert_to(lower(btrim(${subscribers.email})), 'UTF8'), 'sha256'), 'hex')`;

function notInUploadedExclusions(segmentId: string) {
  return sql`NOT EXISTS (
    SELECT 1 FROM segment_exclusion_hashes seh
    WHERE seh.segment_id = ${segmentId}
      AND seh.email_hash = ${subscriberEmailSha256}
  )`;
}

function notInHashArray(hashes: string[]) {
  return hashes.length
    ? sql`NOT (${subscriberEmailSha256} = ANY(${sql.param(hashes)}::text[]))`
    : sql`TRUE`;
}

export async function getSubscribersForSegment(segmentId: string, limit?: number, offset?: number): Promise<Subscriber[]> {
  const segment = await getSegment(segmentId);
  if (!segment) return [];

  const normalized = normalizeRules(segment.rules);
  if (!normalized) return [];

  const whereCondition = compileSegmentRules(normalized);
  let query = db.select().from(subscribers).where(
    and(
      not(sql`'BCK' = ANY(${subscribers.tags})`),
      sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
      notInAcquisitionPool,
      whereCondition,
      notInUploadedExclusions(segmentId),
    )
  );

  if (limit !== undefined) query = query.limit(limit) as typeof query;
  if (offset !== undefined) query = query.offset(offset) as typeof query;

  return query;
}

// Compile the segment's WHERE clause (or null if the segment is missing /
// has no rules). Extracted so include + exclude paths share one code-path.
async function compileSegmentWhere(segmentId: string) {
  const segment = await getSegment(segmentId);
  if (!segment) return null;
  const normalized = normalizeRules(segment.rules);
  if (!normalized) return null;
  return and(compileSegmentRules(normalized), notInUploadedExclusions(segmentId));
}

async function compileSegmentWheres(
  segmentIds: string[],
  similaritySnapshot?: Record<string, SegmentSimilarity[]>,
) {
  const uniqueIds = [...new Set(segmentIds.filter(Boolean))];
  if (!uniqueIds.length) return new Map<string, ReturnType<typeof compileSegmentRules>>();
  const found = await getSegmentsByIds(uniqueIds);
  const compiled = new Map<string, ReturnType<typeof compileSegmentRules>>();
  for (const segment of found) {
    const normalized = normalizeRules(segment.rules);
    if (normalized) {
      compiled.set(
        segment.id,
        and(compileSegmentRules(
          normalized,
          similaritySnapshot === undefined ? undefined : (similaritySnapshot[segment.id] ?? []),
        ), notInUploadedExclusions(segment.id))!,
      );
    }
  }
  return compiled;
}

export async function getSubscribersForSegmentCursor(
  segmentId: string,
  limit: number,
  afterId?: string,
  excludeSegmentId?: string,
): Promise<Subscriber[]> {
  // Self-exclusion → empty audience. The API rejects this with 400 on
  // create/PATCH, but we also short-circuit here so a stale draft can
  // never produce a "include == exclude" send loop.
  if (excludeSegmentId && excludeSegmentId === segmentId) return [];

  const includeWhere = await compileSegmentWhere(segmentId);
  if (!includeWhere) return [];

  const conditions = [
    not(sql`'BCK' = ANY(${subscribers.tags})`),
    sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
    notInAcquisitionPool,
    includeWhere,
  ];
  if (excludeSegmentId) {
    const excludeWhere = await compileSegmentWhere(excludeSegmentId);
    if (excludeWhere) conditions.push(not(excludeWhere));
  }
  const baseCondition = and(...conditions);

  if (afterId) {
    return db.select().from(subscribers).where(
      and(baseCondition, sql`${subscribers.id} > ${afterId}`)
    ).orderBy(subscribers.id).limit(limit);
  }
  return db.select().from(subscribers).where(baseCondition).orderBy(subscribers.id).limit(limit);
}

/** Normalizes the exclusion list of a campaign audience: unique, non-empty
 * ids. Accepts the legacy single id so older call sites keep working. */
export function normalizeExclusionSegmentIds(
  excludeSegmentIds?: string[] | string | null,
): string[] {
  if (!excludeSegmentIds) return [];
  const list = Array.isArray(excludeSegmentIds) ? excludeSegmentIds : [excludeSegmentIds];
  return [...new Set(list.filter((id): id is string => typeof id === "string" && id.length > 0))];
}

/** True when an exclusion id is also an inclusion id: the audience would be
 * always-empty, so every enumeration path short-circuits to nothing. */
export function exclusionOverlapsAudience(segmentIds: string[], excludeSegmentIds: string[]): boolean {
  return excludeSegmentIds.some((id) => segmentIds.includes(id));
}

/** Union audience for ordered campaign inclusions. OR is evaluated in one
 * subscriber query, so an address matching several segments is emitted once.
 * Every exclusion segment is subtracted with its own AND NOT. */
export async function getSubscribersForSegmentsCursor(
  segmentIds: string[],
  limit: number,
  afterId?: string,
  excludeSegmentIds?: string[] | string,
  includeTemporarilySuppressed = false,
  excludeWarmCampaignId?: string,
  similaritySnapshot?: Record<string, SegmentSimilarity[]>,
): Promise<Subscriber[]> {
  const ids = [...new Set(segmentIds.filter(Boolean))];
  const excludeIds = normalizeExclusionSegmentIds(excludeSegmentIds);
  if (!ids.length || exclusionOverlapsAudience(ids, excludeIds)) return [];
  const compiled = await compileSegmentWheres([...ids, ...excludeIds], similaritySnapshot);
  const includes = ids.map((id) => compiled.get(id)).filter((value): value is NonNullable<typeof value> => value !== undefined);
  if (!includes.length) return [];
  const conditions: any[] = [
    not(sql`'BCK' = ANY(${subscribers.tags})`),
    notInAcquisitionPool,
    or(...includes),
  ];
  if (!includeTemporarilySuppressed) {
    conditions.push(sql`(suppressed_until IS NULL OR suppressed_until < NOW())`);
  } else {
    // Preflight may include only complaint-IP cooling profiles so operators can
    // see that stratum. Unsubscribe cooling remains excluded.
    conditions.push(sql`(
      suppressed_until IS NULL OR suppressed_until < NOW() OR EXISTS (
        SELECT 1 FROM subscriber_risk_profiles srp
        WHERE srp.subscriber_id = ${subscribers.id}
          AND srp.last_detection_at >= NOW() - INTERVAL '15 days'
      )
    )`);
  }
  for (const excludeId of excludeIds) {
    const exclude = compiled.get(excludeId);
    if (exclude) conditions.push(not(exclude));
  }
  if (excludeWarmCampaignId) {
    conditions.push(sql`NOT EXISTS (
      SELECT 1 FROM campaign_warm_recipients cwr
      WHERE cwr.campaign_id = ${excludeWarmCampaignId}
        AND cwr.subscriber_id = ${subscribers.id}
    )`);
  }
  const base = and(...conditions);
  return db.select().from(subscribers)
    .where(afterId ? and(base, sql`${subscribers.id} > ${afterId}`) : base)
    .orderBy(subscribers.id).limit(limit);
}

// ─── Auto-resend to openers (Task #56) ───────────────────────────────────
// The follow-up child campaign sends only to subscribers who actually opened
// the parent. We page over campaign_sends.first_open_at IS NOT NULL joined
// to subscribers, applying the same suppressed/cooldown/BCK filter as the
// segment iterator so the audience matches what a fresh send would target.
//
// `afterId` is the subscribers.id cursor (matches getSubscribersForSegmentCursor's
// contract) so the sender's prefetch + reservation loop works unchanged.
export async function getOpenersForParentCampaignCursor(
  parentCampaignId: string,
  limit: number,
  afterId?: string,
  includeTemporarilySuppressed = false,
): Promise<Subscriber[]> {
  // Subscribers table has no `unsubscribed` boolean — suppression is encoded
  // via `suppressed_until` (cooling-off period) and the BCK tag for
  // hard-bounce/complaint exclusions. Filter accordingly.
  const baseSql = `
    SELECT s.*
    FROM campaign_sends cs
    JOIN subscribers s ON s.id = cs.subscriber_id
    WHERE cs.campaign_id = $1
      AND cs.first_open_at IS NOT NULL
      ${includeTemporarilySuppressed
        ? `AND (s.suppressed_until IS NULL OR s.suppressed_until <= NOW() OR EXISTS (
             SELECT 1 FROM subscriber_risk_profiles srp
             WHERE srp.subscriber_id=s.id
               AND srp.last_detection_at >= NOW()-INTERVAL '15 days'
           ))`
        : "AND (s.suppressed_until IS NULL OR s.suppressed_until <= NOW())"}
      AND NOT ('BCK' = ANY(s.tags))
      AND ${notInAcquisitionPoolForAlias("s")}
  `;
  if (afterId) {
    const result = await pool.query(
      `${baseSql} AND s.id > $2 ORDER BY s.id LIMIT $3`,
      [parentCampaignId, afterId, limit],
    );
    return result.rows as Subscriber[];
  }
  const result = await pool.query(
    `${baseSql} ORDER BY s.id LIMIT $2`,
    [parentCampaignId, limit],
  );
  return result.rows as Subscriber[];
}

export async function countOpenersForParentCampaign(parentCampaignId: string): Promise<number> {
  const result = await pool.query(
    `
      SELECT COUNT(*)::int AS count
      FROM campaign_sends cs
      JOIN subscribers s ON s.id = cs.subscriber_id
      WHERE cs.campaign_id = $1
        AND cs.first_open_at IS NOT NULL
        AND (s.suppressed_until IS NULL OR s.suppressed_until <= NOW())
        AND NOT ('BCK' = ANY(s.tags))
        AND ${notInAcquisitionPoolForAlias("s")}
    `,
    [parentCampaignId],
  );
  return Number((result.rows[0] as any)?.count ?? 0);
}

export async function countSubscribersForSegment(
  segmentId: string,
  excludeSegmentId?: string,
): Promise<number> {
  if (excludeSegmentId && excludeSegmentId === segmentId) return 0;

  const includeWhere = await compileSegmentWhere(segmentId);
  if (!includeWhere) return 0;

  const conditions = [
    not(sql`'BCK' = ANY(${subscribers.tags})`),
    sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
    notInAcquisitionPool,
    includeWhere,
  ];
  if (excludeSegmentId) {
    const excludeWhere = await compileSegmentWhere(excludeSegmentId);
    if (excludeWhere) conditions.push(not(excludeWhere));
  }

  const [{ count }] = await db.select({ count: sql<number>`count(*)` })
    .from(subscribers)
    .where(and(...conditions));

  return Number(count);
}

export async function countSubscribersForSegments(
  segmentIds: string[],
  excludeSegmentIds?: string[] | string,
  similaritySnapshot?: Record<string, SegmentSimilarity[]>,
): Promise<number> {
  const ids = [...new Set(segmentIds.filter(Boolean))];
  const excludeIds = normalizeExclusionSegmentIds(excludeSegmentIds);
  if (!ids.length || exclusionOverlapsAudience(ids, excludeIds)) return 0;
  const compiled = await compileSegmentWheres([...ids, ...excludeIds], similaritySnapshot);
  const includes = ids.map((id) => compiled.get(id)).filter((value): value is NonNullable<typeof value> => value !== undefined);
  if (!includes.length) return 0;
  const conditions: any[] = [
    not(sql`'BCK' = ANY(${subscribers.tags})`),
    sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
    notInAcquisitionPool,
    or(...includes),
  ];
  for (const excludeId of excludeIds) {
    const exclude = compiled.get(excludeId);
    if (exclude) conditions.push(not(exclude));
  }
  const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(subscribers).where(and(...conditions));
  return Number(count);
}

export type CampaignWarmStartPlan = {
  cutoff: Date;
  eligibleCount: number;
  clickerCount: number;
  cap: number;
  phase: "warm" | "normal";
  cursorId: string | null;
};

/**
 * One-time warm plan. A non-blocking transaction advisory lock ensures only
 * one sender plans a campaign. The repeatable-read snapshot freezes audience
 * membership for the count and capped recipient selection without holding the
 * campaign row lock during either scan.
 */
export async function planCampaignWarmStart(
  campaignId: string,
  segmentIds: string[],
  excludeSegmentIds: string[] | string | undefined,
  expectedStepExecutionVersion: number,
  similaritySnapshot?: Record<string, SegmentSimilarity[]>,
): Promise<CampaignWarmStartPlan> {
  const ids = [...new Set(segmentIds.filter(Boolean))];
  const excludeIds = normalizeExclusionSegmentIds(excludeSegmentIds);
  const compiled = await compileSegmentWheres([...ids, ...excludeIds], similaritySnapshot);
  const includes = ids.map((id) => compiled.get(id)).filter((value): value is NonNullable<typeof value> => value !== undefined);
  if (!includes.length || exclusionOverlapsAudience(ids, excludeIds)) {
    throw new Error("Warm-start audience cannot be compiled");
  }
  const conditions: any[] = [
    not(sql`'BCK' = ANY(${subscribers.tags})`),
    sql`(${subscribers.suppressedUntil} IS NULL OR ${subscribers.suppressedUntil} < NOW())`,
    notInAcquisitionPool,
    or(...includes),
  ];
  for (const excludeId of excludeIds) {
    const exclude = compiled.get(excludeId);
    if (exclude) conditions.push(not(exclude));
  }
  const audience = and(...conditions)!;

  return db.transaction(async (tx) => {
    await tx.execute(sql.raw("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"));
    await tx.execute(sql.raw("SET LOCAL statement_timeout = '30s'"));
    const locked = await tx.execute(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended('campaign_warm_plan:' || ${campaignId}, 0)) AS acquired,
             status, step_execution_version,
             warm_engagement_cutoff, warm_eligible_count, warm_clicker_count,
             warm_cap, warm_phase, warm_cursor_id
      FROM campaigns WHERE id=${campaignId}
    `);
    const prior = locked.rows[0] as any;
    if (!prior?.acquired) throw new Error("Warm-start planning is already in progress");
    if (prior.status !== "sending") {
      throw new Error(`Warm-start planning aborted because campaign status is '${prior.status ?? "missing"}'`);
    }
    if (Number(prior.step_execution_version) !== expectedStepExecutionVersion) {
      throw new Error("Warm-start planning lost campaign execution ownership");
    }
    if (prior?.warm_phase === "warm" || prior?.warm_phase === "normal") {
      return {
        cutoff: new Date(prior.warm_engagement_cutoff),
        eligibleCount: Number(prior.warm_eligible_count ?? 0),
        clickerCount: Number(prior.warm_clicker_count ?? 0),
        cap: Number(prior.warm_cap ?? 0),
        phase: prior.warm_phase,
        cursorId: prior.warm_cursor_id ?? null,
      };
    }

    const cutoff = new Date();
    const clickedInWindow = sql`EXISTS (
      SELECT 1 FROM campaign_stats click_event
      WHERE click_event.subscriber_id = ${subscribers.id}
        AND click_event.type = 'click'
        AND click_event.timestamp >= ${cutoff}::timestamp - INTERVAL '30 days'
        AND click_event.timestamp < ${cutoff}
    )`;
    const [eligibleRow] = await tx.select({ count: sql<number>`count(*)::int` })
      .from(subscribers).where(audience);
    const eligibleCount = Number(eligibleRow?.count ?? 0);
    const maxWarm = calculateWarmStartCap(eligibleCount, Number.MAX_SAFE_INTEGER);
    const selected = maxWarm > 0 ? await tx.execute(sql`
        INSERT INTO campaign_warm_recipients (campaign_id, subscriber_id)
        SELECT ${campaignId}, ${subscribers.id}
        FROM ${subscribers}
        WHERE ${audience} AND ${clickedInWindow}
        ORDER BY ${subscribers.id}
        LIMIT ${maxWarm}
        ON CONFLICT DO NOTHING
        RETURNING subscriber_id
      `) : { rows: [] as any[] };
    const cap = selected.rows.length;
    // We intentionally do not count every matching clicker after reaching the
    // audience/absolute limit. The selected row count is exactly the approved
    // min(clickers, floor(eligible * 30%), 50_000) cap.
    const clickerCount = cap;
    const phase = cap > 0 ? "warm" as const : "normal" as const;
    const published = await tx.execute(sql`
      UPDATE campaigns SET
        warm_engagement_cutoff=${cutoff},
        warm_eligible_count=${eligibleCount},
        warm_clicker_count=${clickerCount},
        warm_cap=${cap},
        warm_phase=${phase},
        warm_cursor_id=NULL
      WHERE id=${campaignId}
        AND status='sending'
        AND step_execution_version=${expectedStepExecutionVersion}
        AND warm_phase IS NULL
      RETURNING warm_engagement_cutoff, warm_eligible_count, warm_clicker_count,
                warm_cap, warm_phase, warm_cursor_id
    `);
    if (published.rows.length === 0) {
      const current = await tx.execute(sql`
        SELECT warm_engagement_cutoff, warm_eligible_count, warm_clicker_count,
               warm_cap, warm_phase, warm_cursor_id, step_execution_version
        FROM campaigns WHERE id=${campaignId}
      `);
      const row = current.rows[0] as any;
      if (
        (row?.warm_phase !== "warm" && row?.warm_phase !== "normal")
        || Number(row?.step_execution_version) !== expectedStepExecutionVersion
      ) {
        throw new Error("Warm-start planning lost campaign execution ownership");
      }
      return {
        cutoff: new Date(row.warm_engagement_cutoff),
        eligibleCount: Number(row.warm_eligible_count ?? 0),
        clickerCount: Number(row.warm_clicker_count ?? 0),
        cap: Number(row.warm_cap ?? 0),
        phase: row.warm_phase === "warm" ? "warm" : "normal",
        cursorId: row.warm_cursor_id ?? null,
      };
    }
    return { cutoff, eligibleCount, clickerCount, cap, phase, cursorId: null };
  });
}

export async function getCampaignWarmRecipientsCursor(
  campaignId: string,
  limit: number,
  afterId?: string,
): Promise<Subscriber[]> {
  const result = await db.execute(sql`
    SELECT s.*
    FROM campaign_warm_recipients wr
    JOIN subscribers s ON s.id=wr.subscriber_id
    WHERE wr.campaign_id=${campaignId}
      AND (${afterId ?? null}::text IS NULL OR s.id > ${afterId ?? null})
      AND NOT ('BCK'=ANY(s.tags))
      AND (s.suppressed_until IS NULL OR s.suppressed_until < NOW())
      AND ${sql.raw(notInAcquisitionPoolForAlias("s"))}
    ORDER BY s.id
    LIMIT ${limit}
  `);
  return result.rows as Subscriber[];
}

export async function checkpointCampaignWarmStart(
  campaignId: string,
  cursorId: string | null,
  phase: "warm" | "normal",
  expectedStepExecutionVersion: number,
  stepProcessedCount?: number,
): Promise<boolean> {
  if (phase === "warm") {
    if (!cursorId) return false;
    const result = await db.execute(sql`
      UPDATE campaigns SET
        warm_cursor_id=${cursorId}
        ${stepProcessedCount !== undefined ? sql`,
          step_processed_count = CASE
            WHEN warm_cursor_id IS NULL OR warm_cursor_id < ${cursorId}
              THEN ${stepProcessedCount}
            ELSE GREATEST(step_processed_count, ${stepProcessedCount})
          END
        ` : sql``}
      WHERE id=${campaignId}
        AND status='sending' AND warm_phase='warm'
        AND step_execution_version=${expectedStepExecutionVersion}
        AND (warm_cursor_id IS NULL OR warm_cursor_id <= ${cursorId})
      RETURNING id
    `);
    return result.rows.length > 0;
  } else {
    const result = await db.execute(sql`
      UPDATE campaigns SET warm_phase='normal'
        ${stepProcessedCount !== undefined ? sql`, step_processed_count=${stepProcessedCount}` : sql``}
      WHERE id=${campaignId}
        AND status='sending' AND warm_phase='warm'
        AND step_execution_version=${expectedStepExecutionVersion}
        AND warm_cursor_id IS NOT DISTINCT FROM ${cursorId}
      RETURNING id
    `);
    return result.rows.length > 0;
  }
}

export async function markCampaignWarmAudienceExhausted(
  campaignId: string,
  expectedStepExecutionVersion: number,
  stepProcessedCount: number,
  stepCursorId: string | null,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE campaigns
    SET warm_audience_exhausted_at=COALESCE(warm_audience_exhausted_at, NOW()),
        step_processed_count=${stepProcessedCount},
        step_cursor_id=${stepCursorId}
    WHERE id=${campaignId}
      AND status='sending'
      AND warm_phase='normal'
      AND step_execution_version=${expectedStepExecutionVersion}
      AND step_cursor_id IS NOT DISTINCT FROM ${stepCursorId}
    RETURNING id
  `);
  return result.rows.length > 0;
}

export async function countSubscribersForRules(rules: any[]): Promise<number> {
  const normalized = normalizeRules(rules);
  if (!normalized) return 0;

  const whereCondition = compileSegmentRules(normalized);
  const [{ count }] = await db.select({ count: sql<number>`count(*)` })
    .from(subscribers)
    .where(and(not(sql`'BCK' = ANY(${subscribers.tags})`), notInAcquisitionPool, whereCondition));

  return Number(count);
}

export async function previewSegmentRules(rules: SegmentRulesV2, sampleLimit: number = 10, exclusionHashes: string[] = []): Promise<{ count: number; sample: Subscriber[] }> {
  const normalized = normalizeRules(rules);
  if (!normalized) return { count: 0, sample: [] };

  const whereCondition = compileSegmentRules(normalized);
  const condition = and(
    not(sql`'BCK' = ANY(${subscribers.tags})`),
    sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
    notInAcquisitionPool,
    whereCondition,
    notInHashArray(exclusionHashes),
  );

  const [{ count }, sample] = await Promise.all([
    db.select({ count: sql<number>`count(*)` }).from(subscribers).where(condition).then(r => r[0]),
    db.select().from(subscribers).where(condition).limit(sampleLimit),
  ]);

  return { count: Number(count), sample };
}

export async function duplicateSegment(id: string): Promise<Segment | undefined> {
  const original = await getSegment(id);
  if (!original) return undefined;
  return createSegment({
    name: `${original.name} (Copy)`,
    description: original.description,
    rules: original.rules as any,
  });
}

export async function getSegments(): Promise<Segment[]> {
  return db.select().from(segments).orderBy(desc(segments.createdAt));
}

export async function getSegmentExclusionHashCount(id: string): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` })
    .from(segmentExclusionHashes)
    .where(eq(segmentExclusionHashes.segmentId, id));
  return Number(row?.count ?? 0);
}

export async function getSegmentExclusionHashCounts(ids: string[]): Promise<Record<string, number>> {
  if (ids.length === 0) return {};
  const rows = await db.select({
    segmentId: segmentExclusionHashes.segmentId,
    count: sql<number>`count(*)::int`,
  })
    .from(segmentExclusionHashes)
    .where(inArray(segmentExclusionHashes.segmentId, ids))
    .groupBy(segmentExclusionHashes.segmentId);
  return Object.fromEntries(rows.map((row) => [row.segmentId, Number(row.count)]));
}

export async function getSegmentsPaginated(opts: {
  page: number;
  limit: number;
  search?: string;
}): Promise<{ segments: Segment[]; total: number }> {
  const { page, limit, search } = opts;
  const conditions = search
    ? [sql`${segments.name} ILIKE ${"%" + search + "%"}`]
    : [];
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [countResult] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(segments)
    .where(whereClause);
  const total = countResult?.count ?? 0;

  const rows = await db
    .select()
    .from(segments)
    .where(whereClause)
    .orderBy(desc(segments.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);

  return { segments: rows, total };
}

export async function getSegment(id: string): Promise<Segment | undefined> {
  const [segment] = await db.select().from(segments).where(eq(segments.id, id));
  return segment;
}

/**
 * Bulk existence/lookup for segment IDs in a single round-trip.
 * Used by POST /api/campaigns to validate `segmentId` + `excludeSegmentId`
 * with one pool checkout instead of two — keeps us under the per-request
 * lease cap (Task #148).
 */
export async function getSegmentsByIds(ids: string[]): Promise<Segment[]> {
  if (ids.length === 0) return [];
  return db.select().from(segments).where(inArray(segments.id, ids));
}

export async function createSegment(data: InsertSegment): Promise<Segment> {
  const [segment] = await db.insert(segments).values(data).returning();
  return segment;
}

export async function createSegmentWithExclusions(
  data: InsertSegment,
  hashes: string[],
): Promise<{
  segment: Segment;
  exclusionHashCount: number;
  matchedExclusionCount: number;
  finalSegmentCount: number;
}> {
  return db.transaction(async (tx) => {
    const [segment] = await tx.insert(segments).values(data).returning();
    for (let i = 0; i < hashes.length; i += 5_000) {
      const batch = hashes.slice(i, i + 5_000);
      // Keep the query AST and parameter count bounded for near-limit imports.
      // Expanding 5,000 value objects makes Drizzle recursively merge tens of
      // thousands of SQL nodes and can overflow the JS call stack.
      await tx.execute(sql`
        INSERT INTO segment_exclusion_hashes (segment_id, email_hash)
        SELECT ${segment.id}, unnest(${sql.param(batch)}::text[])
        ON CONFLICT DO NOTHING
      `);
    }

    const normalized = normalizeRules(segment.rules);
    if (!normalized) {
      return {
        segment,
        exclusionHashCount: hashes.length,
        matchedExclusionCount: 0,
        finalSegmentCount: 0,
      };
    }
    const base = and(
      not(sql`'BCK' = ANY(${subscribers.tags})`),
      sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
      notInAcquisitionPool,
      compileSegmentRules(normalized),
    );
    const [counts] = await tx.select({
      baseCount: sql<number>`count(*)::int`,
      matchedCount: sql<number>`count(*) FILTER (
        WHERE EXISTS (
          SELECT 1 FROM segment_exclusion_hashes seh
          WHERE seh.segment_id = ${segment.id}
            AND seh.email_hash = ${subscriberEmailSha256}
        )
      )::int`,
    }).from(subscribers).where(base);
    const baseCount = Number(counts?.baseCount ?? 0);
    const matchedExclusionCount = Number(counts?.matchedCount ?? 0);
    const finalSegmentCount = baseCount - matchedExclusionCount;
    const [publishedSegment] = await tx.update(segments)
      .set({ cachedCount: finalSegmentCount })
      .where(eq(segments.id, segment.id))
      .returning();
    return {
      segment: publishedSegment,
      exclusionHashCount: hashes.length,
      matchedExclusionCount,
      finalSegmentCount,
    };
  });
}

export async function replaceSegmentExclusions(
  id: string,
  hashes: string[],
): Promise<{
  segment: Segment;
  exclusionHashCount: number;
  matchedExclusionCount: number;
  finalSegmentCount: number;
} | undefined> {
  const result = await db.transaction(async (tx) => {
    const [segment] = await tx.select().from(segments).where(eq(segments.id, id)).for("update");
    if (!segment) return undefined;

    await tx.delete(segmentExclusionHashes).where(eq(segmentExclusionHashes.segmentId, id));
    for (let i = 0; i < hashes.length; i += 5_000) {
      const batch = hashes.slice(i, i + 5_000);
      await tx.execute(sql`
        INSERT INTO segment_exclusion_hashes (segment_id, email_hash)
        SELECT ${id}, unnest(${sql.param(batch)}::text[])
        ON CONFLICT DO NOTHING
      `);
    }

    const normalized = normalizeRules(segment.rules);
    let matchedExclusionCount = 0;
    let finalSegmentCount = 0;
    if (normalized) {
      const base = and(
        not(sql`'BCK' = ANY(${subscribers.tags})`),
        sql`(suppressed_until IS NULL OR suppressed_until < NOW())`,
        notInAcquisitionPool,
        compileSegmentRules(normalized),
      );
      const [counts] = await tx.select({
        baseCount: sql<number>`count(*)::int`,
        matchedCount: sql<number>`count(*) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM segment_exclusion_hashes seh
            WHERE seh.segment_id = ${id}
              AND seh.email_hash = ${subscriberEmailSha256}
          )
        )::int`,
      }).from(subscribers).where(base);
      const baseCount = Number(counts?.baseCount ?? 0);
      matchedExclusionCount = Number(counts?.matchedCount ?? 0);
      finalSegmentCount = baseCount - matchedExclusionCount;
    }

    const [updatedSegment] = await tx.update(segments)
      .set({
        cachedCount: finalSegmentCount,
        exclusionVersion: sql`${segments.exclusionVersion} + 1`,
      })
      .where(eq(segments.id, id))
      .returning();
    return {
      segment: updatedSegment,
      exclusionHashCount: hashes.length,
      matchedExclusionCount,
      finalSegmentCount,
    };
  });

  if (result) {
    for (const key of segmentCountCache.keys()) {
      if (key.startsWith(`${id}:v`)) segmentCountCache.delete(key);
    }
    await redisDeleteSegmentCount(id);
  }
  return result;
}

export async function updateSegment(id: string, data: Partial<InsertSegment>): Promise<Segment | undefined> {
  const [segment] = await db.update(segments)
    .set({
      ...data,
      ...(data.rules !== undefined
        ? {
            cachedCount: null,
            exclusionVersion: sql`${segments.exclusionVersion} + 1`,
          }
        : {}),
    })
    .where(eq(segments.id, id)).returning();
  if (segment && data.rules !== undefined) {
    for (const key of segmentCountCache.keys()) {
      if (key.startsWith(`${id}:v`)) segmentCountCache.delete(key);
    }
    await redisDeleteSegmentCount(id);
  }
  return segment;
}

export async function deleteSegment(id: string): Promise<void> {
  await db.delete(segments).where(eq(segments.id, id));
}

export async function getSegmentSubscriberCountCached(segmentId: string): Promise<number> {
  const [versionRow] = await db.select({ exclusionVersion: segments.exclusionVersion })
    .from(segments)
    .where(eq(segments.id, segmentId));
  if (!versionRow) return 0;
  const exclusionVersion = versionRow.exclusionVersion;
  const cacheKey = segmentCountCacheKey(segmentId, exclusionVersion);
  if (isRedisConfigured) {
    const fromRedis = await redisGetSegmentCount(segmentId, exclusionVersion);
    if (fromRedis !== null) return fromRedis;
    const count = await countSubscribersForSegment(segmentId);
    await redisSetSegmentCount(segmentId, exclusionVersion, count);
    await persistSegmentCachedCount(segmentId, exclusionVersion, count);
    return count;
  }
  const cached = segmentCountCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < SEGMENT_COUNT_CACHE_TTL) {
    return cached.count;
  }
  const count = await countSubscribersForSegment(segmentId);
  segmentCountCache.set(cacheKey, { count, timestamp: Date.now() });
  await persistSegmentCachedCount(segmentId, exclusionVersion, count);
  return count;
}

async function persistSegmentCachedCount(segmentId: string, exclusionVersion: number, count: number): Promise<void> {
  try {
    await db.update(segments)
      .set({ cachedCount: count })
      .where(and(
        eq(segments.id, segmentId),
        eq(segments.exclusionVersion, exclusionVersion),
      ));
  } catch (err: any) {
    logger.warn(`[SEGMENT] Failed to persist cachedCount for ${segmentId}: ${err.message}`);
  }
}

export async function invalidateSegmentCountCache(segmentId?: string): Promise<void> {
  if (segmentId) {
    for (const key of segmentCountCache.keys()) {
      if (key.startsWith(`${segmentId}:v`)) segmentCountCache.delete(key);
    }
  } else {
    segmentCountCache.clear();
  }
  await redisDeleteSegmentCount(segmentId);
  try {
    if (segmentId) {
      await db.update(segments).set({ cachedCount: null }).where(eq(segments.id, segmentId));
    } else {
      await db.update(segments).set({ cachedCount: null });
    }
  } catch (err: any) {
    logger.warn(`[SEGMENT] Failed to clear cachedCount: ${err.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════
// DATABASE INDEX MANAGEMENT
// ═══════════════════════════════════════════════════════════════

export async function dropSubscriberGinIndexes(): Promise<void> {
  logger.info('Dropping GIN indexes for large import optimization');
  await db.execute(sql`DROP INDEX IF EXISTS tags_gin_idx`);
  await db.execute(sql`DROP INDEX IF EXISTS refs_gin_idx`);
  logger.info('GIN indexes dropped');
}

export async function recreateSubscriberGinIndexes(): Promise<void> {
  logger.info('Recreating GIN indexes after import');
  try {
    await db.execute(sql`CREATE INDEX CONCURRENTLY IF NOT EXISTS tags_gin_idx ON subscribers USING gin (tags)`);
  } catch {
    await db.execute(sql`CREATE INDEX IF NOT EXISTS tags_gin_idx ON subscribers USING gin (tags)`);
  }
  try {
    await db.execute(sql`CREATE INDEX CONCURRENTLY IF NOT EXISTS refs_gin_idx ON subscribers USING gin (refs)`);
  } catch {
    await db.execute(sql`CREATE INDEX IF NOT EXISTS refs_gin_idx ON subscribers USING gin (refs)`);
  }
  logger.info('GIN indexes recreated');
}

export async function areGinIndexesPresent(): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT COUNT(*) as count FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'subscribers' AND indexname = 'tags_gin_idx'
  `);
  return parseInt((result.rows[0] as any)?.count || '0', 10) >= 1;
}

export async function ensureTrigramIndex(): Promise<void> {
  if (await indexExistsAndValid("email_trgm_idx")) {
    logger.info("[TRIGRAM] email_trgm_idx already exists — skipping");
    return;
  }
  await withAdvisoryLock(
    LOCK_KEYS.TRIGRAM_INDEX,
    "TRIGRAM",
    async (_lockClient) => {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
      await pool.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS email_trgm_idx ON subscribers USING gin (email gin_trgm_ops)`);
    },
  );
}

export async function ensureSegmentNameTrigramIndex(): Promise<LockResult | "exists"> {
  if (await indexExistsAndValid("segment_name_trgm_idx")) {
    logger.info("[TRIGRAM] segment_name_trgm_idx already exists — skipping");
    return "exists";
  }
  const result = await withAdvisoryLock(
    LOCK_KEYS.SEGMENT_NAME_TRGM,
    "SEGMENT_NAME_TRGM",
    async (_lockClient) => {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
      await pool.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS segment_name_trgm_idx ON segments USING gin (name gin_trgm_ops)`);
    },
  );
  if (result === "ran") {
    logger.info("[TRIGRAM] segment_name_trgm_idx created successfully");

  } else if (result === "skipped") {
    logger.info("[TRIGRAM] segment_name_trgm_idx creation skipped — another process is handling it");
  } else {
    logger.warn("[TRIGRAM] segment_name_trgm_idx creation encountered an error during advisory lock");
  }
  return result;
}

export async function ensureSegmentNameLowerIndex(): Promise<LockResult | "exists"> {
  if (await indexExistsAndValid("segment_name_lower_idx")) {
    logger.info("[INDEX] segment_name_lower_idx already exists — skipping");
    return "exists";
  }
  const result = await withAdvisoryLock(
    LOCK_KEYS.SEGMENT_NAME_LOWER,
    "SEGMENT_NAME_LOWER",
    async (_lockClient) => {
      await pool.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS segment_name_lower_idx ON segments (lower(name) text_pattern_ops)`);
    },
  );
  if (result === "ran") {
    logger.info("[INDEX] segment_name_lower_idx created successfully");
  } else if (result === "skipped") {
    logger.info("[INDEX] segment_name_lower_idx creation skipped — another process is handling it");
  } else {
    logger.warn("[INDEX] segment_name_lower_idx creation encountered an error during advisory lock");
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════
// TAG OPERATIONS
// ═══════════════════════════════════════════════════════════════

export async function enqueueTagOperation(
  subscriberId: string,
  tagValue: string,
  eventType: "open" | "click" | "unsubscribe",
  campaignId?: string
): Promise<void> {
  await db.insert(pendingTagOperations).values({
    subscriberId,
    tagType: "tags",
    tagValue,
    eventType,
    campaignId,
    status: "pending",
  });
}

export async function claimPendingTagOperations(limit: number = 100): Promise<Array<{
  id: string; subscriberId: string; tagValue: string; eventType: string; retryCount: number;
}>> {
  const result = await db.execute(sql`
    UPDATE pending_tag_operations
    SET status = 'processing'
    WHERE id IN (
      SELECT id FROM pending_tag_operations
      WHERE status = 'pending'
        AND (next_retry_at IS NULL OR next_retry_at <= NOW())
      ORDER BY created_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, subscriber_id, tag_value, event_type, retry_count
  `);

  return result.rows.map((row: any) => ({
    id: row.id,
    subscriberId: row.subscriber_id,
    tagValue: row.tag_value,
    eventType: row.event_type,
    retryCount: Number(row.retry_count),
  }));
}

export async function completeTagOperation(operationId: string): Promise<void> {
  await db.update(pendingTagOperations)
    .set({ status: "completed", processedAt: new Date() })
    .where(eq(pendingTagOperations.id, operationId));
}

export async function failTagOperation(operationId: string, error: string): Promise<void> {
  await db.execute(sql`
    UPDATE pending_tag_operations
    SET
      status = CASE WHEN retry_count >= max_retries - 1 THEN 'failed' ELSE 'pending' END,
      retry_count = retry_count + 1,
      last_error = ${error},
      next_retry_at = CASE
        WHEN retry_count >= max_retries - 1 THEN NULL
        ELSE NOW() + (POWER(2, retry_count) * INTERVAL '1 second')
      END
    WHERE id = ${operationId}
  `);
}

export async function getTagQueueStats(): Promise<{ pending: number; processing: number; completed: number; failed: number }> {
  const result = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE status = 'pending') as pending,
      COUNT(*) FILTER (WHERE status = 'processing') as processing,
      COUNT(*) FILTER (WHERE status = 'completed') as completed,
      COUNT(*) FILTER (WHERE status = 'failed') as failed
    FROM pending_tag_operations
  `);
  const row = result.rows[0] as any;
  return {
    pending: Number(row?.pending || 0),
    processing: Number(row?.processing || 0),
    completed: Number(row?.completed || 0),
    failed: Number(row?.failed || 0),
  };
}

export async function cleanupCompletedTagOperations(olderThanDays: number = 7): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);
  const result = await db.delete(pendingTagOperations)
    .where(and(
      eq(pendingTagOperations.status, "completed"),
      sql`${pendingTagOperations.processedAt} < ${cutoffDate}`
    ));
  return result.rowCount || 0;
}

export async function addTagToSubscriber(subscriberId: string, tagValue: string): Promise<boolean> {
  await db.execute(sql`
    UPDATE subscribers
    SET tags = array_append(array_remove(tags, ${tagValue}), ${tagValue})
    WHERE id = ${subscriberId} AND NOT (${tagValue} = ANY(tags))
    RETURNING id
  `);
  return true;
}

export async function bulkAddTagToSubscribers(subscriberIds: string[], tagValue: string): Promise<number> {
  if (subscriberIds.length === 0) return 0;
  const result = await pool.query(
    `UPDATE subscribers
     SET tags = array_append(array_remove(tags, $1), $1)
     WHERE id = ANY($2::text[]) AND NOT ($1 = ANY(tags))`,
    [tagValue, subscriberIds]
  );
  return result.rowCount || 0;
}

export async function bulkAddTags(subscriberIds: string[], tags: string[]): Promise<void> {
  if (subscriberIds.length === 0 || tags.length === 0) return;
  for (const tag of tags) {
    await bulkAddTagToSubscribers(subscriberIds, tag);
  }
}
