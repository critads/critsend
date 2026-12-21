/**
 * Quarterly Mailnjoy inactive-subscriber cleanup (hard bounces & spamtraps -> DEL).
 *
 * Rules:
 *   - Runs automatically every 90 days (configurable via MAILNJOY_CLEANUP_INTERVAL_DAYS)
 *     after the last completed run, and can be started/paused/resumed/cancelled
 *     manually from the UI (/mailnjoy-cleanup).
 *   - Targets subscribers who have NOT opened/clicked in the last 90 days
 *     (`last_engaged_at IS NULL OR last_engaged_at < inactive_cutoff_at`) and do
 *     NOT already carry `'DEL'` in `refs`.
 *   - Phase 1 ALWAYS processes `@orange.fr` and `@wanadoo.fr` first so Orange
 *     reputation improves within the first hours of a run; Phase 2 processes all
 *     other domains.
 *   - Persists its keyset cursor (`phase`, `cursor_id`) after every small batch
 *     so restarts, deployments, pauses, or temporary Mailnjoy credit exhaustion
 *     resume from the exact next subscriber without re-billing already checked
 *     emails.
 *   - Only `hard_bounce` and `spamtrap` verdicts append `'DEL'` to
 *     `subscribers.refs` (same exclusion mechanism as the Bot-Opener DEL marker).
 *   - Cluster-safe across multiple PM2 instances via a lease table
 *     (`mailnjoy_cleanup_leader`, PgBouncer-safe; no session advisory locks).
 */
import os from "node:os";
import { pool } from "../db";
import { logger } from "../logger";
import { encrypt, decrypt } from "../crypto";
import {
  checkEmailWithMailnjoy,
  getMailnjoyConfig,
  MailnjoyAuthError,
  MailnjoyOutOfCreditsError,
  MailnjoyRateLimitError,
  type MailnjoyApiVersion,
  type MailnjoyCheckResult,
  type MailnjoyConfig,
} from "./mailnjoy-client";

export type MailnjoyCleanupRunStatus =
  | "running"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";

export type MailnjoyCleanupPhase = "orange_wanadoo" | "other_domains" | "done";

export interface MailnjoyQueryable {
  query<T extends Record<string, any> = any>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

export interface MailnjoyCleanupCounters {
  checkedCount: number;
  validCount: number;
  hardBounceCount: number;
  spamtrapCount: number;
  delAddedCount: number;
  riskyCount: number;
  unknownCount: number;
  errorCount: number;
  orangeCheckedCount: number;
  orangeDelAddedCount: number;
}

export interface MailnjoyCleanupRun {
  id: string;
  status: MailnjoyCleanupRunStatus;
  triggeredBy: string | null;
  holder: string | null;
  phase: MailnjoyCleanupPhase;
  cursorId: string;
  inactiveCutoffAt: string;
  startedAt: string;
  completedAt: string | null;
  heartbeatAt: string | null;
  pauseRequested: boolean;
  cancelRequested: boolean;
  counters: MailnjoyCleanupCounters;
  lastError: string | null;
}

export interface MailnjoyCleanupStatus {
  configured: boolean;
  configSource: "db" | "env" | "none";
  apiVersion: "v1" | "v2";
  apiUrl: string;
  apiIdMasked: string | null;
  hasApiSecret: boolean;
  settingsUpdatedAt: string | null;
  settingsUpdatedBy: string | null;
  autoEnabled: boolean;
  intervalDays: number;
  inactiveDays: number;
  concurrency: number;
  batchSize: number;
  current: MailnjoyCleanupRun | null;
  resumable: MailnjoyCleanupRun | null;
  lastCompleted: MailnjoyCleanupRun | null;
  nextScheduledAt: string | null;
  eligibleEstimate: {
    orangeWanadoo: number;
    otherDomains: number;
    total: number;
  } | null;
}

export interface MailnjoySettingsInput {
  apiId?: string;
  apiSecret?: string;
  apiVersion?: MailnjoyApiVersion;
  apiUrl?: string;
  updatedBy?: string;
}

function maskSecretValue(val: string | null | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (trimmed.length <= 6) return "••••••";
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-3)}`;
}

export interface MailnjoyCleanupServiceDeps {
  db: MailnjoyQueryable;
  getConfig: () => MailnjoyConfig;
  checkEmail: (email: string, config: MailnjoyConfig) => Promise<MailnjoyCheckResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  batchSize: number;
  concurrency: number;
  inactiveDays: number;
  intervalDays: number;
  staleHeartbeatMs: number;
  batchPauseMs: number;
  autoEnabled: boolean;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function defaultDeps(): MailnjoyCleanupServiceDeps {
  return {
    db: pool,
    getConfig: getMailnjoyConfig,
    checkEmail: checkEmailWithMailnjoy,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    now: () => new Date(),
    batchSize: envInt("MAILNJOY_CLEANUP_BATCH_SIZE", 50, 5, 200),
    concurrency: envInt("MAILNJOY_CLEANUP_CONCURRENCY", 3, 1, 20),
    inactiveDays: envInt("MAILNJOY_CLEANUP_INACTIVE_DAYS", 90, 1, 3650),
    intervalDays: envInt("MAILNJOY_CLEANUP_INTERVAL_DAYS", 90, 1, 365),
    staleHeartbeatMs: envInt("MAILNJOY_CLEANUP_STALE_HEARTBEAT_MS", 3 * 60 * 1000, 30_000, 30 * 60 * 1000),
    batchPauseMs: envInt("MAILNJOY_CLEANUP_BATCH_PAUSE_MS", 150, 0, 10_000),
    autoEnabled: process.env.MAILNJOY_AUTO_ENABLED?.trim().toLowerCase() !== "false",
  };
}

const LEASE_NAME = "mailnjoy_cleanup";
const LEASE_TTL_SECONDS = 90;

const RUN_SELECT = `
  SELECT
    id, status, triggered_by, holder, phase, cursor_id,
    inactive_cutoff_at, started_at, completed_at, heartbeat_at,
    pause_requested, cancel_requested,
    checked_count, valid_count, hard_bounce_count, spamtrap_count,
    del_added_count, risky_count, unknown_count, error_count,
    orange_checked_count, orange_del_added_count, last_error
  FROM mailnjoy_cleanup_runs
