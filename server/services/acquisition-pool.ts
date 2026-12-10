import * as fs from "fs";
import * as readline from "readline";
import type { PoolClient } from "pg";
import { pool } from "../db";
import { logger } from "../logger";
import {
  ACQUISITION_POOL_DEFAULTS,
  type AcquisitionPoolImportResult,
  type AcquisitionPoolMemberRow,
  type AcquisitionPoolMemberStatus,
  type AcquisitionPoolOverview,
  type AcquisitionPoolSourceStatus,
  type AcquisitionPoolSourceSummary,
} from "@shared/acquisition-pool";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_EMAIL_LENGTH = 254;
const IMPORT_BATCH_SIZE = 2000;

const HEADER_NAMES = new Set([
  "email",
  "e-mail",
  "mail",
  "email_address",
  "emailaddress",
  "adresse",
  "adresse_email",
  "courriel",
]);

function detectDelimiter(line: string): string {
  const candidates = [";", ",", "\t"];
  let best = ",";
  let bestCount = 0;
  for (const delim of candidates) {
    const count = line.split(delim).length - 1;
    if (count > bestCount) {
      bestCount = count;
      best = delim;
    }
  }
  return best;
}

function unquote(cell: string): string {
  const trimmed = cell.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function normalizeAndValidateEmail(raw: string): string | null {
  const cleaned = unquote(raw).replace(/^\uFEFF/, "").trim().toLowerCase();
  if (!cleaned || cleaned.length > MAX_EMAIL_LENGTH) return null;
  if (!EMAIL_REGEX.test(cleaned)) return null;
  return cleaned;
}

export interface ParsedCsvBatch {
  emails: string[];
  totalRowsRead: number;
  skippedInvalidCount: number;
  skippedDuplicateInFileCount: number;
}

/**
 * Pure parser for CSV/TXT email lists (exported for unit tests).
 * Supports single-column lists without headers and multi-column CSVs with
 * an email header column (comma, semicolon, or tab separated).
 */
export function parseAcquisitionPoolCsvText(content: string): ParsedCsvBatch {
  const lines = content.split(/\r?\n/);
  const seen = new Set<string>();
  const emails: string[] = [];
  let totalRowsRead = 0;
  let skippedInvalidCount = 0;
  let skippedDuplicateInFileCount = 0;
  let delimiter: string | null = null;
  let emailColIndex = 0;
  let firstNonEmptySeen = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line) continue;

    if (!firstNonEmptySeen) {
      firstNonEmptySeen = true;
      delimiter = detectDelimiter(line);
      const cells = line.split(delimiter).map((c) => unquote(c).toLowerCase());
      const headerIdx = cells.findIndex((c) => HEADER_NAMES.has(c));
      if (headerIdx >= 0) {
        emailColIndex = headerIdx;
        continue; // Skip header row
      }
      // No header: find the first column that looks like an email, fallback to 0.
      const firstEmailIdx = cells.findIndex((c) => normalizeAndValidateEmail(c) !== null);
      if (firstEmailIdx >= 0) {
        emailColIndex = firstEmailIdx;
      }
    }

    totalRowsRead++;
    const cells = delimiter ? line.split(delimiter) : [line];
    const candidate = cells[emailColIndex] ?? cells[0] ?? "";
    const email = normalizeAndValidateEmail(candidate);
    if (!email) {
      skippedInvalidCount++;
      continue;
    }
    if (seen.has(email)) {
      skippedDuplicateInFileCount++;
      continue;
    }
    seen.add(email);
    emails.push(email);
  }

  return {
    emails,
    totalRowsRead,
    skippedInvalidCount,
    skippedDuplicateInFileCount,
  };
}

/**
 * Admits a batch of normalized, unique lowercase emails into `subscribers`
 * and `acquisition_pool_members` in one transaction.
 *
 * Strict non-reset invariant:
 * - Any email already present in `subscribers` (case-insensitive) — whether
 *   already active in the general base, suppressed/unsubscribed, BCK, DEL, or
 *   already in/exited the acquisition pool — is NEVER modified, NEVER reset,
 *   and NEVER admitted to the pool.
 * - Only genuinely new emails are inserted into `subscribers` (empty tags &
 *   refs) and simultaneously linked in `acquisition_pool_members` as 'pending'.
 */
