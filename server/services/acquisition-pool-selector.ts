import type { Pool, PoolClient } from "pg";
import { pool } from "../db";
import { logger } from "../logger";
import { BOT_OPENER_IPS, COMPLAINT_IP, COMPLAINT_IPS } from "../config/suppression";
import { extractCampaignBrand } from "./tag-suggestions";
import {
  ACQUISITION_POOL_DEFAULTS,
  type AcquisitionPoolSimulationResult,
  type CampaignAcquisitionPoolSummary,
} from "@shared/acquisition-pool";
import type { Subscriber } from "@shared/schema";

const BOT_IP_SET = new Set<string>([...BOT_OPENER_IPS, ...COMPLAINT_IPS]);

export interface ResolvedCampaignBrand {
  brandKey: string | null;
  brandRef: string | null;
}

/**
 * Extracts a canonical brand key for the max-1-send-per-brand pool rule, plus
 * the exact brand ref (when derived from C<ref>/O<ref>/U<ref>) to attach to
 * `subscribers.refs` on click qualification.
 */
export function resolveCampaignBrandKey(input: {
  clickTag?: string | null;
  openTag?: string | null;
  unsubscribeTag?: string | null;
  name?: string | null;
}): ResolvedCampaignBrand {
  for (const raw of [input.clickTag, input.openTag, input.unsubscribeTag]) {
    if (!raw || typeof raw !== "string") continue;
    const trimmed = raw.trim();
    const match = /^[COU]([A-Za-z0-9]{2,})$/.exec(trimmed);
    if (match) {
      const ref = match[1];
      return { brandKey: ref, brandRef: ref };
    }
  }
  if (input.name) {
    const extracted = extractCampaignBrand(input.name);
    if (extracted?.label) {
      return { brandKey: `brand:${extracted.label.trim().toLowerCase()}`, brandRef: null };
    }
  }
  return { brandKey: null, brandRef: null };
}

export function computeAcquisitionPoolTargetCount(mainAudienceCount: number, percent: number): number {
  if (!Number.isFinite(mainAudienceCount) || mainAudienceCount <= 0) return 0;
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return Math.max(1, Math.round((mainAudienceCount * percent) / 100));
}

export function isBotOrComplaintIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  return BOT_IP_SET.has(ip.trim());
}

/**
 * Lazily expires pool members who have reached their attempt cap (5 non-opener,
 * 10 opener), their 60-day window from first send, or were marked BCK/DEL on
 * their canonical subscriber row. Also cancels any pending reservations.
 */
export async function expireExhaustedAcquisitionPoolMembers(
  client: PoolClient | Pool,
  schemaPrefix = "",
): Promise<{ exhaustedCount: number; excludedCount: number }> {
  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const { maxAttemptsNonOpener, maxAttemptsOpener, windowDaysFromFirstSend } = ACQUISITION_POOL_DEFAULTS;

  const excludedRes = await client.query<{ subscriber_id: string }>(
    `
      WITH to_exclude AS (
        SELECT apm.subscriber_id,
               CASE
                 WHEN COALESCE('DEL' = ANY(s.refs), false) THEN 'del_marked'
                 ELSE 'blocked'
               END AS reason
        FROM ${qual}acquisition_pool_members apm
        JOIN ${qual}subscribers s ON s.id = apm.subscriber_id
        WHERE apm.status IN ('pending', 'active')
          AND (
            COALESCE('BCK' = ANY(s.tags), false)
            OR COALESCE('DEL' = ANY(s.refs), false)
          )
      ),
      upd AS (
        UPDATE ${qual}acquisition_pool_members apm
        SET status = 'excluded',
            exited_at = NOW(),
            exit_reason = te.reason,
            updated_at = NOW()
        FROM to_exclude te
        WHERE apm.subscriber_id = te.subscriber_id
          AND apm.status IN ('pending', 'active')
        RETURNING apm.subscriber_id
      ),
      cancel_sends AS (
        UPDATE ${qual}acquisition_pool_sends ps
        SET status = 'cancelled'
        FROM upd
        WHERE ps.subscriber_id = upd.subscriber_id
          AND ps.status = 'reserved'
      )
      SELECT subscriber_id FROM upd
    `,
  );

  const exhaustedRes = await client.query<{ subscriber_id: string }>(
    `
      WITH to_exhaust AS (
        SELECT apm.subscriber_id,
               CASE
                 WHEN (apm.is_opener = false AND apm.sends_count >= $1)
                   OR (apm.is_opener = true AND apm.sends_count >= $2)
                 THEN 'exhausted_attempts'
                 ELSE 'exhausted_window'
               END AS reason
        FROM ${qual}acquisition_pool_members apm
        WHERE apm.status IN ('pending', 'active')
          AND (
            (apm.is_opener = false AND apm.sends_count >= $1)
            OR (apm.is_opener = true AND apm.sends_count >= $2)
            OR (
              apm.first_sent_at IS NOT NULL
              AND apm.first_sent_at <= NOW() - make_interval(days => $3)
            )
          )
      ),
      upd AS (
        UPDATE ${qual}acquisition_pool_members apm
        SET status = 'exhausted',
            exited_at = NOW(),
            exit_reason = te.reason,
            updated_at = NOW()
        FROM to_exhaust te
        WHERE apm.subscriber_id = te.subscriber_id
          AND apm.status IN ('pending', 'active')
        RETURNING apm.subscriber_id
      ),
      cancel_sends AS (
        UPDATE ${qual}acquisition_pool_sends ps
        SET status = 'cancelled'
        FROM upd
        WHERE ps.subscriber_id = upd.subscriber_id
          AND ps.status = 'reserved'
      )
      SELECT subscriber_id FROM upd
    `,
    [maxAttemptsNonOpener, maxAttemptsOpener, windowDaysFromFirstSend],
  );

  return {
    exhaustedCount: exhaustedRes.rowCount ?? 0,
    excludedCount: excludedRes.rowCount ?? 0,
  };
}