`;

function toIso(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function mapRun(row: Record<string, any>): MailnjoyCleanupRun {
  return {
    id: String(row.id),
    status: row.status as MailnjoyCleanupRunStatus,
    triggeredBy: row.triggered_by ?? null,
    holder: row.holder ?? null,
    phase: (row.phase as MailnjoyCleanupPhase) || "orange_wanadoo",
    cursorId: String(row.cursor_id ?? ""),
    inactiveCutoffAt: toIso(row.inactive_cutoff_at) ?? new Date().toISOString(),
    startedAt: toIso(row.started_at) ?? new Date().toISOString(),
    completedAt: toIso(row.completed_at),
    heartbeatAt: toIso(row.heartbeat_at),
    pauseRequested: Boolean(row.pause_requested),
    cancelRequested: Boolean(row.cancel_requested),
    counters: {
      checkedCount: Number(row.checked_count ?? 0),
      validCount: Number(row.valid_count ?? 0),
      hardBounceCount: Number(row.hard_bounce_count ?? 0),
      spamtrapCount: Number(row.spamtrap_count ?? 0),
      delAddedCount: Number(row.del_added_count ?? 0),
      riskyCount: Number(row.risky_count ?? 0),
      unknownCount: Number(row.unknown_count ?? 0),
      errorCount: Number(row.error_count ?? 0),
      orangeCheckedCount: Number(row.orange_checked_count ?? 0),
      orangeDelAddedCount: Number(row.orange_del_added_count ?? 0),
    },
    lastError: row.last_error ?? null,
  };
}

export function isQuarterlyRunDue(
  lastCompletedAt: string | null,
  intervalDays: number,
  now: Date = new Date(),
): boolean {
  if (!lastCompletedAt) return false;
  const lastMs = Date.parse(lastCompletedAt);
  if (!Number.isFinite(lastMs)) return false;
  return now.getTime() - lastMs >= intervalDays * 24 * 60 * 60 * 1000;
}

export class MailnjoyCleanupService {
  private readonly deps: MailnjoyCleanupServiceDeps;
  private readonly holder = `${os.hostname()}:${process.pid}`;
  private schemaReady = false;
  private activePromise: Promise<void> | null = null;

  constructor(partial?: Partial<MailnjoyCleanupServiceDeps>) {
    this.deps = { ...defaultDeps(), ...partial };
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    await this.deps.db.query(`
      CREATE TABLE IF NOT EXISTS mailnjoy_cleanup_leader (
        name TEXT PRIMARY KEY,
        holder TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.deps.db.query(`
      CREATE TABLE IF NOT EXISTS mailnjoy_cleanup_runs (
        id VARCHAR(36) PRIMARY KEY DEFAULT gen_random_uuid()::text,
        status VARCHAR(24) NOT NULL,
        triggered_by TEXT,
        holder TEXT,
        phase VARCHAR(32) NOT NULL DEFAULT 'orange_wanadoo',
        cursor_id VARCHAR(64) NOT NULL DEFAULT '',
        inactive_cutoff_at TIMESTAMPTZ NOT NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        pause_requested BOOLEAN NOT NULL DEFAULT FALSE,
        cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
        checked_count INTEGER NOT NULL DEFAULT 0,
        valid_count INTEGER NOT NULL DEFAULT 0,
        hard_bounce_count INTEGER NOT NULL DEFAULT 0,
        spamtrap_count INTEGER NOT NULL DEFAULT 0,
        del_added_count INTEGER NOT NULL DEFAULT 0,
        risky_count INTEGER NOT NULL DEFAULT 0,
        unknown_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        orange_checked_count INTEGER NOT NULL DEFAULT 0,
        orange_del_added_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      )
    `);
    await this.deps.db.query(`
      CREATE INDEX IF NOT EXISTS mailnjoy_cleanup_runs_started_idx
        ON mailnjoy_cleanup_runs (started_at DESC)
    `);
    await this.deps.db.query(`
      CREATE TABLE IF NOT EXISTS mailnjoy_cleanup_settings (
        id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        api_id_enc TEXT,
        api_secret_enc TEXT,
        api_version VARCHAR(8) NOT NULL DEFAULT 'v1',
        api_url TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by TEXT
      )
    `);
    this.schemaReady = true;
  }

  private async readDbSettingsRow(): Promise<{
    apiId: string;
    apiSecret: string;
    apiVersion: MailnjoyApiVersion;
    apiUrl: string;
    updatedAt: string | null;
    updatedBy: string | null;
  } | null> {
    await this.ensureSchema();
    const res = await this.deps.db.query(
      `SELECT api_id_enc, api_secret_enc, api_version, api_url, updated_at, updated_by
       FROM mailnjoy_cleanup_settings WHERE id = 1`,
    );
    const row = res.rows[0];
    if (!row) return null;
    const apiId = row.api_id_enc ? decrypt(String(row.api_id_enc)).trim() : "";
    const apiSecret = row.api_secret_enc ? decrypt(String(row.api_secret_enc)).trim() : "";
    const apiVersion: MailnjoyApiVersion = row.api_version === "v2" ? "v2" : "v1";
    const apiUrl = typeof row.api_url === "string" ? row.api_url.trim() : "";
    return {
      apiId,
      apiSecret,
      apiVersion,
      apiUrl,
      updatedAt: toIso(row.updated_at),
      updatedBy: row.updated_by ?? null,
    };
  }

  async resolveEffectiveConfig(): Promise<{
    config: MailnjoyConfig;
    source: "db" | "env" | "none";
    updatedAt: string | null;
    updatedBy: string | null;
  }> {
    const envCfg = this.deps.getConfig();
    let dbRow: Awaited<ReturnType<MailnjoyCleanupService["readDbSettingsRow"]>> = null;
    try {
      dbRow = await this.readDbSettingsRow();
    } catch {
      dbRow = null;
    }

    if (dbRow && dbRow.apiId && dbRow.apiSecret) {
      const defaultUrl =
        dbRow.apiVersion === "v2"
          ? "https://api.mailnjoy.com/v2/unitary"
          : "https://api.mailnjoy.com/v1/unitary";
      return {
        config: {
          ...envCfg,
          configured: true,
          apiId: dbRow.apiId,
          apiSecret: dbRow.apiSecret,
          apiVersion: dbRow.apiVersion,
          apiUrl: dbRow.apiUrl || defaultUrl,
        },
        source: "db",
        updatedAt: dbRow.updatedAt,
        updatedBy: dbRow.updatedBy,
      };
    }

    if (envCfg.configured) {
      return { config: envCfg, source: "env", updatedAt: null, updatedBy: null };
    }

    return {
      config: envCfg,
      source: "none",
      updatedAt: dbRow?.updatedAt ?? null,
      updatedBy: dbRow?.updatedBy ?? null,
    };
  }

  async saveSettings(input: MailnjoySettingsInput): Promise<void> {
    await this.ensureSchema();
    const existing = await this.readDbSettingsRow().catch(() => null);
    const nextApiId = input.apiId !== undefined && input.apiId.trim() !== ""
      ? input.apiId.trim()
      : (existing?.apiId ?? "");
    const nextApiSecret = input.apiSecret !== undefined && input.apiSecret.trim() !== ""
      ? input.apiSecret.trim()
      : (existing?.apiSecret ?? "");

    if (!nextApiId || !nextApiSecret) {
      throw new Error("L'API ID et l'API Secret Mailnjoy sont tous les deux requis.");
    }

    const nextVersion: MailnjoyApiVersion =
      input.apiVersion === "v2" || input.apiVersion === "v1"
        ? input.apiVersion
        : (existing?.apiVersion ?? "v1");
    const nextApiUrl =
      input.apiUrl !== undefined ? input.apiUrl.trim() : (existing?.apiUrl ?? "");

    await this.deps.db.query(
      `INSERT INTO mailnjoy_cleanup_settings (id, api_id_enc, api_secret_enc, api_version, api_url, updated_at, updated_by)
       VALUES (1, $1, $2, $3, $4, NOW(), $5)
       ON CONFLICT (id) DO UPDATE
         SET api_id_enc = EXCLUDED.api_id_enc,
             api_secret_enc = EXCLUDED.api_secret_enc,
             api_version = EXCLUDED.api_version,
             api_url = EXCLUDED.api_url,
             updated_at = NOW(),
             updated_by = EXCLUDED.updated_by`,
      [encrypt(nextApiId), encrypt(nextApiSecret), nextVersion, nextApiUrl || null, input.updatedBy ?? null],
    );
    logger.info(`[MAILNJOY_CLEANUP] Settings saved in DB (version=${nextVersion}, by=${input.updatedBy ?? "admin"})`);
  }

  async reapStaleRuns(): Promise<number> {
    await this.ensureSchema();
    const staleBefore = new Date(this.deps.now().getTime() - this.deps.staleHeartbeatMs);
    const res = await this.deps.db.query(
      `UPDATE mailnjoy_cleanup_runs
         SET status = 'interrupted',
             last_error = COALESCE(last_error, 'Processus redémarré ou heartbeat expiré — reprise possible au curseur')
       WHERE status = 'running'
         AND heartbeat_at < $1`,
      [staleBefore],
    );
    return res.rowCount ?? 0;
  }

  private async tryAcquireLease(): Promise<boolean> {
    const res = await this.deps.db.query(
      `INSERT INTO mailnjoy_cleanup_leader (name, holder, expires_at, updated_at)
       VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval, NOW())
       ON CONFLICT (name) DO UPDATE
         SET holder = EXCLUDED.holder,
             expires_at = EXCLUDED.expires_at,
             updated_at = NOW()
       WHERE mailnjoy_cleanup_leader.expires_at < NOW()
          OR mailnjoy_cleanup_leader.holder = $2
       RETURNING holder`,
      [LEASE_NAME, this.holder, String(LEASE_TTL_SECONDS)],
    );
    return (res.rows?.length ?? 0) > 0;
  }

  private async renewLease(): Promise<void> {
    await this.deps.db.query(
      `UPDATE mailnjoy_cleanup_leader
         SET expires_at = NOW() + ($3 || ' seconds')::interval,
             updated_at = NOW()
       WHERE name = $1 AND holder = $2`,
      [LEASE_NAME, this.holder, String(LEASE_TTL_SECONDS)],
    );
  }

  private async releaseLease(): Promise<void> {
    await this.deps.db.query(
      `DELETE FROM mailnjoy_cleanup_leader WHERE name = $1 AND holder = $2`,
      [LEASE_NAME, this.holder],
    ).catch(() => {});
  }

  async listRuns(limit = 20): Promise<MailnjoyCleanupRun[]> {
    await this.ensureSchema();
    const res = await this.deps.db.query(`${RUN_SELECT} ORDER BY started_at DESC LIMIT $1`, [limit]);
    return res.rows.map(mapRun);
  }

  async getRun(id: string): Promise<MailnjoyCleanupRun | null> {
    await this.ensureSchema();
    const res = await this.deps.db.query(`${RUN_SELECT} WHERE id = $1`, [id]);
    return res.rows[0] ? mapRun(res.rows[0]) : null;
  }

  async getEligibleEstimate(): Promise<{ orangeWanadoo: number; otherDomains: number; total: number }> {
    const cutoff = new Date(this.deps.now().getTime() - this.deps.inactiveDays * 24 * 60 * 60 * 1000);
    const res = await this.deps.db.query<{ orange_cnt: string; other_cnt: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE lower(email) LIKE '%@orange.fr' OR lower(email) LIKE '%@wanadoo.fr') AS orange_cnt,
         COUNT(*) FILTER (WHERE lower(email) NOT LIKE '%@orange.fr' AND lower(email) NOT LIKE '%@wanadoo.fr') AS other_cnt
       FROM subscribers
       WHERE NOT (COALESCE(refs, ARRAY[]::text[]) @> ARRAY['DEL']::text[])
         AND (last_engaged_at IS NULL OR last_engaged_at < $1)`,
      [cutoff],
    );
    const orangeWanadoo = Number(res.rows[0]?.orange_cnt ?? 0);
    const otherDomains = Number(res.rows[0]?.other_cnt ?? 0);
    return { orangeWanadoo, otherDomains, total: orangeWanadoo + otherDomains };
  }

  async getStatus(options?: { includeEstimate?: boolean }): Promise<MailnjoyCleanupStatus> {
    await this.reapStaleRuns();
    const { config: cfg, source: configSource, updatedAt: settingsUpdatedAt, updatedBy: settingsUpdatedBy } =
      await this.resolveEffectiveConfig();
    const [currentRes, resumableRes, lastCompletedRes] = await Promise.all([
      this.deps.db.query(`${RUN_SELECT} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`),
      this.deps.db.query(`${RUN_SELECT} WHERE status IN ('paused', 'interrupted') ORDER BY started_at DESC LIMIT 1`),
      this.deps.db.query(`${RUN_SELECT} WHERE status = 'completed' ORDER BY completed_at DESC LIMIT 1`),
    ]);

    const current = currentRes.rows[0] ? mapRun(currentRes.rows[0]) : null;
    const resumable = resumableRes.rows[0] ? mapRun(resumableRes.rows[0]) : null;
    const lastCompleted = lastCompletedRes.rows[0] ? mapRun(lastCompletedRes.rows[0]) : null;

    let nextScheduledAt: string | null = null;
    if (cfg.configured && this.deps.autoEnabled && lastCompleted?.completedAt) {
      const nextMs = Date.parse(lastCompleted.completedAt) + this.deps.intervalDays * 24 * 60 * 60 * 1000;
      if (Number.isFinite(nextMs)) nextScheduledAt = new Date(nextMs).toISOString();
    }

    let eligibleEstimate: MailnjoyCleanupStatus["eligibleEstimate"] = null;
    if (options?.includeEstimate) {
      try {
        eligibleEstimate = await this.getEligibleEstimate();
      } catch (err: any) {
        logger.warn(`[MAILNJOY_CLEANUP] estimate query failed: ${err?.message || err}`);
      }
    }

    return {
      configured: cfg.configured,
      configSource,
      apiVersion: cfg.apiVersion,
      apiUrl: cfg.apiUrl,
      apiIdMasked: cfg.configured ? maskSecretValue(cfg.apiId) : null,
      hasApiSecret: Boolean(cfg.apiSecret),
      settingsUpdatedAt,
      settingsUpdatedBy,
      autoEnabled: this.deps.autoEnabled,
      intervalDays: this.deps.intervalDays,
      inactiveDays: this.deps.inactiveDays,
      concurrency: this.deps.concurrency,
      batchSize: this.deps.batchSize,
      current,
      resumable,
      lastCompleted,
      nextScheduledAt,
      eligibleEstimate,
    };
  }

  async startRun(options?: { triggeredBy?: string; waitForCompletion?: boolean }): Promise<{
    started: boolean;
    reason?: "not_configured" | "already_running";
    run: MailnjoyCleanupRun | null;
  }> {
    await this.reapStaleRuns();
    const { config: cfg } = await this.resolveEffectiveConfig();
    if (!cfg.configured) {
      return { started: false, reason: "not_configured", run: null };
    }

    const active = await this.deps.db.query(`${RUN_SELECT} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`);
    if (active.rows[0]) {
      return { started: false, reason: "already_running", run: mapRun(active.rows[0]) };
    }

    const acquired = await this.tryAcquireLease();
    if (!acquired) {
      const active2 = await this.deps.db.query(`${RUN_SELECT} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`);
      return { started: false, reason: "already_running", run: active2.rows[0] ? mapRun(active2.rows[0]) : null };
    }

    const cutoff = new Date(this.deps.now().getTime() - this.deps.inactiveDays * 24 * 60 * 60 * 1000);
    const inserted = await this.deps.db.query(
      `INSERT INTO mailnjoy_cleanup_runs (status, triggered_by, holder, phase, cursor_id, inactive_cutoff_at, heartbeat_at)
       VALUES ('running', $1, $2, 'orange_wanadoo', '', $3, NOW())
       RETURNING *`,
      [options?.triggeredBy ?? "manual", this.holder, cutoff],
    );
    const run = mapRun(inserted.rows[0]);
    logger.info(
      `[MAILNJOY_CLEANUP] Started run ${run.id} (triggeredBy=${run.triggeredBy}, cutoff=${run.inactiveCutoffAt}, version=${cfg.apiVersion})`,
    );

    const p = this.executeRunLoop(run.id).finally(() => {
      this.activePromise = null;
    });
    this.activePromise = p;
    if (options?.waitForCompletion) {
      await p;
      return { started: true, run: await this.getRun(run.id) };
    }
    return { started: true, run };
  }

  async resumeRun(options?: { runId?: string; triggeredBy?: string; waitForCompletion?: boolean }): Promise<{
    started: boolean;
    reason?: "not_configured" | "already_running" | "nothing_to_resume";
    run: MailnjoyCleanupRun | null;
  }> {
    await this.reapStaleRuns();
    const { config: cfg } = await this.resolveEffectiveConfig();
    if (!cfg.configured) {
      return { started: false, reason: "not_configured", run: null };
    }

    const active = await this.deps.db.query(`${RUN_SELECT} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`);
    if (active.rows[0]) {
      return { started: false, reason: "already_running", run: mapRun(active.rows[0]) };
    }

    const targetRes = options?.runId
      ? await this.deps.db.query(
          `${RUN_SELECT} WHERE id = $1 AND status IN ('paused', 'interrupted')`,
          [options.runId],
        )
      : await this.deps.db.query(
          `${RUN_SELECT} WHERE status IN ('paused', 'interrupted') ORDER BY started_at DESC LIMIT 1`,
        );

    if (!targetRes.rows[0]) {
      return { started: false, reason: "nothing_to_resume", run: null };
    }

    const acquired = await this.tryAcquireLease();
    if (!acquired) {
      return { started: false, reason: "already_running", run: null };
    }

    const targetId = String(targetRes.rows[0].id);
    const updated = await this.deps.db.query(
      `UPDATE mailnjoy_cleanup_runs
         SET status = 'running',
             holder = $2,
             pause_requested = FALSE,
             cancel_requested = FALSE,
             heartbeat_at = NOW(),
             last_error = NULL
       WHERE id = $1
       RETURNING *`,
      [targetId, this.holder],
    );
    const run = mapRun(updated.rows[0]);
    logger.info(
      `[MAILNJOY_CLEANUP] Resumed run ${run.id} at phase=${run.phase} cursor=${run.cursorId || "(start)"}`,
    );

    const p = this.executeRunLoop(run.id).finally(() => {
      this.activePromise = null;
    });
    this.activePromise = p;
    if (options?.waitForCompletion) {
      await p;
      return { started: true, run: await this.getRun(run.id) };
    }
    return { started: true, run };
  }

  async requestPause(runId?: string): Promise<MailnjoyCleanupRun | null> {
    await this.ensureSchema();
    const res = runId
      ? await this.deps.db.query(
          `UPDATE mailnjoy_cleanup_runs SET pause_requested = TRUE WHERE id = $1 AND status = 'running' RETURNING *`,
          [runId],
        )
      : await this.deps.db.query(
          `UPDATE mailnjoy_cleanup_runs SET pause_requested = TRUE WHERE status = 'running' RETURNING *`,
        );
    return res.rows[0] ? mapRun(res.rows[0]) : null;
  }

  async requestCancel(runId?: string): Promise<MailnjoyCleanupRun | null> {
    await this.ensureSchema();
    const res = runId
      ? await this.deps.db.query(
          `UPDATE mailnjoy_cleanup_runs
             SET cancel_requested = TRUE,
                 status = CASE WHEN status IN ('paused', 'interrupted') THEN 'cancelled' ELSE status END,
                 completed_at = CASE WHEN status IN ('paused', 'interrupted') THEN NOW() ELSE completed_at END
           WHERE id = $1 AND status IN ('running', 'paused', 'interrupted')
           RETURNING *`,
          [runId],
        )
      : await this.deps.db.query(
          `UPDATE mailnjoy_cleanup_runs
             SET cancel_requested = TRUE,
                 status = CASE WHEN status IN ('paused', 'interrupted') THEN 'cancelled' ELSE status END,
                 completed_at = CASE WHEN status IN ('paused', 'interrupted') THEN NOW() ELSE completed_at END
           WHERE status IN ('running', 'paused', 'interrupted')
           RETURNING *`,
        );
    return res.rows[0] ? mapRun(res.rows[0]) : null;
  }

  /**
   * Periodic tick for the quarterly scheduler:
   *   1. Auto-resumes a run interrupted by a PM2 restart / deploy (unless disabled).
   *   2. Starts a new run when >= `intervalDays` (default 90) have elapsed since
   *      the last completed run.
   */
  async runSchedulerTick(): Promise<{ action: "none" | "resumed" | "started"; runId?: string }> {
    const { config: cfg } = await this.resolveEffectiveConfig();
    if (!cfg.configured || !this.deps.autoEnabled) {
      return { action: "none" };
    }
    const status = await this.getStatus();
    if (status.current) return { action: "none" };

    // Auto-resume a run interrupted by a server restart (not a manual pause).
    if (status.resumable?.status === "interrupted") {
      const autoResume = process.env.MAILNJOY_AUTO_RESUME_INTERRUPTED?.trim().toLowerCase() !== "false";
      if (autoResume) {
        const res = await this.resumeRun({ runId: status.resumable.id, triggeredBy: "scheduler-resume" });
        if (res.started && res.run) return { action: "resumed", runId: res.run.id };
      }
      return { action: "none" };
    }

    // Never override a manually paused run.
    if (status.resumable?.status === "paused") {
      return { action: "none" };
    }

    if (isQuarterlyRunDue(status.lastCompleted?.completedAt ?? null, this.deps.intervalDays, this.deps.now())) {
      const res = await this.startRun({ triggeredBy: "quarterly-auto" });
      if (res.started && res.run) return { action: "started", runId: res.run.id };
    }

    return { action: "none" };
  }

  private async fetchNextBatch(
    phase: MailnjoyCleanupPhase,
    cursorId: string,
    cutoffIso: string,
  ): Promise<Array<{ id: string; email: string }>> {
    const domainFilter =
      phase === "orange_wanadoo"
        ? `(lower(email) LIKE '%@orange.fr' OR lower(email) LIKE '%@wanadoo.fr')`
        : `(lower(email) NOT LIKE '%@orange.fr' AND lower(email) NOT LIKE '%@wanadoo.fr')`;

    const res = await this.deps.db.query<{ id: string; email: string }>(
      `SELECT id, email
       FROM subscribers
       WHERE ${domainFilter}
         AND NOT (COALESCE(refs, ARRAY[]::text[]) @> ARRAY['DEL']::text[])
         AND (last_engaged_at IS NULL OR last_engaged_at < $1)
         AND ($2 = '' OR id > $2)
       ORDER BY id ASC
       LIMIT $3`,
      [cutoffIso, cursorId, this.deps.batchSize],
    );
    return res.rows;
  }

  private async checkOneWithRetry(email: string, cfg: MailnjoyConfig): Promise<MailnjoyCheckResult> {
    let attempt = 0;
    while (true) {
      try {
        return await this.deps.checkEmail(email, cfg);
      } catch (err) {
        if (err instanceof MailnjoyOutOfCreditsError || err instanceof MailnjoyAuthError) {
          throw err;
        }
        if (err instanceof MailnjoyRateLimitError) {
          attempt++;
          if (attempt > 4) throw err;
          await this.deps.sleep(err.retryAfterMs * attempt);
          continue;
        }
        attempt++;
        if (attempt > 2) throw err;
        await this.deps.sleep(1_000 * attempt);
      }
    }
  }

  private async executeRunLoop(runId: string): Promise<void> {
    const { config: cfg } = await this.resolveEffectiveConfig();
    try {
      while (true) {
        await this.renewLease();

        const runRowRes = await this.deps.db.query(`${RUN_SELECT} WHERE id = $1`, [runId]);
        if (!runRowRes.rows[0]) break;
        const run = mapRun(runRowRes.rows[0]);

        if (run.cancelRequested) {
          await this.deps.db.query(
            `UPDATE mailnjoy_cleanup_runs SET status = 'cancelled', completed_at = NOW(), heartbeat_at = NOW() WHERE id = $1`,
            [runId],
          );
          logger.info(`[MAILNJOY_CLEANUP] Run ${runId} cancelled after ${run.counters.checkedCount} checks`);
          break;
        }
        if (run.pauseRequested) {
          await this.deps.db.query(
            `UPDATE mailnjoy_cleanup_runs SET status = 'paused', pause_requested = FALSE, heartbeat_at = NOW() WHERE id = $1`,
            [runId],
          );
          logger.info(`[MAILNJOY_CLEANUP] Run ${runId} paused at phase=${run.phase} cursor=${run.cursorId}`);
          break;
        }

        if (run.phase === "done") {
          await this.deps.db.query(
            `UPDATE mailnjoy_cleanup_runs SET status = 'completed', completed_at = NOW(), heartbeat_at = NOW() WHERE id = $1`,
            [runId],
          );
          logger.info(
            `[MAILNJOY_CLEANUP] Run ${runId} completed: checked=${run.counters.checkedCount} delAdded=${run.counters.delAddedCount}`,
          );
          break;
        }

        const batch = await this.fetchNextBatch(run.phase, run.cursorId, run.inactiveCutoffAt);
        if (batch.length === 0) {
          const nextPhase: MailnjoyCleanupPhase = run.phase === "orange_wanadoo" ? "other_domains" : "done";
          await this.deps.db.query(
            `UPDATE mailnjoy_cleanup_runs SET phase = $2, cursor_id = '', heartbeat_at = NOW() WHERE id = $1`,
            [runId, nextPhase],
          );
          logger.info(`[MAILNJOY_CLEANUP] Run ${runId} finished phase ${run.phase} -> ${nextPhase}`);
          continue;
        }

        let checkedDelta = 0;
        let validDelta = 0;
        let hardBounceDelta = 0;
        let spamtrapDelta = 0;
        let riskyDelta = 0;
        let unknownDelta = 0;
        let errorDelta = 0;
        const delIds: string[] = [];
        let lastProcessedId = run.cursorId;
        let fatalStop: Error | null = null;

        // Process in bounded concurrency slices so `lastProcessedId` advances
        // strictly in keyset order and a credit/auth stop pauses cleanly right
        // before the unprocessed slice.
        for (let i = 0; i < batch.length; i += this.deps.concurrency) {
          const slice = batch.slice(i, i + this.deps.concurrency);
          const outcomes = await Promise.all(
            slice.map(async (sub) => {
              try {
                const result = await this.checkOneWithRetry(sub.email, cfg);
                return { sub, result, err: null as Error | null };
              } catch (err: any) {
                return { sub, result: null as MailnjoyCheckResult | null, err: err as Error };
              }
            }),
          );

          // Check if any item in the slice hit a fatal account-level stop.
          const fatal = outcomes.find(
            (o) =>
              o.err instanceof MailnjoyOutOfCreditsError ||
              o.err instanceof MailnjoyAuthError ||
              o.err instanceof MailnjoyRateLimitError,
          );

          for (const item of outcomes) {
            if (item.result) {
              checkedDelta++;
              if (item.result.verdict === "valid") validDelta++;
              else if (item.result.verdict === "hard_bounce") {
                hardBounceDelta++;
                delIds.push(item.sub.id);
              } else if (item.result.verdict === "spamtrap") {
                spamtrapDelta++;
                delIds.push(item.sub.id);
              } else if (item.result.verdict === "risky") riskyDelta++;
              else unknownDelta++;
              if (!fatal) lastProcessedId = item.sub.id;
            } else if (item.err && !fatal) {
              errorDelta++;
              lastProcessedId = item.sub.id;
            }
          }

          if (fatal?.err) {
            fatalStop = fatal.err;
            break;
          }
        }

        let delAddedDelta = 0;
        if (delIds.length > 0) {
          const upd = await this.deps.db.query(
            `UPDATE subscribers
               SET refs = array_append(COALESCE(refs, ARRAY[]::text[]), 'DEL')
             WHERE id = ANY($1::varchar[])
               AND NOT (COALESCE(refs, ARRAY[]::text[]) @> ARRAY['DEL']::text[])`,
            [delIds],
          );
          delAddedDelta = upd.rowCount ?? 0;
        }

        const isOrange = run.phase === "orange_wanadoo";
        await this.deps.db.query(
          `UPDATE mailnjoy_cleanup_runs
             SET cursor_id = $2,
                 checked_count = checked_count + $3,
                 valid_count = valid_count + $4,
                 hard_bounce_count = hard_bounce_count + $5,
                 spamtrap_count = spamtrap_count + $6,
                 del_added_count = del_added_count + $7,
                 risky_count = risky_count + $8,
                 unknown_count = unknown_count + $9,
                 error_count = error_count + $10,
                 orange_checked_count = orange_checked_count + $11,
                 orange_del_added_count = orange_del_added_count + $12,
                 heartbeat_at = NOW()
           WHERE id = $1`,
          [
            runId,
            lastProcessedId,
            checkedDelta,
            validDelta,
            hardBounceDelta,
            spamtrapDelta,
            delAddedDelta,
            riskyDelta,
            unknownDelta,
            errorDelta,
            isOrange ? checkedDelta : 0,
            isOrange ? delAddedDelta : 0,
          ],
        );

        if (fatalStop) {
          const nextStatus: MailnjoyCleanupRunStatus =
            fatalStop instanceof MailnjoyAuthError ? "failed" : "paused";
          await this.deps.db.query(
            `UPDATE mailnjoy_cleanup_runs
               SET status = $2,
                   last_error = $3,
                   heartbeat_at = NOW()
             WHERE id = $1`,
            [runId, nextStatus, fatalStop.message.slice(0, 500)],
          );
          logger.warn(`[MAILNJOY_CLEANUP] Run ${runId} stopped (${nextStatus}): ${fatalStop.message}`);
          break;
        }

        if (this.deps.batchPauseMs > 0) {
          await this.deps.sleep(this.deps.batchPauseMs);
        }
      }
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] Run ${runId} failed: ${err?.message || err}`);
      await this.deps.db
        .query(
          `UPDATE mailnjoy_cleanup_runs SET status = 'failed', last_error = $2, heartbeat_at = NOW() WHERE id = $1`,
          [runId, String(err?.message || err).slice(0, 500)],
        )
        .catch(() => {});
    } finally {
      await this.releaseLease();
    }
  }
}