export async function admitEmailsBatchToAcquisitionPool(
  client: PoolClient,
  sourceId: string,
  normalizedUniqueEmails: string[],
  schemaPrefix = "",
): Promise<{ addedCount: number; skippedExistingCount: number }> {
  if (normalizedUniqueEmails.length === 0) {
    return { addedCount: 0, skippedExistingCount: 0 };
  }

  const qual = schemaPrefix ? `${schemaPrefix}.` : "";
  const existingRes = await client.query<{ email: string }>(
    `SELECT lower(email) AS email FROM ${qual}subscribers WHERE lower(email) = ANY($1::text[])`,
    [normalizedUniqueEmails],
  );
  const existingSet = new Set(existingRes.rows.map((r) => r.email));
  const brandNew = normalizedUniqueEmails.filter((email) => !existingSet.has(email));

  if (brandNew.length === 0) {
    return { addedCount: 0, skippedExistingCount: normalizedUniqueEmails.length };
  }

  const insertRes = await client.query<{ added: number }>(
    `
      WITH inserted AS (
        INSERT INTO ${qual}subscribers (email, tags, refs, import_date)
        SELECT unnest($1::text[]), ARRAY[]::text[], ARRAY[]::text[], NOW()
        ON CONFLICT (email) DO NOTHING
        RETURNING id
      ),
      members AS (
        INSERT INTO ${qual}acquisition_pool_members (subscriber_id, source_id, status)
        SELECT id, $2, 'pending'
        FROM inserted
        ON CONFLICT (subscriber_id) DO NOTHING
        RETURNING subscriber_id
      )
      SELECT COUNT(*)::int AS added FROM members
    `,
    [brandNew, sourceId],
  );

  const addedCount = Number(insertRes.rows[0]?.added ?? 0);
  const skippedExistingCount = normalizedUniqueEmails.length - addedCount;
  return { addedCount, skippedExistingCount };
}

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  return new Date(val).toISOString();
}

function mapSourceSummaryRow(row: any): AcquisitionPoolSourceSummary {
  const pendingCount = Number(row.pending_count ?? 0);
  const activeCount = Number(row.active_count ?? 0);
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    status: (row.status === "paused" ? "paused" : "active") as AcquisitionPoolSourceStatus,
    pausedAt: toIso(row.paused_at),
    importedTotal: Number(row.imported_total ?? 0),
    addedCount: Number(row.added_count ?? 0),
    skippedExistingCount: Number(row.skipped_existing_count ?? 0),
    skippedInvalidCount: Number(row.skipped_invalid_count ?? 0),
    pendingCount,
    activeCount,
    remainingCount: pendingCount + activeCount,
    qualifiedCount: Number(row.qualified_count ?? 0),
    exhaustedCount: Number(row.exhausted_count ?? 0),
    excludedCount: Number(row.excluded_count ?? 0),
    sendsCount: Number(row.sends_count ?? 0),
    opensCount: Number(row.opens_count ?? 0),
    clicksCount: Number(row.clicks_count ?? 0),
    unsubscribesCount: Number(row.unsubscribes_count ?? 0),
    complaintsCount: Number(row.complaints_count ?? 0),
    bouncesCount: Number(row.bounces_count ?? 0),
    createdAt: toIso(row.created_at)!,
    updatedAt: toIso(row.updated_at)!,
  };
}

const SOURCE_SUMMARY_SELECT_SQL = `
  SELECT
    s.id,
    s.name,
    s.description,
    s.status,
    s.paused_at AT TIME ZONE 'UTC' AS paused_at,
    s.imported_total,
    s.added_count,
    s.skipped_existing_count,
    s.skipped_invalid_count,
    s.created_at AT TIME ZONE 'UTC' AS created_at,
    s.updated_at AT TIME ZONE 'UTC' AS updated_at,
    COALESCE(m.pending_count, 0)::int AS pending_count,
    COALESCE(m.active_count, 0)::int AS active_count,
    COALESCE(m.qualified_count, 0)::int AS qualified_count,
    COALESCE(m.exhausted_count, 0)::int AS exhausted_count,
    COALESCE(m.excluded_count, 0)::int AS excluded_count,
    COALESCE(ps.sends_count, 0)::int AS sends_count,
    COALESCE(ps.opens_count, 0)::int AS opens_count,
    COALESCE(ps.clicks_count, 0)::int AS clicks_count,
    COALESCE(ps.unsubscribes_count, 0)::int AS unsubscribes_count,
    COALESCE(ps.complaints_count, 0)::int AS complaints_count,
    COALESCE(ps.bounces_count, 0)::int AS bounces_count
  FROM acquisition_pool_sources s
  LEFT JOIN (
    SELECT
      source_id,
      COUNT(*) FILTER (WHERE status = 'pending') AS pending_count,
      COUNT(*) FILTER (WHERE status = 'active') AS active_count,
      COUNT(*) FILTER (WHERE status = 'qualified') AS qualified_count,
      COUNT(*) FILTER (WHERE status = 'exhausted') AS exhausted_count,
      COUNT(*) FILTER (WHERE status = 'excluded') AS excluded_count
    FROM acquisition_pool_members
    GROUP BY source_id
  ) m ON m.source_id = s.id
  LEFT JOIN (
    SELECT
      source_id,
      COUNT(*) FILTER (WHERE status = 'sent') AS sends_count,
      COUNT(*) FILTER (WHERE opened_at IS NOT NULL) AS opens_count,
      COUNT(*) FILTER (WHERE clicked_at IS NOT NULL) AS clicks_count,
      COUNT(*) FILTER (WHERE unsubscribed_at IS NOT NULL) AS unsubscribes_count,
      COUNT(*) FILTER (WHERE complained_at IS NOT NULL) AS complaints_count,
      COUNT(*) FILTER (WHERE bounced_at IS NOT NULL) AS bounces_count
    FROM acquisition_pool_sends
    GROUP BY source_id
  ) ps ON ps.source_id = s.id
`;