/**
 * Pure read-only dry-run simulation of acquisition pool selection for a
 * campaign. Never writes or reserves anything.
 */
export async function simulateAcquisitionPoolSelection(
  input: {
    mainAudienceCount: number;
    percent: number;
    brandKey: string | null;
    campaignId?: string | null;
  },
  queryable: Pool | PoolClient = pool,
  schemaPrefix = "",
): Promise<AcquisitionPoolSimulationResult> {
  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const targetCount = computeAcquisitionPoolTargetCount(input.mainAudienceCount, input.percent);
  const {
    maxAttemptsNonOpener,
    maxAttemptsOpener,
    windowDaysFromFirstSend,
    minGapHours,
    rollingWeekDays,
    maxSendsPerRollingWeek,
  } = ACQUISITION_POOL_DEFAULTS;

  const evalRes = await queryable.query<{
    source_id: string;
    source_name: string;
    eligible_count: number;
    selected_count: number;
    paused_source: number;
    cooldown_72h: number;
    weekly_cap: number;
    brand_already_sent: number;
    attempts_exhausted: number;
    window_expired: number;
    suppressed_or_blocked: number;
  }>(
    `
      WITH evaluated AS (
        SELECT
          apm.subscriber_id,
          apm.source_id,
          src.name AS source_name,
          apm.last_sent_at,
          apm.sends_count,
          apm.created_at,
          (src.status <> 'active') AS is_paused_source,
          (
            COALESCE('BCK' = ANY(sub.tags), false)
            OR COALESCE('DEL' = ANY(sub.refs), false)
            OR (sub.suppressed_until IS NOT NULL AND sub.suppressed_until >= NOW())
          ) AS is_suppressed_or_blocked,
          (
            (apm.is_opener = false AND apm.sends_count >= $1)
            OR (apm.is_opener = true AND apm.sends_count >= $2)
          ) AS is_attempts_exhausted,
          (
            apm.first_sent_at IS NOT NULL
            AND apm.first_sent_at <= NOW() - make_interval(days => $3)
          ) AS is_window_expired,
          (
            (apm.last_sent_at IS NOT NULL AND apm.last_sent_at > NOW() - make_interval(hours => $4))
            OR EXISTS (
              SELECT 1 FROM ${qual}acquisition_pool_sends ps
              WHERE ps.subscriber_id = apm.subscriber_id
                AND ps.status IN ('reserved', 'sent')
                AND ps.reserved_at > NOW() - make_interval(hours => $4)
            )
          ) AS is_cooldown_72h,
          (
            (
              SELECT COUNT(*) FROM ${qual}acquisition_pool_sends ps
              WHERE ps.subscriber_id = apm.subscriber_id
                AND ps.status IN ('reserved', 'sent')
                AND ps.reserved_at > NOW() - make_interval(days => $5)
            ) >= $6
          ) AS is_weekly_cap,
          (
            $7::text IS NOT NULL AND EXISTS (
              SELECT 1 FROM ${qual}acquisition_pool_sends ps
              WHERE ps.subscriber_id = apm.subscriber_id
                AND ps.brand_ref = $7::text
                AND ps.status IN ('reserved', 'sent')
            )
          ) AS is_brand_already_sent,
          (
            $8::text IS NOT NULL AND EXISTS (
              SELECT 1 FROM ${qual}acquisition_pool_sends ps
              WHERE ps.campaign_id = $8::text
                AND ps.subscriber_id = apm.subscriber_id
            )
          ) AS is_already_in_campaign
        FROM ${qual}acquisition_pool_members apm
        JOIN ${qual}acquisition_pool_sources src ON src.id = apm.source_id
        JOIN ${qual}subscribers sub ON sub.id = apm.subscriber_id
        WHERE apm.status IN ('pending', 'active')
      ),
      classified AS (
        SELECT
          *,
          (
            NOT is_paused_source
            AND NOT is_suppressed_or_blocked
            AND NOT is_attempts_exhausted
            AND NOT is_window_expired
            AND NOT is_cooldown_72h
            AND NOT is_weekly_cap
            AND NOT is_brand_already_sent
            AND NOT is_already_in_campaign
          ) AS is_eligible
        FROM evaluated
      ),
      ranked AS (
        SELECT
          *,
          CASE
            WHEN is_eligible THEN ROW_NUMBER() OVER (
              PARTITION BY is_eligible
              ORDER BY last_sent_at ASC NULLS FIRST, sends_count ASC, created_at ASC, subscriber_id ASC
            )
            ELSE NULL
          END AS pick_rank
        FROM classified
      )
      SELECT
        source_id,
        source_name,
        COUNT(*) FILTER (WHERE is_eligible)::int AS eligible_count,
        COUNT(*) FILTER (WHERE is_eligible AND pick_rank <= $9)::int AS selected_count,
        COUNT(*) FILTER (WHERE is_paused_source)::int AS paused_source,
        COUNT(*) FILTER (WHERE NOT is_paused_source AND is_suppressed_or_blocked)::int AS suppressed_or_blocked,
        COUNT(*) FILTER (WHERE NOT is_paused_source AND NOT is_suppressed_or_blocked AND is_attempts_exhausted)::int AS attempts_exhausted,
        COUNT(*) FILTER (WHERE NOT is_paused_source AND NOT is_suppressed_or_blocked AND NOT is_attempts_exhausted AND is_window_expired)::int AS window_expired,
        COUNT(*) FILTER (WHERE NOT is_paused_source AND NOT is_suppressed_or_blocked AND NOT is_attempts_exhausted AND NOT is_window_expired AND is_cooldown_72h)::int AS cooldown_72h,
        COUNT(*) FILTER (WHERE NOT is_paused_source AND NOT is_suppressed_or_blocked AND NOT is_attempts_exhausted AND NOT is_window_expired AND NOT is_cooldown_72h AND is_weekly_cap)::int AS weekly_cap,
        COUNT(*) FILTER (WHERE NOT is_paused_source AND NOT is_suppressed_or_blocked AND NOT is_attempts_exhausted AND NOT is_window_expired AND NOT is_cooldown_72h AND NOT is_weekly_cap AND is_brand_already_sent)::int AS brand_already_sent
      FROM ranked
      GROUP BY source_id, source_name
      ORDER BY selected_count DESC, eligible_count DESC, source_name ASC
    `,
    [
      maxAttemptsNonOpener,
      maxAttemptsOpener,
      windowDaysFromFirstSend,
      minGapHours,
      rollingWeekDays,
      maxSendsPerRollingWeek,
      input.brandKey,
      input.campaignId ?? null,
      targetCount,
    ],
  );

  let eligibleCount = 0;
  let selectedCount = 0;
  const exclusionReasons = {
    pausedSource: 0,
    cooldown72h: 0,
    weeklyCap2in7d: 0,
    brandAlreadySent: 0,
    attemptsExhausted: 0,
    window60dExpired: 0,
    suppressedOrBlocked: 0,
  };

  const bySource = evalRes.rows.map((r) => {
    const elig = Number(r.eligible_count ?? 0);
    const sel = Number(r.selected_count ?? 0);
    eligibleCount += elig;
    selectedCount += sel;
    exclusionReasons.pausedSource += Number(r.paused_source ?? 0);
    exclusionReasons.cooldown72h += Number(r.cooldown_72h ?? 0);
    exclusionReasons.weeklyCap2in7d += Number(r.weekly_cap ?? 0);
    exclusionReasons.brandAlreadySent += Number(r.brand_already_sent ?? 0);
    exclusionReasons.attemptsExhausted += Number(r.attempts_exhausted ?? 0);
    exclusionReasons.window60dExpired += Number(r.window_expired ?? 0);
    exclusionReasons.suppressedOrBlocked += Number(r.suppressed_or_blocked ?? 0);
    return {
      sourceId: r.source_id,
      sourceName: r.source_name,
      eligibleCount: elig,
      selectedCount: sel,
    };
  });

  return {
    mainAudienceCount: input.mainAudienceCount,
    percent: input.percent,
    targetCount,
    brandKey: input.brandKey,
    eligibleCount,
    selectedCount,
    bySource: bySource.filter((s) => s.eligibleCount > 0 || s.selectedCount > 0),
    exclusionReasons,
  };
}