let defaultService: MailnjoyCleanupService | null = null;
let schedulerTimer: NodeJS.Timeout | null = null;
let bootTimer: NodeJS.Timeout | null = null;

export function getMailnjoyCleanupService(): MailnjoyCleanupService {
  if (!defaultService) defaultService = new MailnjoyCleanupService();
  return defaultService;
}

export async function startMailnjoyCleanupScheduler(): Promise<void> {
  const svc = getMailnjoyCleanupService();
  try {
    await svc.ensureSchema();
    await svc.reapStaleRuns();
  } catch (err: any) {
    logger.error(`[MAILNJOY_CLEANUP] bootstrap failed: ${err?.message || err}`);
    return;
  }

  if (schedulerTimer) return;
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  bootTimer = setTimeout(() => {
    void svc.runSchedulerTick().catch((err: any) => {
      logger.warn(`[MAILNJOY_CLEANUP] boot scheduler tick failed: ${err?.message || err}`);
    });
  }, 2 * 60 * 1000);
  bootTimer.unref?.();

  schedulerTimer = setInterval(() => {
    void svc.runSchedulerTick().catch((err: any) => {
      logger.warn(`[MAILNJOY_CLEANUP] periodic scheduler tick failed: ${err?.message || err}`);
    });
  }, SIX_HOURS_MS);
  schedulerTimer.unref?.();
}

export function stopMailnjoyCleanupScheduler(): void {
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