export async function getAcquisitionPoolSourceSummary(
  sourceId: string,
): Promise<AcquisitionPoolSourceSummary | null> {
  const res = await pool.query(
    `${SOURCE_SUMMARY_SELECT_SQL} WHERE s.id = $1 LIMIT 1`,
    [sourceId],
  );
  if (res.rows.length === 0) return null;
  return mapSourceSummaryRow(res.rows[0]);
}

export async function getAcquisitionPoolOverview(): Promise<AcquisitionPoolOverview> {
  const res = await pool.query(
    `${SOURCE_SUMMARY_SELECT_SQL} ORDER BY s.created_at DESC`,
  );
  const sources = res.rows.map(mapSourceSummaryRow);

  let pending = 0;
  let active = 0;
  let qualified = 0;
  let exhausted = 0;
  let excluded = 0;
  let activeSources = 0;
  let pausedSources = 0;

  for (const s of sources) {
    pending += s.pendingCount;
    active += s.activeCount;
    qualified += s.qualifiedCount;
    exhausted += s.exhaustedCount;
    excluded += s.excludedCount;
    if (s.status === "paused") pausedSources++;
    else activeSources++;
  }

  return {
    totals: {
      pending,
      active,
      remaining: pending + active,
      qualified,
      exhausted,
      excluded,
      totalMembers: pending + active + qualified + exhausted + excluded,
      activeSources,
      pausedSources,
    },
    rules: ACQUISITION_POOL_DEFAULTS,
    sources,
  };
}

export async function createAcquisitionPoolSource(input: {
  name: string;
  description?: string | null;
}): Promise<AcquisitionPoolSourceSummary> {
  const res = await pool.query<{ id: string }>(
    `
      INSERT INTO acquisition_pool_sources (name, description, status)
      VALUES ($1, $2, 'active')
      RETURNING id
    `,
    [input.name.trim(), input.description?.trim() || null],
  );
  const created = await getAcquisitionPoolSourceSummary(res.rows[0].id);
  if (!created) {
    throw new Error("Created acquisition pool source could not be reloaded");
  }
  return created;
}

export async function updateAcquisitionPoolSourceStatus(
  sourceId: string,
  status: AcquisitionPoolSourceStatus,
): Promise<AcquisitionPoolSourceSummary | null> {
  const res = await pool.query<{ id: string }>(
    `
      UPDATE acquisition_pool_sources
      SET
        status = $2,
        paused_at = CASE WHEN $2 = 'paused' THEN NOW() ELSE NULL END,
        updated_at = NOW()
      WHERE id = $1
      RETURNING id
    `,
    [sourceId, status],
  );
  if (res.rows.length === 0) return null;
  return getAcquisitionPoolSourceSummary(sourceId);
}

export async function getAcquisitionPoolSourceMembers(
  sourceId: string,
  options: { status?: AcquisitionPoolMemberStatus; limit?: number; offset?: number } = {},
): Promise<{ members: AcquisitionPoolMemberRow[]; total: number }> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);
  const params: any[] = [sourceId];
  let statusClause = "";
  if (options.status) {
    params.push(options.status);
    statusClause = `AND m.status = $${params.length}`;
  }

  const countRes = await pool.query<{ count: number }>(
    `
      SELECT COUNT(*)::int AS count
      FROM acquisition_pool_members m
      WHERE m.source_id = $1 ${statusClause}
    `,
    params,
  );
  const total = Number(countRes.rows[0]?.count ?? 0);

  const listParams = [...params, limit, offset];
  const rowsRes = await pool.query(
    `
      SELECT
        m.subscriber_id,
        sub.email,
        m.source_id,
        m.status,
        m.is_opener,
        m.sends_count,
        m.first_sent_at AT TIME ZONE 'UTC' AS first_sent_at,
        m.last_sent_at AT TIME ZONE 'UTC' AS last_sent_at,
        m.qualified_at AT TIME ZONE 'UTC' AS qualified_at,
        m.qualified_brand_ref,
        m.exited_at AT TIME ZONE 'UTC' AS exited_at,
        m.exit_reason,
        m.created_at AT TIME ZONE 'UTC' AS created_at
      FROM acquisition_pool_members m
      JOIN subscribers sub ON sub.id = m.subscriber_id
      WHERE m.source_id = $1 ${statusClause}
      ORDER BY m.created_at DESC, m.subscriber_id ASC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
    `,
    listParams,
  );

  const members: AcquisitionPoolMemberRow[] = rowsRes.rows.map((r: any) => ({
    subscriberId: r.subscriber_id,
    email: r.email,
    sourceId: r.source_id,
    status: r.status as AcquisitionPoolMemberStatus,
    isOpener: Boolean(r.is_opener),
    sendsCount: Number(r.sends_count ?? 0),
    firstSentAt: toIso(r.first_sent_at),
    lastSentAt: toIso(r.last_sent_at),
    qualifiedAt: toIso(r.qualified_at),
    qualifiedBrandRef: r.qualified_brand_ref ?? null,
    exitedAt: toIso(r.exited_at),
    exitReason: r.exit_reason ?? null,
    createdAt: toIso(r.created_at)!,
  }));

  return { members, total };
}