/**
 * Atomically reserves a frozen snapshot of eligible acquisition-pool contacts
 * for a campaign. Serialized across concurrent campaigns via a transaction-
 * scoped advisory lock (PgBouncer transaction-pooling safe). Idempotent on
 * retries/restarts: if rows already exist for `campaignId`, returns the
 * existing reservation count without adding more.
 */
export async function reserveAcquisitionPoolForCampaign(
  input: {
    campaignId: string;
    mainAudienceCount: number;
    percent: number;
    brandKey: string | null;
  },
  customPool: Pool = pool,
  schemaPrefix = "",
): Promise<{ reservedCount: number; alreadyReserved: boolean }> {
  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const targetCount = computeAcquisitionPoolTargetCount(input.mainAudienceCount, input.percent);
  const {
    maxAttemptsNonOpener,
    maxAttemptsOpener,
    windowDaysFromFirstSend,
    minGapHours,
    rollingWeekDays,
    maxSendsPerRollingWeek,
  } = ACQUISITION_POOL_DEFAULTS;

  const client = await customPool.connect();
  try {
    await client.query("BEGIN");
    // Transaction-scoped lock serializes concurrent campaign reservations so
    // two parallel campaigns can never claim the same pool contact.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('acquisition_pool_reserve:' || $1))`, [
      schemaPrefix || "public",
    ]);

    const existingRes = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${qual}acquisition_pool_sends WHERE campaign_id = $1`,
      [input.campaignId],
    );
    const existingCount = Number(existingRes.rows[0]?.count ?? 0);
    if (existingCount > 0) {
      await client.query("COMMIT");
      return { reservedCount: existingCount, alreadyReserved: true };
    }

    await expireExhaustedAcquisitionPoolMembers(client, schemaPrefix);

    if (targetCount <= 0) {
      await client.query(
        `
          UPDATE ${qual}campaigns
          SET acquisition_pool_reserved_count = 0,
              acquisition_pool_phase = 'done'
          WHERE id = $1
        `,
        [input.campaignId],
      );
      await client.query("COMMIT");
      return { reservedCount: 0, alreadyReserved: false };
    }

    const insertRes = await client.query<{ count: number }>(
      `
        WITH candidates AS (
          SELECT apm.subscriber_id, apm.source_id
          FROM ${qual}acquisition_pool_members apm
          JOIN ${qual}acquisition_pool_sources src ON src.id = apm.source_id
          JOIN ${qual}subscribers sub ON sub.id = apm.subscriber_id
          WHERE src.status = 'active'
            AND apm.status IN ('pending', 'active')
            AND NOT COALESCE('BCK' = ANY(sub.tags), false)
            AND NOT COALESCE('DEL' = ANY(sub.refs), false)
            AND (sub.suppressed_until IS NULL OR sub.suppressed_until < NOW())
            AND (
              (apm.is_opener = false AND apm.sends_count < $2)
              OR (apm.is_opener = true AND apm.sends_count < $3)
            )
            AND (
              apm.first_sent_at IS NULL
              OR apm.first_sent_at > NOW() - make_interval(days => $4)
            )
            AND (
              apm.last_sent_at IS NULL
              OR apm.last_sent_at <= NOW() - make_interval(hours => $5)
            )
            AND NOT EXISTS (
              SELECT 1 FROM ${qual}acquisition_pool_sends ps
              WHERE ps.subscriber_id = apm.subscriber_id
                AND ps.status IN ('reserved', 'sent')
                AND ps.reserved_at > NOW() - make_interval(hours => $5)
            )
            AND (
              SELECT COUNT(*) FROM ${qual}acquisition_pool_sends ps
              WHERE ps.subscriber_id = apm.subscriber_id
                AND ps.status IN ('reserved', 'sent')
                AND ps.reserved_at > NOW() - make_interval(days => $6)
            ) < $7
            AND (
              $8::text IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM ${qual}acquisition_pool_sends ps
                WHERE ps.subscriber_id = apm.subscriber_id
                  AND ps.brand_ref = $8::text
                  AND ps.status IN ('reserved', 'sent')
              )
            )
          ORDER BY apm.last_sent_at ASC NULLS FIRST, apm.sends_count ASC, apm.created_at ASC, apm.subscriber_id ASC
          LIMIT $9
          FOR UPDATE OF apm SKIP LOCKED
        ),
        inserted AS (
          INSERT INTO ${qual}acquisition_pool_sends (campaign_id, subscriber_id, source_id, brand_ref, status)
          SELECT $1, c.subscriber_id, c.source_id, $8::text, 'reserved'
          FROM candidates c
          ON CONFLICT (campaign_id, subscriber_id) DO NOTHING
          RETURNING subscriber_id
        )
        SELECT COUNT(*)::int AS count FROM inserted
      `,
      [
        input.campaignId,
        maxAttemptsNonOpener,
        maxAttemptsOpener,
        windowDaysFromFirstSend,
        minGapHours,
        rollingWeekDays,
        maxSendsPerRollingWeek,
        input.brandKey,
        targetCount,
      ],
    );

    const reservedCount = Number(insertRes.rows[0]?.count ?? 0);
    const phase = reservedCount > 0 ? "pending" : "done";

    await client.query(
      `
        UPDATE ${qual}campaigns
        SET acquisition_pool_reserved_count = $2,
            acquisition_pool_phase = $3
        WHERE id = $1
      `,
      [input.campaignId, reservedCount, phase],
    );

    await client.query("COMMIT");
    logger.info(
      `[ACQUISITION_POOL] Reserved ${reservedCount}/${targetCount} pool contacts for campaign ${input.campaignId} (brandKey=${input.brandKey ?? "none"})`,
    );
    return { reservedCount, alreadyReserved: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fetches the next ordered batch of reserved acquisition-pool recipients for
 * a campaign. Re-checks live status/suppression so anyone who clicked,
 * unsubscribed, or got blocked after reservation is automatically skipped.
 */
export async function getCampaignAcquisitionPoolRecipientsCursor(
  campaignId: string,
  limit: number,
  afterId?: string,
): Promise<Subscriber[]> {
  const result = await pool.query(
    `
      SELECT s.*
      FROM acquisition_pool_sends aps
      JOIN acquisition_pool_members apm ON apm.subscriber_id = aps.subscriber_id
      JOIN subscribers s ON s.id = aps.subscriber_id
      WHERE aps.campaign_id = $1
        AND aps.status = 'reserved'
        AND apm.status IN ('pending', 'active')
        AND NOT COALESCE('BCK' = ANY(s.tags), false)
        AND NOT COALESCE('DEL' = ANY(s.refs), false)
        AND (s.suppressed_until IS NULL OR s.suppressed_until < NOW())
        AND ($2::text IS NULL OR s.id > $2::text)
      ORDER BY s.id ASC
      LIMIT $3
    `,
    [campaignId, afterId ?? null, limit],
  );
  return result.rows as Subscriber[];
}

export async function checkpointCampaignAcquisitionPool(
  campaignId: string,
  cursorId: string | null,
  phase: "pending" | "done",
): Promise<void> {
  await pool.query(
    `
      UPDATE campaigns
      SET acquisition_pool_cursor_id = $2,
          acquisition_pool_phase = $3
      WHERE id = $1
    `,
    [campaignId, cursorId, phase],
  );
}

/**
 * Updates `acquisition_pool_sends` and `acquisition_pool_members` after SMTP
 * outcomes are finalized for a campaign. Only touches subscribers that actually
 * belong to this campaign's `acquisition_pool_sends` snapshot.
 */
export async function recordAcquisitionPoolSendOutcomes(
  campaignId: string,
  sentSubscriberIds: string[],
  failedSubscriberIds: string[],
  queryable: Pool | PoolClient = pool,
  schemaPrefix = "",
): Promise<void> {
  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const { maxAttemptsNonOpener, maxAttemptsOpener } = ACQUISITION_POOL_DEFAULTS;

  if (sentSubscriberIds.length > 0) {
    await queryable.query(
      `
        WITH flipped AS (
          UPDATE ${qual}acquisition_pool_sends
          SET status = 'sent',
              sent_at = COALESCE(sent_at, NOW())
          WHERE campaign_id = $1
            AND subscriber_id = ANY($2::varchar[])
            AND status = 'reserved'
          RETURNING subscriber_id
        )
        UPDATE ${qual}acquisition_pool_members apm
        SET
          sends_count = apm.sends_count + 1,
          first_sent_at = COALESCE(apm.first_sent_at, NOW()),
          last_sent_at = NOW(),
          status = CASE
            WHEN apm.status IN ('qualified', 'excluded') THEN apm.status
            WHEN (apm.is_opener = false AND apm.sends_count + 1 >= $3)
              OR (apm.is_opener = true AND apm.sends_count + 1 >= $4)
            THEN 'exhausted'
            WHEN apm.status = 'pending' THEN 'active'
            ELSE apm.status
          END,
          exited_at = CASE
            WHEN apm.status IN ('pending', 'active')
              AND (
                (apm.is_opener = false AND apm.sends_count + 1 >= $3)
                OR (apm.is_opener = true AND apm.sends_count + 1 >= $4)
              )
            THEN NOW()
            ELSE apm.exited_at
          END,
          exit_reason = CASE
            WHEN apm.status IN ('pending', 'active')
              AND (
                (apm.is_opener = false AND apm.sends_count + 1 >= $3)
                OR (apm.is_opener = true AND apm.sends_count + 1 >= $4)
              )
            THEN 'exhausted_attempts'
            ELSE apm.exit_reason
          END,
          updated_at = NOW()
        FROM flipped
        WHERE apm.subscriber_id = flipped.subscriber_id
      `,
      [campaignId, sentSubscriberIds, maxAttemptsNonOpener, maxAttemptsOpener],
    );
  }

  if (failedSubscriberIds.length > 0) {
    await queryable.query(
      `
        UPDATE ${qual}acquisition_pool_sends
        SET status = 'failed'
        WHERE campaign_id = $1
          AND subscriber_id = ANY($2::varchar[])
          AND status = 'reserved'
      `,
      [campaignId, failedSubscriberIds],
    );
  }
}

/**
 * Processes open events for acquisition pool members.
 * Opens from known bot/complaint IPs are ignored so they never raise the
 * contact's attempt cap from 5 to 10.
 */
export async function processAcquisitionPoolOpens(
  events: Array<{ campaignId: string; subscriberId: string; ipAddress?: string | null }>,
  queryable: Pool | PoolClient = pool,
  schemaPrefix = "",
): Promise<number> {
  const valid = events.filter((e) => !isBotOrComplaintIp(e.ipAddress));
  if (valid.length === 0) return 0;

  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const campaignIds = valid.map((e) => e.campaignId);
  const subscriberIds = valid.map((e) => e.subscriberId);

  const res = await queryable.query<{ subscriber_id: string }>(
    `
      WITH pairs AS (
        SELECT DISTINCT c_id, s_id
        FROM unnest($1::varchar[], $2::varchar[]) AS t(c_id, s_id)
      ),
      marked_sends AS (
        UPDATE ${qual}acquisition_pool_sends aps
        SET opened_at = COALESCE(aps.opened_at, NOW())
        FROM pairs p
        WHERE aps.campaign_id = p.c_id
          AND aps.subscriber_id = p.s_id
        RETURNING aps.subscriber_id
      ),
      promoted AS (
        UPDATE ${qual}acquisition_pool_members apm
        SET is_opener = true,
            updated_at = NOW()
        FROM marked_sends ms
        WHERE apm.subscriber_id = ms.subscriber_id
          AND apm.status IN ('pending', 'active')
          AND apm.is_opener = false
        RETURNING apm.subscriber_id
      )
      SELECT subscriber_id FROM promoted
    `,
    [campaignIds, subscriberIds],
  );
  return res.rowCount ?? 0;
}

/**
 * Processes click events for acquisition pool members:
 * - Ignores clicks from known bot/complaint IPs AND ignores any subscriber who
 *   has a complaint-IP bot detection in `campaign_stats` (subscriber-level bot
 *   exclusion, matching the rest of Critsend).
 * - Promotes qualifying pool members (`pending` / `active`) to `qualified`,
 *   cancels any other future `reserved` pool sends, and appends the clicked
 *   campaign's brand ref (when available) to `subscribers.refs`.
 */
export async function processAcquisitionPoolClicks(
  events: Array<{
    campaignId: string;
    subscriberId: string;
    ipAddress?: string | null;
    clickTag?: string | null;
  }>,
  queryable: Pool | PoolClient = pool,
  schemaPrefix = "",
): Promise<number> {
  const valid = events.filter((e) => !isBotOrComplaintIp(e.ipAddress));
  if (valid.length === 0) return 0;

  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const campaignIds = valid.map((e) => e.campaignId);
  const subscriberIds = valid.map((e) => e.subscriberId);
  const brandRefs = valid.map((e) => resolveCampaignBrandKey({ clickTag: e.clickTag }).brandRef);

  const res = await queryable.query<{ subscriber_id: string }>(
    `
      WITH raw_pairs AS (
        SELECT DISTINCT ON (s_id) c_id, s_id, b_ref
        FROM unnest($1::varchar[], $2::varchar[], $3::varchar[]) AS t(c_id, s_id, b_ref)
      ),
      clean_pairs AS (
        SELECT rp.c_id, rp.s_id, rp.b_ref
        FROM raw_pairs rp
        WHERE NOT EXISTS (
          SELECT 1 FROM ${qual}campaign_stats cs
          WHERE cs.subscriber_id = rp.s_id
            AND cs.ip_address = $4
            AND cs.type IN ('open', 'complaint')
        )
      ),
      marked_sends AS (
        UPDATE ${qual}acquisition_pool_sends aps
        SET clicked_at = COALESCE(aps.clicked_at, NOW())
        FROM clean_pairs cp
        WHERE aps.campaign_id = cp.c_id
          AND aps.subscriber_id = cp.s_id
        RETURNING aps.subscriber_id, aps.campaign_id, aps.brand_ref
      ),
      qualified AS (
        UPDATE ${qual}acquisition_pool_members apm
        SET
          status = 'qualified',
          qualified_at = NOW(),
          qualified_campaign_id = cp.c_id,
          qualified_brand_ref = COALESCE(cp.b_ref, apm.qualified_brand_ref),
          updated_at = NOW()
        FROM clean_pairs cp
        WHERE apm.subscriber_id = cp.s_id
          AND apm.status IN ('pending', 'active')
        RETURNING apm.subscriber_id, cp.b_ref
      ),
      cancel_future AS (
        UPDATE ${qual}acquisition_pool_sends aps
        SET status = 'cancelled'
        FROM qualified q
        WHERE aps.subscriber_id = q.subscriber_id
          AND aps.status = 'reserved'
      ),
      add_brand_ref AS (
        UPDATE ${qual}subscribers s
        SET refs = array_append(COALESCE(s.refs, ARRAY[]::text[]), q.b_ref)
        FROM qualified q
        WHERE s.id = q.subscriber_id
          AND q.b_ref IS NOT NULL
          AND NOT (q.b_ref = ANY(COALESCE(s.refs, ARRAY[]::text[])))
      )
      SELECT subscriber_id FROM qualified
    `,
    [campaignIds, subscriberIds, brandRefs, COMPLAINT_IP],
  );
  return res.rowCount ?? 0;
}

/**
 * Excludes pool members immediately on negative signals (unsubscribe,
 * complaint, hard_bounce, del_marked) and cancels any future reserved pool sends.
 */
export async function processAcquisitionPoolNegativeSignals(
  events: Array<{ campaignId?: string | null; subscriberId: string }>,
  reason: "unsubscribed" | "complaint" | "hard_bounce" | "del_marked",
  queryable: Pool | PoolClient = pool,
  schemaPrefix = "",
): Promise<number> {
  if (events.length === 0) return 0;
  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const subscriberIds = [...new Set(events.map((e) => e.subscriberId))];

  const sendCol =
    reason === "unsubscribed"
      ? "unsubscribed_at"
      : reason === "complaint"
        ? "complained_at"
        : reason === "hard_bounce"
          ? "bounced_at"
          : null;

  if (sendCol) {
    const withCampaign = events.filter((e) => Boolean(e.campaignId));
    if (withCampaign.length > 0) {
      await queryable.query(
        `
          WITH pairs AS (
            SELECT DISTINCT c_id, s_id
            FROM unnest($1::varchar[], $2::varchar[]) AS t(c_id, s_id)
          )
          UPDATE ${qual}acquisition_pool_sends aps
          SET ${sendCol} = COALESCE(aps.${sendCol}, NOW())
          FROM pairs p
          WHERE aps.campaign_id = p.c_id
            AND aps.subscriber_id = p.s_id
        `,
        [withCampaign.map((e) => e.campaignId!), withCampaign.map((e) => e.subscriberId)],
      );
    }
  }

  const res = await queryable.query<{ subscriber_id: string }>(
    `
      WITH excl AS (
        UPDATE ${qual}acquisition_pool_members apm
        SET
          status = 'excluded',
          exited_at = NOW(),
          exit_reason = $2,
          updated_at = NOW()
        WHERE apm.subscriber_id = ANY($1::varchar[])
          AND apm.status IN ('pending', 'active')
        RETURNING apm.subscriber_id
      ),
      cancel_future AS (
        UPDATE ${qual}acquisition_pool_sends aps
        SET status = 'cancelled'
        FROM excl
        WHERE aps.subscriber_id = excl.subscriber_id
          AND aps.status = 'reserved'
      )
      SELECT subscriber_id FROM excl
    `,
    [subscriberIds, reason],
  );
  return res.rowCount ?? 0;
}

export async function getCampaignAcquisitionPoolSummary(
  campaignId: string,
): Promise<CampaignAcquisitionPoolSummary | null> {
  const campRes = await pool.query<{
    acquisition_pool_enabled: boolean;
    acquisition_pool_percent: number;
    acquisition_pool_reserved_count: number;
  }>(
    `
      SELECT acquisition_pool_enabled, acquisition_pool_percent, acquisition_pool_reserved_count
      FROM campaigns
      WHERE id = $1
      LIMIT 1
    `,
    [campaignId],
  );
  if (campRes.rows.length === 0) return null;
  const camp = campRes.rows[0];

  const statsRes = await pool.query<{
    source_id: string;
    source_name: string;
    reserved_count: number;
    sent_count: number;
    failed_count: number;
    cancelled_count: number;
    opens_count: number;
    clicks_count: number;
    qualified_count: number;
    unsubscribes_count: number;
    complaints_count: number;
    bounces_count: number;
  }>(
    `
      SELECT
        aps.source_id,
        src.name AS source_name,
        COUNT(*)::int AS reserved_count,
        COUNT(*) FILTER (WHERE aps.status = 'sent')::int AS sent_count,
        COUNT(*) FILTER (WHERE aps.status = 'failed')::int AS failed_count,
        COUNT(*) FILTER (WHERE aps.status = 'cancelled')::int AS cancelled_count,
        COUNT(*) FILTER (WHERE aps.opened_at IS NOT NULL)::int AS opens_count,
        COUNT(*) FILTER (WHERE aps.clicked_at IS NOT NULL)::int AS clicks_count,
        COUNT(*) FILTER (WHERE apm.status = 'qualified' AND apm.qualified_campaign_id = $1)::int AS qualified_count,
        COUNT(*) FILTER (WHERE aps.unsubscribed_at IS NOT NULL)::int AS unsubscribes_count,
        COUNT(*) FILTER (WHERE aps.complained_at IS NOT NULL)::int AS complaints_count,
        COUNT(*) FILTER (WHERE aps.bounced_at IS NOT NULL)::int AS bounces_count
      FROM acquisition_pool_sends aps
      JOIN acquisition_pool_sources src ON src.id = aps.source_id
      LEFT JOIN acquisition_pool_members apm ON apm.subscriber_id = aps.subscriber_id
      WHERE aps.campaign_id = $1
      GROUP BY aps.source_id, src.name
      ORDER BY reserved_count DESC, src.name ASC
    `,
    [campaignId],
  );

  let sentCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let opensCount = 0;
  let clicksCount = 0;
  let qualifiedCount = 0;
  let unsubscribesCount = 0;
  let complaintsCount = 0;
  let bouncesCount = 0;

  const bySource = statsRes.rows.map((r) => {
    sentCount += Number(r.sent_count ?? 0);
    failedCount += Number(r.failed_count ?? 0);
    cancelledCount += Number(r.cancelled_count ?? 0);
    opensCount += Number(r.opens_count ?? 0);
    clicksCount += Number(r.clicks_count ?? 0);
    qualifiedCount += Number(r.qualified_count ?? 0);
    unsubscribesCount += Number(r.unsubscribes_count ?? 0);
    complaintsCount += Number(r.complaints_count ?? 0);
    bouncesCount += Number(r.bounces_count ?? 0);
    return {
      sourceId: r.source_id,
      sourceName: r.source_name,
      reservedCount: Number(r.reserved_count ?? 0),
      sentCount: Number(r.sent_count ?? 0),
      opensCount: Number(r.opens_count ?? 0),
      clicksCount: Number(r.clicks_count ?? 0),
    };
  });

  return {
    enabled: Boolean(camp.acquisition_pool_enabled),
    percent: Number(camp.acquisition_pool_percent ?? ACQUISITION_POOL_DEFAULTS.defaultCampaignPercent),
    reservedCount: Number(camp.acquisition_pool_reserved_count ?? 0),
    sentCount,
    failedCount,
    cancelledCount,
    opensCount,
    clicksCount,
    qualifiedCount,
    unsubscribesCount,
    complaintsCount,
    bouncesCount,
    bySource,
  };
}