/**
 * Streams a CSV/TXT file from disk and imports brand-new emails into the
 * target acquisition pool source in bounded transactions.
 */
export async function importCsvFileToAcquisitionPoolSource(input: {
  sourceId: string;
  filePath: string;
}): Promise<AcquisitionPoolImportResult> {
  const existingSource = await getAcquisitionPoolSourceSummary(input.sourceId);
  if (!existingSource) {
    throw new Error("Acquisition pool source not found");
  }

  const seenInFile = new Set<string>();
  let pendingBatch: string[] = [];
  let totalRowsRead = 0;
  let addedCount = 0;
  let skippedExistingCount = 0;
  let skippedInvalidCount = 0;
  let skippedDuplicateInFileCount = 0;

  let delimiter: string | null = null;
  let emailColIndex = 0;
  let firstNonEmptySeen = false;

  const flushBatch = async () => {
    if (pendingBatch.length === 0) return;
    const batch = pendingBatch;
    pendingBatch = [];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await admitEmailsBatchToAcquisitionPool(client, input.sourceId, batch);
      addedCount += res.addedCount;
      skippedExistingCount += res.skippedExistingCount;
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  const fileStream = fs.createReadStream(input.filePath, { encoding: "utf-8" });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line) continue;

    if (!firstNonEmptySeen) {
      firstNonEmptySeen = true;
      delimiter = detectDelimiter(line);
      const cells = line.split(delimiter).map((c) => unquote(c).toLowerCase());
      const headerIdx = cells.findIndex((c) => HEADER_NAMES.has(c));
      if (headerIdx >= 0) {
        emailColIndex = headerIdx;
        continue;
      }
      const firstEmailIdx = cells.findIndex((c) => normalizeAndValidateEmail(c) !== null);
      if (firstEmailIdx >= 0) {
        emailColIndex = firstEmailIdx;
      }
    }

    totalRowsRead++;
    const cells = delimiter ? line.split(delimiter) : [line];
    const candidate = cells[emailColIndex] ?? cells[0] ?? "";
    const email = normalizeAndValidateEmail(candidate);
    if (!email) {
      skippedInvalidCount++;
      continue;
    }
    if (seenInFile.has(email)) {
      skippedDuplicateInFileCount++;
      continue;
    }
    seenInFile.add(email);
    pendingBatch.push(email);

    if (pendingBatch.length >= IMPORT_BATCH_SIZE) {
      await flushBatch();
    }
  }

  await flushBatch();

  await pool.query(
    `
      UPDATE acquisition_pool_sources
      SET
        imported_total = imported_total + $2,
        added_count = added_count + $3,
        skipped_existing_count = skipped_existing_count + $4,
        skipped_invalid_count = skipped_invalid_count + $5,
        updated_at = NOW()
      WHERE id = $1
    `,
    [
      input.sourceId,
      totalRowsRead,
      addedCount,
      skippedExistingCount,
      skippedInvalidCount,
    ],
  );

  logger.info(
    `[ACQUISITION_POOL] Import complete for source ${input.sourceId}: read=${totalRowsRead} added=${addedCount} skippedExisting=${skippedExistingCount} skippedInvalid=${skippedInvalidCount} dupInFile=${skippedDuplicateInFileCount}`,
  );

  const updatedSource = await getAcquisitionPoolSourceSummary(input.sourceId);
  if (!updatedSource) {
    throw new Error("Updated acquisition pool source could not be reloaded");
  }

  return {
    source: updatedSource,
    totalRowsRead,
    addedCount,
    skippedExistingCount,
    skippedInvalidCount,
    skippedDuplicateInFileCount,
  };
}
