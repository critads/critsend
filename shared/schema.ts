import { sql, relations } from "drizzle-orm";
import { pgTable, text, varchar, integer, boolean, timestamp, jsonb, index, uniqueIndex, date, bigint, bigserial, check, primaryKey, doublePrecision, type AnyPgColumn } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Subscribers table - optimized for millions of records with proper indexing
export const subscribers = pgTable("subscribers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: text("email").notNull().unique(),
  tags: text("tags").array().notNull().default(sql`ARRAY[]::text[]`),
  refs: text("refs").array().notNull().default(sql`ARRAY[]::text[]`),
  ipAddress: text("ip_address"),
  importDate: timestamp("import_date").notNull().defaultNow(),
  suppressedUntil: timestamp("suppressed_until"),
  lastEngagedAt: timestamp("last_engaged_at"),
  // Marketing Pressure Guard (Task #144). Stamped (NOW()) by the atomic CAS
  // in pressureGuardReserveSendSlots whenever a contact is reserved for a
  // send. Used to enforce a hard 6h gap between any two emails to the same
  // contact across ALL campaigns. NULL = no record (treated as eligible).
  // No backfill on bootstrap — pre-#144 sends are not retro-protected.
  lastSentAt: timestamp("last_sent_at"),
}, (table) => ({
  emailIdx: index("email_idx").on(table.email),
  emailLowerIdx: index("subscribers_email_lower_idx").on(sql`lower(email)`),
  tagsGinIdx: index("tags_gin_idx").using("gin", table.tags),
  refsGinIdx: index("refs_gin_idx").using("gin", table.refs),
  // Segment DSL filters (imported_before/after/between, days_ago) and the
  // preview ORDER BY import_date DESC both hit this column on the full table.
  // Prod: create with CREATE INDEX CONCURRENTLY (same name) BEFORE deploying.
  importDateIdx: index("subscribers_import_date_idx").on(table.importDate),
}));

export const subscribersRelations = relations(subscribers, ({ many }) => ({
  stats: many(campaignStats),
}));

// Segments table
export const segments = pgTable("segments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  description: text("description"),
  rules: jsonb("rules").notNull().default(sql`'[]'::jsonb`),
  cachedCount: integer("cached_count"),
  exclusionVersion: integer("exclusion_version").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// The Brands directory is intentionally independent from campaign subjects and
// segment rules.  A brand may have many refs, and a ref may be shared by many
// brands, so the only uniqueness rule is the exact (name, ref) pair.
export const brands = pgTable("brands", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: varchar("name", { length: 255 }).notNull(),
  ref: varchar("ref", { length: 255 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  nameRefUnique: uniqueIndex("brands_name_ref_unique").on(table.name, table.ref),
  createdAtIdx: index("brands_created_at_idx").on(table.createdAt),
  nameLowerIdx: index("brands_name_lower_idx").on(sql`lower(${table.name})`),
  refLowerIdx: index("brands_ref_lower_idx").on(sql`lower(${table.ref})`),
}));

// A single global presentation claim per canonical client IP. Only the
// SHA-256 digest is persisted; this table is intentionally independent of
// unsubscribe tokens and campaigns.
export const unsubscribeContinueClaims = pgTable("unsubscribe_continue_claims", {
  ipHash: varchar("ip_hash", { length: 64 }).primaryKey(),
  claimedAt: timestamp("claimed_at").notNull().defaultNow(),
});

const brandFieldSchema = z.string()
  .trim()
  .min(1, "must not be empty")
  .max(255, "must be 255 characters or fewer")
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "must not contain control characters");

export const insertBrandSchema = z.object({
  name: brandFieldSchema,
  ref: brandFieldSchema,
});

export type Brand = typeof brands.$inferSelect;
export type InsertBrand = z.infer<typeof insertBrandSchema>;

// Persisted, server-authoritative ref-affinity analyses. Declared here (rather
// than only in a hand-written migration) so drizzle-kit push creates it on new
// deployments.
export const segmentRefSimilarityAnalyses = pgTable("segment_ref_similarity_analyses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sourceRef: text("source_ref").notNull(),
  result: jsonb("result").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  sourceCreatedIdx: index("segment_ref_similarity_analyses_source_created_idx")
    .on(table.sourceRef, table.createdAt.desc()),
}));

// Task #304: tracked "Smart segment" analyses. One row per analysis job:
// request parameters, the deterministic evidence dossier, the validated AI
// proposal (with server recounts/projections), model/prompt provenance, token
// usage and the segments materialised from it. `fingerprint` identifies an
// identical request (brand key + family + objective + cap) for 6 h reuse.
export const smartSegmentAnalyses = pgTable("smart_segment_analyses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  fingerprint: varchar("fingerprint", { length: 128 }).notNull(),
  status: varchar("status", { length: 16 }).notNull().default("queued"),
  stage: varchar("stage", { length: 32 }).notNull().default("brand_history"),
  progress: integer("progress").notNull().default(0),
  error: text("error"),
  errorCode: varchar("error_code", { length: 64 }),
  params: jsonb("params").notNull(),
  evidence: jsonb("evidence"),
  proposal: jsonb("proposal"),
  model: varchar("model", { length: 128 }),
  promptVersion: varchar("prompt_version", { length: 32 }),
  tokenUsage: jsonb("token_usage"),
  createdSegments: jsonb("created_segments").notNull().default(sql`'[]'::jsonb`),
  createdBy: varchar("created_by", { length: 255 }),
  /** Process that inserted the row (diagnostics); liveness is heartbeat_at. */
  owner: varchar("owner", { length: 255 }),
  heartbeatAt: timestamp("heartbeat_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  fingerprintCreatedIdx: index("smart_segment_analyses_fingerprint_created_idx")
    .on(table.fingerprint, table.createdAt.desc()),
  statusIdx: index("smart_segment_analyses_status_idx").on(table.status),
}));

export type SmartSegmentAnalysisRow = typeof smartSegmentAnalyses.$inferSelect;

// Task #315: persisted « similar brands » lookups of the Smart segment wizard.
// One row per (prompt version, brand name, brand refs) answer of the model —
// the web-search call takes tens of seconds and is billed, so the same brand
// is not searched again for weeks unless the operator asks to refresh.
export const smartSegmentSimilarBrandAnalyses = pgTable("smart_segment_similar_brand_analyses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  brandKey: varchar("brand_key", { length: 512 }).notNull(),
  result: jsonb("result").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  brandKeyCreatedIdx: index("smart_segment_similar_brand_analyses_key_created_idx")
    .on(table.brandKey, table.createdAt.desc()),
}));

// Task #257: externally supplied SHA-256 suppression values. Only hashes from
// the uploaded CSV are stored here; subscriber email hashes are computed in
// SQL while evaluating an audience and are never persisted.
export const segmentExclusionHashes = pgTable("segment_exclusion_hashes", {
  segmentId: varchar("segment_id").notNull().references(() => segments.id, { onDelete: "cascade" }),
  emailHash: varchar("email_hash", { length: 64 }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.segmentId, table.emailHash] }),
  hashIdx: index("segment_exclusion_hashes_hash_idx").on(table.emailHash),
}));

// MTA (Mail Transfer Agent) settings
export const mtas = pgTable("mtas", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  hostname: text("hostname"),
  port: integer("port").notNull().default(587),
  username: text("username"),
  password: text("password"),
  trackingDomain: text("tracking_domain"),
  openTrackingDomain: text("open_tracking_domain"),
  imageHostingDomain: text("image_hosting_domain"), // Domain for locally hosted email images
  fromName: text("from_name").notNull().default(""),
  fromEmail: text("from_email").notNull().default(""),
  isActive: boolean("is_active").notNull().default(true),
  mode: text("mode").notNull().default("real"), // "real" or "nullsink"
  protocol: text("protocol").notNull().default("STARTTLS"), // SSL | TLS | STARTTLS | NONE
  simulatedLatencyMs: integer("simulated_latency_ms").default(0), // Latency to simulate for nullsink
  failureRate: integer("failure_rate").default(0), // Percentage of simulated failures (0-100)
  unsubscribeText: text("unsubscribe_text").default("Unsubscribe"), // Default footer unsubscribe link text
  companyAddress: text("company_address"), // Default footer company address (CAN-SPAM)
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Orange Test — one row per automated deliverability test of an MTA: the raw
// Plain Test is sent to the Orange mailbox and the mailbox is polled (up to
// the listening window) for the message, whose `X-me-spamlevel` header gives
// the verdict. Also created idempotently at startup (server/orange-test-bootstrap.ts)
// and mirrored in migrations/0009_mta_orange_tests.sql. timestamptz on
// purpose: the rows are read back by raw SQL and by Drizzle alike.
export const mtaOrangeTests = pgTable("mta_orange_tests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  mtaId: varchar("mta_id").notNull().references(() => mtas.id, { onDelete: "cascade" }),
  /** Unique reference written in the Message-ID and the `Ref:` body line. */
  reference: varchar("reference", { length: 64 }).notNull(),
  messageId: varchar("message_id", { length: 255 }).notNull(),
  /** sending | waiting | done | failed | not_received */
  status: varchar("status", { length: 16 }).notNull().default("sending"),
  /** GOOD | SPAM | BLOCKED | UNKNOWN | NOT_RECEIVED — null while pending or failed. */
  verdict: varchar("verdict", { length: 16 }),
  spamLevelRaw: text("spam_level_raw"),
  /** inbox | junk */
  foundIn: varchar("found_in", { length: 16 }),
  foundFolder: text("found_folder"),
  /** message-id | text | fallback */
  matchedBy: varchar("matched_by", { length: 16 }),
  rawHeaders: jsonb("raw_headers"),
  mailbox: varchar("mailbox", { length: 255 }).notNull(),
  fromEmail: text("from_email").notNull(),
  requestedBy: varchar("requested_by", { length: 255 }),
  sendError: jsonb("send_error"),
  sendNote: text("send_note"),
  lastCheckError: text("last_check_error"),
  lastCheckAt: timestamp("last_check_at", { withTimezone: true }),
  pollCount: integer("poll_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  nextPollAt: timestamp("next_poll_at", { withTimezone: true }),
  deadlineAt: timestamp("deadline_at", { withTimezone: true }),
  receivedAt: timestamp("received_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  referenceIdx: uniqueIndex("mta_orange_tests_reference_idx").on(table.reference),
  mtaCreatedIdx: index("mta_orange_tests_mta_created_idx").on(table.mtaId, table.createdAt.desc()),
  /** One pending test per MTA, enforced by the database. */
  pendingPerMtaIdx: uniqueIndex("mta_orange_tests_pending_mta_idx")
    .on(table.mtaId)
    .where(sql`status IN ('sending', 'waiting')`),
  dueIdx: index("mta_orange_tests_due_idx")
    .on(table.nextPollAt)
    .where(sql`status IN ('sending', 'waiting')`),
}));

export type MtaOrangeTestRow = typeof mtaOrangeTests.$inferSelect;

// Orange Test — health of the Orange mailbox connection (one row per mailbox),
// written by the checker after every IMAP session and shown on /mtas so an
// unreadable mailbox is never mistaken for a blocked MTA. Mirrored in
// migrations/0010_mta_orange_mailbox_health.sql and the startup bootstrap.
export const mtaOrangeMailboxHealth = pgTable("mta_orange_mailbox_health", {
  mailbox: varchar("mailbox", { length: 255 }).primaryKey(),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  /** AUTH | NETWORK | TIMEOUT | IMAP | UNKNOWN */
  lastErrorClass: varchar("last_error_class", { length: 16 }),
  /** Scrubbed by the reader: never contains the password. */
  lastErrorMessage: text("last_error_message"),
  /** Start of the current failure streak; null while healthy. */
  failingSince: timestamp("failing_since", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  /** Throttle of the "mailbox still failing" warning log (once per hour, all instances). */
  lastWarnedAt: timestamp("last_warned_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type MtaOrangeMailboxHealthRow = typeof mtaOrangeMailboxHealth.$inferSelect;

// Null-sink captures - logs emails captured during test campaigns
export const nullsinkCaptures = pgTable("nullsink_captures", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id),
  subscriberId: varchar("subscriber_id").references(() => subscribers.id),
  mtaId: varchar("mta_id").references(() => mtas.id),
  fromEmail: text("from_email").notNull(),
  toEmail: text("to_email").notNull(),
  subject: text("subject").notNull(),
  messageSize: integer("message_size").default(0), // Size in bytes
  htmlBody: text("html_body"),
  status: text("status").notNull().default("captured"), // captured, simulated_failure
  handshakeTimeMs: integer("handshake_time_ms").default(0),
  totalTimeMs: integer("total_time_ms").default(0),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
}, (table) => ({
  campaignIdx: index("nullsink_captures_campaign_idx").on(table.campaignId),
  timestampIdx: index("nullsink_captures_timestamp_idx").on(table.timestamp),
}));

// Email headers
export const emailHeaders = pgTable("email_headers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  value: text("value").notNull(),
  isDefault: boolean("is_default").notNull().default(false),
});

// Campaigns
export const campaigns = pgTable("campaigns", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  // Owner of the campaign. Nullable for historical rows created before
  // this column existed (the original schema had no per-campaign owner
  // and ownership was implicit / single-tenant). Referenced by:
  //   - POST /api/campaigns/:id/urgent (server/routes/campaigns.ts) —
  //     admin-or-owner gate for the operator-grade pressure bypass.
  //   - GET  /api/campaigns/:id/queue   (server/routes/pressure.ts) —
  //     same gate for the per-campaign pressure-queue inspector.
  // When NULL, the routes treat the campaign as "no enforced owner"
  // and only the admin check applies (a non-admin authenticated user
  // is NOT blocked, which matches the legacy single-tenant behaviour).
  // 2026-05-23: column added to the schema after a production incident
  // where `/urgent` returned 500 because the prod DB lacked the column
  // referenced by the route. Bootstrap migration in
  // `ensurePressureGuardEssentialSchema` (pressure-guard.ts) creates
  // it idempotently on any DB that's still missing it.
  userId: varchar("user_id"),
  name: text("name").notNull(),
  mtaId: varchar("mta_id").references(() => mtas.id),
  segmentId: varchar("segment_id").references(() => segments.id),
  // Optional second segment whose subscribers are SUBTRACTED from the main
  // audience at send time (Task #138). Composition is pure SQL: the sender
  // ANDs `NOT (excludeSegment WHERE)` onto the include segment's WHERE
  // clause — no temp tables, no snapshots. Self-exclusion (same id on both
  // sides) is rejected at the API and short-circuits to 0 in the repo.
  excludeSegmentId: varchar("exclude_segment_id").references(() => segments.id, { onDelete: "set null" }),
  fromName: text("from_name").notNull(),
  fromEmail: text("from_email").notNull(),
  replyEmail: text("reply_email"),
  subject: text("subject").notNull(),
  preheader: text("preheader"),
  htmlContent: text("html_content").notNull(),
  trackClicks: boolean("track_clicks").notNull().default(true),
  trackOpens: boolean("track_opens").notNull().default(true),
  unsubscribeText: text("unsubscribe_text").default("Unsubscribe"),
  companyAddress: text("company_address"),
  sendingSpeed: text("sending_speed").notNull().default("medium"),
  scheduledAt: timestamp("scheduled_at"),
  status: text("status").notNull().default("draft"),
  pauseReason: text("pause_reason"),
  retryUntil: timestamp("retry_until"),
  openTag: text("open_tag"),
  clickTag: text("click_tag"),
  unsubscribeTag: text("unsubscribe_tag"),
  sentCount: integer("sent_count").notNull().default(0),
  pendingCount: integer("pending_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  // Cached timestamp of the most recent successful send for this campaign,
  // maintained by `bulkFinalizeSends` / `finalizeSend`. Replaces the
  // catastrophic correlated subquery `(SELECT MAX(sent_at) FROM campaign_sends
  // WHERE campaign_id = c.id)` that scanned the 67M-row `campaign_sends`
  // table once per active campaign on every dashboard / ghost-sweep call.
  // The ghost-sweep mid-flight reaper and the stuck-campaign diagnosis
  // endpoint both read this column instead. Drift-tolerant: if the column
  // lags slightly behind a live send, the mid-flight reaper just retries
  // the check on its next 60s tick — it's only used as a "no progress for
  // N minutes" signal, never as authoritative analytics. Bootstrap
  // migration is in server/index.ts.
  lastSendAt: timestamp("last_send_at"),
  // First successful send for this campaign. Unlike started_at, this is never
  // reset on an auto-resume/restart, so it is safe for time-since-first-send
  // operational checks such as the low-open-rate alert.
  firstSendAt: timestamp("first_send_at"),
  autoRetryCount: integer("auto_retry_count").notNull().default(0),
  // Cached engagement counters — maintained by the tracking-buffer flush
  // transaction (live increments) and re-derived by the counter-drift
  // reconciler. Powers the /campaigns list page so it can render real
  // Opens/Clicks/Unsubs/Plaintes without aggregating campaign_stats on every
  // page load. See server/tracking-buffer.ts and server/workers/counter-reconciler.ts.
  uniqueOpensCount: integer("unique_opens_count").notNull().default(0),
  totalOpensCount: integer("total_opens_count").notNull().default(0),
  uniqueClicksCount: integer("unique_clicks_count").notNull().default(0),
  totalClicksCount: integer("total_clicks_count").notNull().default(0),
  unsubscribesCount: integer("unsubscribes_count").notNull().default(0),
  complaintsCount: integer("complaints_count").notNull().default(0),
  orangeWanadooSentCount: integer("orange_wanadoo_sent_count").notNull().default(0),
  orangeWanadooComplaintsCount: integer("orange_wanadoo_complaints_count").notNull().default(0),
  // Marketing Pressure Guard (Task #144). Cumulative count of send attempts
  // that were *deferred* (rescheduled to a later time) because the recipient
  // had received an email from another campaign within the 6h pressure
  // window. Each defer event increments by 1, so a contact deferred twice
  // counts as 2. Live count of currently-pending deferred rows is computed
  // ad-hoc via campaign_sends WHERE status='pending' AND eligible_at IS NOT NULL.
  // Lifetime tally of defer events for this campaign (each time a CAS
  // loser was scheduled into the deferred queue, this counter increments
  // by 1; it is NOT decremented when the deferred row eventually
  // dispatches). To get the live deferred-queue size, query
  // `SELECT COUNT(*) FROM campaign_sends WHERE campaign_id=:id AND
  //  status='pending' AND eligible_at IS NOT NULL`. The admin/per-campaign
  // queue endpoints expose both numbers (lifetime_defers + live size).
  deferredCount: integer("deferred_count").notNull().default(0),
  // Pressure-guard contract column. We do NOT skip pressure-blocked sends
  // (they are deferred and drained later), so this counter remains 0 in
  // the current implementation; the column is kept for spec/contract
  // compatibility and future "skip" semantics if the policy ever changes.
  skippedPressureCount: integer("skipped_pressure_count").notNull().default(0),
  // Snowball Auto-Throttle (Task #154/#156). Cumulative count of times the
  // per-campaign snowball auto-throttle engaged in `campaign-sender.ts`
  // (deferred/processed ratio crossed PRESSURE_RATIO_THROTTLE_THRESHOLD
  // while at least PRESSURE_RATIO_THROTTLE_MIN_DEFERRED rows were
  // deferred). Persisted on the campaign row so the UI can surface
  // "Throttled N times" on the campaign detail page even after process
  // restarts (Prometheus counters are in-memory and reset on each
  // pm2 reload, and live in a different process from the API server).
  snowballThrottledCount: integer("snowball_throttled_count").notNull().default(0),
  // Marketing Pressure Guard — Aging cap (Task #169). Cumulative count of
  // sends that were force-dispatched because their first_deferred_at had
  // aged past PRESSURE_MAX_DEFER_HOURS (default 72h) — i.e. the 6h gap
  // check was bypassed at the drain. Hard-stops (BCK, unsubscribe,
  // suppressed_until) are still honoured. Persisted on the campaign row
  // so the UI can show "force-aged: N" even after PM2 reloads (Prom
  // counters are in-memory and reset on restart, and live in another
  // process from the API server).
  agedForcedCount: integer("aged_forced_count").notNull().default(0),
  // ── Urgent mode (2026-05-22) ────────────────────────────────────────
  // When TRUE, `pressureGuardReserveSendSlots` bypasses BOTH the 6h
  // marketing-pressure check (subscribers.last_sent_at + window <= NOW())
  // AND the `blocked_by_older` FIFO check across campaigns. Every
  // pending row in this campaign becomes immediately eligible and the
  // CAS stamps last_sent_at = NOW() unconditionally. Set via
  //   POST /api/campaigns/:id/urgent
  // (which also NULLs subscribers.last_sent_at for all pending rows
  // and flushes eligible_at -> NOW() in one transaction).
  // RISK: opens a window where this campaign can double-send a contact
  // that just received another campaign's email <6h ago, and starves
  // older campaigns of their FIFO claim. Reserved for operator
  // intervention on time-critical sends. Persisted on the row so the
  // bypass survives PM2 restarts until the operator explicitly clears
  // it (or the campaign completes).
  urgentMode: boolean("urgent_mode").notNull().default(false),
  // Foreign key to the most recent urgent-flush job for this campaign.
  // Set by POST /api/campaigns/:id/urgent when it queues an async flush
  // job. Cleared on /end / completion / /retry-failed / /requeue along
  // with `urgent_mode`. Used by the UI to surface "Flush in progress…"
  // and by the campaigns list to compute a per-row progress badge
  // without an extra query per row. NULL = no flush has ever been
  // queued for this campaign (or it was cleared on lifecycle reset).
  // 2026-05-23: introduced together with the async urgent-flush
  // pipeline that replaced the synchronous 68k-row UPDATE which
  // saturated the Neon pool during the 2026-05-23 incident.
  urgentFlushJobId: varchar("urgent_flush_job_id"),
  // ── Auto-resend to openers (36h follow-up) ──────────────────────────
  // parentCampaignId: when set, this campaign is a follow-up child sent only
  //   to subscribers who opened the parent. Audience iteration in
  //   server/services/campaign-sender.ts uses this column to switch from a
  //   segment-cursor scan to an openers-of-parent scan.
  // followUpEnabled / followUpDelayHours: configured on the ORIGINAL/parent
  //   campaign in the wizard (Step 5). Default delay = 36h.
  // followUpScheduledAt: stamped by campaign-sender.ts when the parent
  //   completes (now() + delayHours). The follow-up spawner worker
  //   (server/workers.ts pollFollowUpCampaigns) polls this column.
  // followUpCampaignId: set after the spawner creates the child, links
  //   parent→child for fast UI rendering and idempotency.
  // Self-FK with ON DELETE RESTRICT — Drizzle requires a callback for
  // self-references so the table object exists at the time of resolution.
  // RESTRICT (vs CASCADE) is intentional: deleting a parent that still
  // has a child must be blocked at the DB level too, not only by the
  // FollowUpPendingError check in routes/campaigns.ts. This guarantees
  // referential integrity even if a future code path bypasses the route.
  parentCampaignId: varchar("parent_campaign_id").references((): AnyPgColumn => campaigns.id, { onDelete: "restrict" }),
  followUpEnabled: boolean("follow_up_enabled").notNull().default(false),
  followUpDelayHours: integer("follow_up_delay_hours").notNull().default(36),
  // Optional override for the follow-up child's subject. If null, the spawner
  // copies the parent's subject (often prefixed by the user via the wizard).
  followUpSubject: text("follow_up_subject"),
  followUpScheduledAt: timestamp("follow_up_scheduled_at"),
  followUpCampaignId: varchar("follow_up_campaign_id"),
  // ── Step-by-step sending (Task #242) ────────────────────────────────
  // Optional per-campaign limit: auto-pause after X emails are processed
  // (raw count: sent + failed + pressure-guard-deferred). NULL = no limit,
  // meaning the campaign runs until the entire segment is exhausted.
  //
  // `stepProcessedCount` accumulates contacts processed in the CURRENT step
  // only; it is reset to 0 on every resume so the next step starts fresh.
  // On auto-pause the sender writes pause_reason='step_limit'.
  //
  // On resume of a step_limit campaign the UI asks the operator to either
  // (a) "finish" (clears stepSendLimit → runs to end) or
  // (b) "continue" with a new X (resets stepProcessedCount, keeps/updates
  //     stepSendLimit, re-pauses at next X).
  stepSendLimit: integer("step_send_limit"),
  stepProcessedCount: integer("step_processed_count").notNull().default(0),
  // Fencing token for sender ownership. Deliberate reopen transitions bump it;
  // crash retries that remain in `sending` retain it.
  stepExecutionVersion: integer("step_execution_version").notNull().default(0),
  // Cursor position (last subscriber id processed) saved at auto-pause so
  // the next step resumes from where it left off rather than re-scanning from
  // the beginning.  Null means start from the beginning.
  stepCursorId: varchar("step_cursor_id", { length: 36 }),
  // Optional two-phase audience order. Planning freezes both the click window
  // and the selected warm-recipient IDs before any SMTP dispatch.
  prioritizeActiveClickers: boolean("prioritize_active_clickers").notNull().default(false),
  warmEngagementCutoff: timestamp("warm_engagement_cutoff"),
  warmEligibleCount: integer("warm_eligible_count"),
  warmClickerCount: integer("warm_clicker_count"),
  warmCap: integer("warm_cap"),
  warmPhase: text("warm_phase"),
  warmCursorId: varchar("warm_cursor_id", { length: 36 }),
  // Durable proof that this execution generation reached EOF in the normal
  // audience iterator. Completion workers gate warm campaigns on this marker.
  warmAudienceExhaustedAt: timestamp("warm_audience_exhausted_at"),
  // Immutable copy of every resolved-ref "similar to" block used by this
  // campaign. Subscriber membership remains dynamic, but a segment refresh
  // cannot change the selected affinity refs during a resume.
  similaritySnapshot: jsonb("similarity_snapshot").default(sql`'{}'::jsonb`),
  // Optional acquisition pool injection (opt-in per campaign, default OFF,
  // default 1% of main audience). Snapshot reservation runs atomically once
  // per campaign and is tracked via acquisition_pool_sends.
  acquisitionPoolEnabled: boolean("acquisition_pool_enabled").notNull().default(false),
  acquisitionPoolPercent: doublePrecision("acquisition_pool_percent").notNull().default(1),
  acquisitionPoolReservedCount: integer("acquisition_pool_reserved_count").notNull().default(0),
  acquisitionPoolPhase: varchar("acquisition_pool_phase", { length: 16 }),
  acquisitionPoolCursorId: varchar("acquisition_pool_cursor_id", { length: 36 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (table) => ({
  // Partial unique index: a parent can spawn at most ONE follow-up child.
  // Used by the spawner to detect dupes via INSERT...ON CONFLICT DO NOTHING
  // patterns and by the cleanup paths to find the (possibly absent) child.
  parentCampaignUniqueIdx: uniqueIndex("campaigns_parent_campaign_unique_idx")
    .on(table.parentCampaignId)
    .where(sql`parent_campaign_id IS NOT NULL`),
  // Partial index for the follow-up spawner poll (every 60s on the worker).
  // Only includes campaigns with the feature ENABLED and no child spawned yet,
  // so the index stays tiny even at scale.
  followUpScheduleIdx: index("campaigns_follow_up_schedule_idx")
    .on(table.followUpScheduledAt)
    .where(sql`follow_up_enabled = true AND follow_up_campaign_id IS NULL AND follow_up_scheduled_at IS NOT NULL`),
  firstSendAtIdx: index("campaigns_first_send_at_idx")
    .on(table.firstSendAt)
    .where(sql`first_send_at IS NOT NULL AND sent_count > 0`),
  orangeWanadooReconcileCursorIdx: index("campaigns_ow_reconcile_cursor_idx")
    .on(table.createdAt, table.id)
    .where(sql`status IN ('failed', 'completed', 'sent', 'cancelled')`),
}));

export const orangeWanadooCounterReconcileState = pgTable("orange_wanadoo_counter_reconcile_state", {
  singleton: boolean("singleton").primaryKey().notNull().default(true),
  // Existing state rows must enter as v1 so bootstrap can reset incompatible
  // checkpoints before tagging them as v2. Fresh rows are promoted immediately.
  algorithmVersion: integer("algorithm_version").notNull().default(1),
  cursorCreatedAt: timestamp("cursor_created_at"),
  cursorId: text("cursor_id"),
  activeCampaignId: text("active_campaign_id"),
  activeCampaignCreatedAt: timestamp("active_campaign_created_at"),
  sendCursorSubscriberId: text("send_cursor_subscriber_id"),
  statsCursorSubscriberId: text("stats_cursor_subscriber_id"),
  phase: text("phase").notNull().default("sends"),
  baselineSent: integer("baseline_sent").notNull().default(0),
  baselineComplaints: integer("baseline_complaints").notNull().default(0),
  accumulatedSent: bigint("accumulated_sent", { mode: "number" }).notNull().default(0),
  accumulatedTotalSent: bigint("accumulated_total_sent", { mode: "number" }).notNull().default(0),
  accumulatedComplaints: bigint("accumulated_complaints", { mode: "number" }).notNull().default(0),
  totalRowsExamined: bigint("total_rows_examined", { mode: "number" }).notNull().default(0),
  totalCampaignsCompleted: bigint("total_campaigns_completed", { mode: "number" }).notNull().default(0),
  totalCampaignsFixed: bigint("total_campaigns_fixed", { mode: "number" }).notNull().default(0),
  totalRetentionPreserved: bigint("total_retention_preserved", { mode: "number" }).notNull().default(0),
  totalErrors: bigint("total_errors", { mode: "number" }).notNull().default(0),
  lastSuccessAt: timestamp("last_success_at"),
  lastErrorAt: timestamp("last_error_at"),
  completedAt: timestamp("completed_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  singletonCheck: check("orange_wanadoo_counter_reconcile_singleton_check", sql`${table.singleton}`),
}));

export const campaignsRelations = relations(campaigns, ({ one, many }) => ({
  mta: one(mtas, {
    fields: [campaigns.mtaId],
    references: [mtas.id],
  }),
  segment: one(segments, {
    fields: [campaigns.segmentId],
    references: [segments.id],
  }),
  stats: many(campaignStats),
  audienceSegments: many(campaignSegments),
  exclusionSegments: many(campaignExclusionSegments),
}));

// Ordered inclusion audience for a campaign. `campaigns.segment_id` remains
// the first (legacy) selection so older clients and integrations continue to
// work; this table is the canonical multi-segment representation.
export const campaignSegments = pgTable("campaign_segments", {
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
  segmentId: varchar("segment_id").notNull().references(() => segments.id, { onDelete: "restrict" }),
  position: integer("position").notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.campaignId, table.segmentId], name: "campaign_segments_pkey" }),
  orderIdx: uniqueIndex("campaign_segments_campaign_position_idx").on(table.campaignId, table.position),
}));

export const campaignSegmentsRelations = relations(campaignSegments, ({ one }) => ({
  campaign: one(campaigns, { fields: [campaignSegments.campaignId], references: [campaigns.id] }),
  segment: one(segments, { fields: [campaignSegments.segmentId], references: [segments.id] }),
}));

// Ordered exclusion segments for a campaign. Every listed segment is
// SUBTRACTED from the inclusion audience at send time (AND NOT for each one).
// `campaigns.exclude_segment_id` mirrors the first row for older readers;
// this table is the canonical multi-exclusion representation. Like audience
// rows, exclusion rows RESTRICT segment deletion: a sender keeps the exclusion
// ids in memory for the whole run and silently skips segments it can no
// longer compile, so cascading the delete would let later batches reach
// subscribers the operator explicitly excluded.
export const campaignExclusionSegments = pgTable("campaign_exclusion_segments", {
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
  segmentId: varchar("segment_id").notNull().references(() => segments.id, { onDelete: "restrict" }),
  position: integer("position").notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.campaignId, table.segmentId], name: "campaign_exclusion_segments_pkey" }),
  orderIdx: uniqueIndex("campaign_exclusion_segments_campaign_position_idx").on(table.campaignId, table.position),
}));

export const campaignExclusionSegmentsRelations = relations(campaignExclusionSegments, ({ one }) => ({
  campaign: one(campaigns, { fields: [campaignExclusionSegments.campaignId], references: [campaigns.id] }),
  segment: one(segments, { fields: [campaignExclusionSegments.segmentId], references: [segments.id] }),
}));

// Frozen warm-start membership. Only the capped set is materialized, keeping
// storage bounded at 50k rows per enabled campaign while making later clicks
// and audience edits unable to alter the first-pass membership.
export const campaignWarmRecipients = pgTable("campaign_warm_recipients", {
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
  subscriberId: varchar("subscriber_id").notNull().references(() => subscribers.id, { onDelete: "cascade" }),
}, (table) => ({
  pk: primaryKey({ columns: [table.campaignId, table.subscriberId] }),
  subscriberIdx: index("campaign_warm_recipients_subscriber_idx").on(table.subscriberId),
}));

// Campaign statistics (opens, clicks)
export const campaignStats = pgTable("campaign_stats", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  subscriberId: varchar("subscriber_id").notNull().references(() => subscribers.id, { onDelete: 'cascade' }),
  type: text("type").notNull(),
  link: text("link"),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
  // Enriched tracking fields
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  country: text("country"),
  city: text("city"),
  deviceType: text("device_type"),
  browser: text("browser"),
  os: text("os"),
}, (table) => ({
  campaignIdx: index("campaign_stats_campaign_idx").on(table.campaignId),
  subscriberIdx: index("campaign_stats_subscriber_idx").on(table.subscriberId),
  botOpenSubscriberIdx: index("campaign_stats_bot_open_subscriber_idx")
    .on(table.subscriberId)
    .where(sql`ip_address = '195.154.17.225' AND type IN ('open', 'complaint')`),
  complaintIpTimestampSubscriberIdx: index("campaign_stats_complaint_ip_timestamp_subscriber_idx")
    .on(table.timestamp, table.subscriberId)
    .where(sql`ip_address = '195.154.17.225' AND type IN ('open', 'complaint')`),
  orangeWanadooCampaignSubscriberIdx: index("campaign_stats_ow_campaign_subscriber_idx")
    .on(table.campaignId, table.subscriberId)
    .where(sql`ip_address = '195.154.17.225' AND type IN ('open', 'complaint')`),
  unsubscribeSubscriberCampaignIdx: index("campaign_stats_unsubscribe_subscriber_campaign_idx")
    .on(table.subscriberId, table.campaignId)
    .where(sql`type = 'unsubscribe'`),
}));

export const campaignStatsRelations = relations(campaignStats, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignStats.campaignId],
    references: [campaigns.id],
  }),
  subscriber: one(subscribers, {
    fields: [campaignStats.subscriberId],
    references: [subscribers.id],
  }),
}));

// Precomputed, explainable Orange/Wanadoo risk aggregates. Raw campaign_stats
// remains authoritative; audience enumeration only joins this compact table.
export const subscriberRiskProfiles = pgTable("subscriber_risk_profiles", {
  subscriberId: varchar("subscriber_id").primaryKey().references(() => subscribers.id, { onDelete: "cascade" }),
  lastDetectionAt: timestamp("last_detection_at"),
  firstDetectionAt: timestamp("first_detection_at"),
  detections7d: integer("detections_7d").notNull().default(0),
  detections15d: integer("detections_15d").notNull().default(0),
  detections30d: integer("detections_30d").notNull().default(0),
  distinctClickedCampaigns30d: integer("distinct_clicked_campaigns_30d").notNull().default(0),
  distinctClickedCampaigns90d: integer("distinct_clicked_campaigns_90d").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  lastDetectionIdx: index("subscriber_risk_profiles_last_detection_idx").on(table.lastDetectionAt),
}));

export const orangeWanadooRiskAudit = pgTable("orange_wanadoo_risk_audit", {
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
  batchCursor: varchar("batch_cursor").notNull(),
  mode: text("mode").notNull(),
  countsByTier: jsonb("counts_by_tier").notNull(),
  wouldBlockCount: integer("would_block_count").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.campaignId, table.batchCursor] }),
}));

// Campaign sends - tracks which subscribers received which campaigns to prevent duplicates
export const campaignSends = pgTable("campaign_sends", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  subscriberId: varchar("subscriber_id").notNull().references(() => subscribers.id, { onDelete: 'cascade' }),
  sentAt: timestamp("sent_at").notNull().defaultNow(),
  status: text("status").notNull().default("sent"), // sent, failed, bounced, pending, attempting
  retryCount: integer("retry_count").notNull().default(0),
  lastRetryAt: timestamp("last_retry_at"),
  firstOpenAt: timestamp("first_open_at"),
  firstClickAt: timestamp("first_click_at"),
  // Marketing Pressure Guard (Task #144). Set when the row is queued because
  // the recipient was within the 6h pressure window of another campaign.
  // The deferred-drain worker polls rows where status='pending' AND
  // eligible_at <= NOW(), ordered by campaigns.started_at ASC (FIFO).
  // NULL = not deferred (winners of the CAS race or pre-#144 rows).
  eligibleAt: timestamp("eligible_at"),
  // Marketing Pressure Guard — Aging cap (Task #169). Stamped at the
  // FIRST defer insert (NOT updated on re-defer cascade) so the drain
  // can compute the row's true age and force-dispatch once it crosses
  // PRESSURE_MAX_DEFER_HOURS (default 72h). NULL on non-deferred rows
  // and on legacy pre-#169 rows (backfill = sent_at).
  firstDeferredAt: timestamp("first_deferred_at"),
  // Zero-Duplicate Send Guard discriminator. NULL by default and only ever
  // written when the ZERO_DUP_SEND_GUARD feature flag is ON, so the column
  // is inert (and the deploy reversible) until the flag is enabled.
  // Values:
  //   'delivered'          — SMTP sendMail resolved; the message reached the wire.
  //   'pre_data_retryable' — failure provably BEFORE message data was accepted
  //                          (connect/DNS/auth refusals, 4xx/5xx rejections);
  //                          safe to resend, no duplicate risk.
  //   'ambiguous'          — outcome unknown (timeouts, mid/post-DATA socket
  //                          drops, unexpected throws); the message MAY have
  //                          been delivered, so it must NEVER be resent.
  // The status column stays {pending,attempting,sent,failed}; "ambiguous" is
  // expressed as status='failed' + smtp_outcome_class='ambiguous' (terminal,
  // excluded from every resend selector). Legacy NULL on a failed row is
  // treated as retryable (preserves pre-guard behaviour).
  smtpOutcomeClass: text("smtp_outcome_class"),
}, (table) => ({
  // UNIQUE constraint ensures no email is sent twice per campaign per subscriber
  uniqueSend: uniqueIndex("campaign_sends_unique_idx").on(table.campaignId, table.subscriberId),
  campaignIdx: index("campaign_sends_campaign_idx").on(table.campaignId),
  // Composite index replaces status-only index — covers (campaign_id, status) lookup pattern
  campaignStatusIdx: index("campaign_sends_campaign_status_idx").on(table.campaignId, table.status),
  // Global time-range scans (analytics deliverability windows, orphan-send sweeps)
  // filter on sent_at with NO campaign_id — without this index they seq-scan 89M rows.
  // Prod: create with CREATE INDEX CONCURRENTLY (same name) BEFORE deploying.
  sentAtIdx: index("campaign_sends_sent_at_idx").on(table.sentAt),
  // Pressure-guard deferred-drain poll: WHERE status='pending' AND eligible_at <= NOW()
  pressureDeferredIdx: index("campaign_sends_pressure_deferred_idx")
    .on(table.eligibleAt)
    .where(sql`status = 'pending' AND eligible_at IS NOT NULL`),
  // Task #169: aging cap probe — supports "oldest deferred", near-aging
  // gauge, and the per-claim split aged vs normal. Partial scope keeps
  // it tiny (only currently-pending deferred rows).
  pressureAgingIdx: index("campaign_sends_pressure_aging_idx")
    .on(table.firstDeferredAt)
    .where(sql`status = 'pending' AND eligible_at IS NOT NULL AND first_deferred_at IS NOT NULL`),
}));

export const campaignSendsRelations = relations(campaignSends, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignSends.campaignId],
    references: [campaigns.id],
  }),
  subscriber: one(subscribers, {
    fields: [campaignSends.subscriberId],
    references: [subscribers.id],
  }),
}));

// Import jobs
export const importJobs = pgTable("import_jobs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  filename: text("filename").notNull(),
  totalRows: integer("total_rows").notNull().default(0),
  processedRows: integer("processed_rows").notNull().default(0),
  newSubscribers: integer("new_subscribers").notNull().default(0),
  updatedSubscribers: integer("updated_subscribers").notNull().default(0),
  failedRows: integer("failed_rows").notNull().default(0),
  status: text("status").notNull().default("pending"),
  tagMode: text("tag_mode").notNull().default("merge"),
  importTarget: text("import_target").notNull().default("refs"),
  detectedRefs: text("detected_refs").array().notNull().default(sql`ARRAY[]::text[]`),
  cleanExistingRefs: boolean("clean_existing_refs").notNull().default(false),
  deleteExistingRefs: boolean("delete_existing_refs").notNull().default(false),
  errorMessage: text("error_message"),
  failureReasons: jsonb("failure_reasons"),
  skippedRows: integer("skipped_rows").notNull().default(0),
  forcedTags: text("forced_tags").array().notNull().default(sql`ARRAY[]::text[]`),
  forcedRefs: text("forced_refs").array().notNull().default(sql`ARRAY[]::text[]`),
  removeMode: boolean("remove_mode").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (table) => ({
  statusCreatedIdx: index("import_jobs_status_created_idx").on(table.status, table.createdAt),
}));

// Dashboard cache
export const dashboardCache = pgTable("dashboard_cache", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  key: text("key").notNull().unique(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Sessions table for connect-pg-simple
export const sessions = pgTable("session", {
  sid: varchar("sid").primaryKey(),
  sess: jsonb("sess").notNull(),
  expire: timestamp("expire").notNull(),
});

// Campaign jobs table - PostgreSQL-backed job queue for campaign processing
export const campaignJobs = pgTable("campaign_jobs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id),
  status: text("status").notNull().default("pending"), // pending, processing, completed, failed
  retryCount: integer("retry_count").notNull().default(0),
  nextRetryAt: timestamp("next_retry_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  workerId: text("worker_id"),
  errorMessage: text("error_message"),
  // Sender heartbeats every 30s while a job is processing. Used by
  // campaign-guardian + ghost-sweep to detect crashed workers and
  // re-enqueue stalled jobs. Added 2026-05-27 to fix prod error
  // "column cj.heartbeat does not exist" — bootstrap migration in
  // server/db.ts adds the column on startup for existing DBs.
  heartbeat: timestamp("heartbeat"),
}, (table) => ({
  campaignIdx: index("campaign_jobs_campaign_idx").on(table.campaignId),
  statusIdx: index("campaign_jobs_status_idx").on(table.status),
  createdAtIdx: index("campaign_jobs_created_at_idx").on(table.createdAt),
  statusCreatedIdx: index("campaign_jobs_status_created_idx").on(table.status, table.createdAt),
  pendingStatusIdx: index("campaign_jobs_pending_idx").on(table.status).where(sql`status = 'pending'`),
  // Anti-race (audit 2026-07): every enqueue path used a non-atomic
  // SELECT-then-INSERT dedup check, so two concurrent enqueues (e.g. the
  // guardian + LISTEN/NOTIFY poller) could both insert a 'pending' job and
  // double-process the same campaign. This partial unique index makes the
  // dedup atomic at the DB level; all insert sites use a targetless
  // ON CONFLICT DO NOTHING so the code stays deploy-order-safe (works
  // before AND after the index exists in prod).
  onePendingPerCampaign: uniqueIndex("campaign_jobs_one_pending_per_campaign")
    .on(table.campaignId)
    .where(sql`status = 'pending'`),
}));

export const campaignJobsRelations = relations(campaignJobs, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignJobs.campaignId],
    references: [campaigns.id],
  }),
}));

// Import job queue table - PostgreSQL-backed job queue for CSV import processing
// Uses file-based storage for CSV content instead of storing in database
// Optimized for resumable streaming of 7M+ row files
export const importJobQueue = pgTable("import_job_queue", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  importJobId: varchar("import_job_id").notNull().references(() => importJobs.id),
  csvFilePath: text("csv_file_path").notNull(), // Path to CSV file on disk
  totalLines: integer("total_lines").notNull().default(0), // Total lines to process
  processedLines: integer("processed_lines").notNull().default(0), // Lines processed so far
  fileSizeBytes: integer("file_size_bytes").notNull().default(0), // Total file size in bytes
  processedBytes: integer("processed_bytes").notNull().default(0), // Bytes processed so far (for resume)
  lastCheckpointLine: integer("last_checkpoint_line").notNull().default(0), // Last successfully processed line (for resume)
  status: text("status").notNull().default("pending"), // pending, processing, completed, failed
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  heartbeat: timestamp("heartbeat"), // Updated during processing to show worker is alive
  workerId: text("worker_id"),
  retryCount: integer("retry_count").notNull().default(0),
  errorMessage: text("error_message"),
}, (table) => ({
  importJobIdx: index("import_job_queue_import_job_idx").on(table.importJobId),
  statusIdx: index("import_job_queue_status_idx").on(table.status),
  createdAtIdx: index("import_job_queue_created_at_idx").on(table.createdAt),
}));

export const importJobQueueRelations = relations(importJobQueue, ({ one }) => ({
  importJob: one(importJobs, {
    fields: [importJobQueue.importJobId],
    references: [importJobs.id],
  }),
}));

// Import staging table - temporary table for high-speed COPY-based bulk imports
export const importStaging = pgTable("import_staging", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  jobId: varchar("job_id").notNull(),
  email: text("email").notNull(),
  tags: text("tags").array().notNull().default(sql`ARRAY[]::text[]`),
  refs: text("refs").array().notNull().default(sql`ARRAY[]::text[]`),
  ipAddress: text("ip_address"),
  lineNumber: integer("line_number").notNull().default(0),
}, (table) => ({
  jobIdIdx: index("import_staging_job_id_idx").on(table.jobId),
  emailIdx: index("import_staging_email_idx").on(table.email),
}));

// Error logs table - centralized error logging for failed sends, imports, etc.
export const errorLogs = pgTable("error_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  type: text("type").notNull(), // send_failed, import_failed, campaign_failed, etc.
  severity: text("severity").notNull().default("error"), // error, warning, info
  message: text("message").notNull(),
  details: text("details"), // Additional error details (stack trace, etc.)
  campaignId: varchar("campaign_id").references(() => campaigns.id),
  subscriberId: varchar("subscriber_id").references(() => subscribers.id),
  importJobId: varchar("import_job_id").references(() => importJobs.id),
  email: text("email"), // Store email for reference even if subscriber is deleted
  timestamp: timestamp("timestamp").notNull().defaultNow(),
}, (table) => ({
  typeIdx: index("error_logs_type_idx").on(table.type),
  timestampIdx: index("error_logs_timestamp_idx").on(table.timestamp),
  campaignIdx: index("error_logs_campaign_idx").on(table.campaignId),
  severityIdx: index("error_logs_severity_idx").on(table.severity),
}));

export const errorLogsRelations = relations(errorLogs, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [errorLogs.campaignId],
    references: [campaigns.id],
  }),
  subscriber: one(subscribers, {
    fields: [errorLogs.subscriberId],
    references: [subscribers.id],
  }),
  importJob: one(importJobs, {
    fields: [errorLogs.importJobId],
    references: [importJobs.id],
  }),
}));

// Pending tag operations - queue for reliable tag additions with retry logic
export const pendingTagOperations = pgTable("pending_tag_operations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  subscriberId: varchar("subscriber_id").notNull().references(() => subscribers.id, { onDelete: 'cascade' }),
  campaignId: varchar("campaign_id").references(() => campaigns.id),
  tagType: text("tag_type").notNull(), // "positive" or "negative"
  tagValue: text("tag_value").notNull(),
  eventType: text("event_type").notNull(), // "open", "click", "unsubscribe"
  status: text("status").notNull().default("pending"), // pending, processing, completed, failed
  retryCount: integer("retry_count").notNull().default(0),
  maxRetries: integer("max_retries").notNull().default(5),
  lastError: text("last_error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  processedAt: timestamp("processed_at"),
  nextRetryAt: timestamp("next_retry_at"),
}, (table) => ({
  subscriberIdx: index("pending_tag_ops_subscriber_idx").on(table.subscriberId),
  statusIdx: index("pending_tag_ops_status_idx").on(table.status),
  createdAtIdx: index("pending_tag_ops_created_at_idx").on(table.createdAt),
  nextRetryIdx: index("pending_tag_ops_next_retry_idx").on(table.nextRetryAt),
  statusRetryIdx: index("pending_tag_ops_status_retry_idx").on(table.status, table.nextRetryAt),
  // FK-backing index: without it, deleting a campaign forces a full seq scan of
  // this 2.8M-row table both for the manual `DELETE ... WHERE campaign_id` and
  // for the FK integrity check on `DELETE FROM campaigns` (campaign delete hang).
  campaignIdx: index("pending_tag_ops_campaign_idx").on(table.campaignId),
}));

export const pendingTagOperationsRelations = relations(pendingTagOperations, ({ one }) => ({
  subscriber: one(subscribers, {
    fields: [pendingTagOperations.subscriberId],
    references: [subscribers.id],
  }),
  campaign: one(campaigns, {
    fields: [pendingTagOperations.campaignId],
    references: [campaigns.id],
  }),
}));

// Flush jobs table - tracks subscriber deletion progress
export const flushJobs = pgTable("flush_jobs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  totalRows: integer("total_rows").notNull().default(0),
  processedRows: integer("processed_rows").notNull().default(0),
  status: text("status").notNull().default("pending"), // pending, processing, completed, failed, cancelled
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  heartbeat: timestamp("heartbeat"),
  workerId: text("worker_id"),
  errorMessage: text("error_message"),
}, (table) => ({
  statusIdx: index("flush_jobs_status_idx").on(table.status),
  createdAtIdx: index("flush_jobs_created_at_idx").on(table.createdAt),
}));

// Campaign links - opaque token registry for click tracking (hides destination URLs)
export const campaignLinks = pgTable("campaign_links", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  destinationUrl: text("destination_url").notNull(),
}, (table) => ({
  campaignIdx: index("campaign_links_campaign_idx").on(table.campaignId),
  uniqueLink: uniqueIndex("campaign_links_unique_idx").on(table.campaignId, table.destinationUrl),
}));

export type CampaignLink = typeof campaignLinks.$inferSelect;

// Tracking tokens - short branded tokens for click (/c/) and unsubscribe (/u/) URLs
//
// PHYSICALLY this is a RANGE-partitioned table (one partition per UTC day on
// created_at) so retention is enforced by DROPping whole day-partitions (instant,
// no WAL bloat) instead of slow DELETEs. RANGE partitioning requires the partition
// key in every unique constraint, hence the composite PK (token, created_at).
// Consequence: token is no longer globally unique — random 8-char collisions
// (~hundreds per 14-day window out of ~300M rows) are tolerated as noise, and a
// retried batch insert may create a duplicate logical row; both resolve to
// identical metadata so attribution stays correct. The actual table/partitions are
// created by raw SQL (bootstrap DDL in server/repositories/campaign-repository.ts +
// scripts/migrate-tracking-tokens-partitioning.ts), NOT by drizzle-kit.
//
// NO drizzle pgTable definition for tracking_tokens: drizzle-kit push's
// `tablesFilter` only filters the DB-introspection side of the diff, so a
// pgTable here makes every push emit `CREATE TABLE tracking_tokens` — which
// errors (42P07) against any database where the partitioned parent exists and
// aborts the deploy's schema push. All access goes through raw SQL
// (server/tracking-queries.ts, server/tracking-partitions.ts).
export interface TrackingToken {
  token: string;
  type: string; // 'click' | 'unsubscribe'
  campaignId: string;
  subscriberId: string;
  linkId: string | null;
  createdAt: Date;
}

// Insert schemas
export const insertSubscriberSchema = createInsertSchema(subscribers).omit({ id: true, importDate: true }).extend({
  email: z.string().email("Invalid email address").max(254, "Email too long").transform(v => v.toLowerCase().trim()),
  tags: z.array(z.string().max(100, "Tag too long")).max(1000, "Too many tags").optional(),
});
export const insertSegmentSchema = createInsertSchema(segments).omit({ id: true, createdAt: true }).extend({
  name: z.string().min(1, "Name required").max(200, "Name too long"),
  description: z.string().max(1000, "Description too long").nullable().optional(),
});
export const insertMtaSchema = createInsertSchema(mtas).omit({ id: true, createdAt: true }).extend({
  name: z.string().min(1, "Name required").max(200, "Name too long"),
  fromName: z.string().min(1, "From Name is required").max(200, "From Name too long"),
  fromEmail: z.string().email("Invalid From Email").min(1, "From Email is required").max(254, "From Email too long"),
  hostname: z.string().max(253, "Hostname too long").nullable().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().max(200).nullable().optional(),
  password: z.string().max(500).nullable().optional(),
});
// ── Urgent-flush async jobs (2026-05-23) ───────────────────────────────
// Backing store for the async pipeline that replaced the synchronous
// 68k-row UPDATE in POST /api/campaigns/:id/urgent. The route now inserts
// one row here (status='pending'), returns 202 + jobId, and the
// urgent-flush worker (server/services/urgent-flush-service.ts) drains
// the held queue in small batches (default 2 000 rows / txn, ~50 ms each)
// with sleeps between batches so the main pool is never starved. The UI
// polls GET /api/urgent-flush/:jobId for live progress.
// status transitions: pending → running → (completed | failed)
// Orphan recovery: a row stuck in 'running' for >10 min is reset to
// 'pending' by the worker's maintenance pass (handles PM2 restarts mid-flush).
export const urgentFlushJobs = pgTable("urgent_flush_jobs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull(),
  userId: varchar("user_id"),
  status: text("status").notNull().default("pending"),
  totalHeld: integer("total_held").notNull().default(0),
  processed: integer("processed").notNull().default(0),
  batchSize: integer("batch_size").notNull().default(2000),
  error: text("error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  heartbeatAt: timestamp("heartbeat_at"),
}, (table) => ({
  statusCreatedIdx: index("urgent_flush_jobs_status_created_idx").on(table.status, table.createdAt),
  campaignIdx: index("urgent_flush_jobs_campaign_idx").on(table.campaignId),
}));

export type UrgentFlushJob = typeof urgentFlushJobs.$inferSelect;

// API keys for the external (machine-to-machine) API. Only a SHA-256 hash of
// the key is stored; the plaintext is shown once at creation time. `prefix`
// keeps the first characters so users can recognize a key in the list.
export const apiKeys = pgTable("api_keys", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  prefix: text("prefix").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at"),
});

export type ApiKey = typeof apiKeys.$inferSelect;

export const insertEmailHeaderSchema = createInsertSchema(emailHeaders).omit({ id: true }).extend({
  name: z.string().min(1, "Name required").max(200, "Header name too long"),
  value: z.string().min(1, "Value required").max(2000, "Header value too long"),
});

const campaignScheduledAtSchema = z.preprocess(
  (value) => {
    if (value === "" || value === null) return null;
    if (typeof value === "string") return new Date(value);
    return value;
  },
  z.date().nullable().optional(),
);

export const insertCampaignSchema = createInsertSchema(campaigns).omit({ 
  id: true, 
  sentCount: true, 
  pendingCount: true, 
  failedCount: true,
  deferredCount: true,
  skippedPressureCount: true,
  snowballThrottledCount: true,
  autoRetryCount: true,
  stepProcessedCount: true,
  stepCursorId: true,
  stepExecutionVersion: true,
  warmEngagementCutoff: true,
  warmEligibleCount: true,
  warmClickerCount: true,
  warmCap: true,
  warmPhase: true,
  warmCursorId: true,
  warmAudienceExhaustedAt: true,
  similaritySnapshot: true,
  acquisitionPoolReservedCount: true,
  acquisitionPoolPhase: true,
  acquisitionPoolCursorId: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
}).extend({
  name: z.string().min(1, "Name required").max(200, "Name too long"),
  fromName: z.string().min(1, "From name required").max(200, "From name too long"),
  fromEmail: z.string().email("Invalid from email").max(254, "Email too long"),
  replyEmail: z.string().email("Invalid reply email").max(254).nullable().optional(),
  subject: z.string().min(1, "Subject required").max(998, "Subject too long"),
  preheader: z.string().max(500, "Preheader too long").nullable().optional(),
  htmlContent: z.string().min(1, "HTML content required").max(5000000, "Content too large"),
  scheduledAt: campaignScheduledAtSchema,
  // Canonical multi-segment audience and exclusions (the route persists them
  // in their association tables; the legacy single columns mirror the first).
  segmentIds: z.array(z.string().min(1)).refine(
    (ids) => new Set(ids).size === ids.length,
    "Audience segments must be unique",
  ).optional(),
  excludeSegmentIds: z.array(z.string().min(1)).refine(
    (ids) => new Set(ids).size === ids.length,
    "Exclusion segments must be unique",
  ).optional(),
  sendingSpeed: z.enum(["drip", "very_slow", "slow", "medium", "fast", "godzilla"]).optional(),
  // Auto-resend to openers — settable on the parent at create time. Match
  // the same 1-168h range enforced on the wizard input and on PATCH.
  followUpEnabled: z.boolean().optional(),
  followUpDelayHours: z.coerce.number().int().min(1).max(168).optional(),
  followUpSubject: z.preprocess((v) => (v === "" ? null : v), z.string().max(998).nullable().optional()),
  // Step-by-step sending (Task #242). Must be a positive integer ≥ 1 when
  // set — zero or negative is rejected so the sender never sees an invalid limit.
  stepSendLimit: z.preprocess(
    (v) => (v === "" || v === null || v === undefined ? null : v),
    z.coerce.number().int().min(1, "Step send limit must be at least 1").nullable().optional()
  ),
  prioritizeActiveClickers: z.boolean().optional(),
  acquisitionPoolEnabled: z.boolean().optional(),
  acquisitionPoolPercent: z.coerce.number().min(0.1).max(50).optional(),
});

export const insertCampaignDraftSchema = createInsertSchema(campaigns).omit({
  id: true,
  sentCount: true,
  pendingCount: true,
  failedCount: true,
  deferredCount: true,
  skippedPressureCount: true,
  snowballThrottledCount: true,
  autoRetryCount: true,
  stepProcessedCount: true,
  stepCursorId: true,
  stepExecutionVersion: true,
  warmEngagementCutoff: true,
  warmEligibleCount: true,
  warmClickerCount: true,
  warmCap: true,
  warmPhase: true,
  warmCursorId: true,
  warmAudienceExhaustedAt: true,
  similaritySnapshot: true,
  acquisitionPoolReservedCount: true,
  acquisitionPoolPhase: true,
  acquisitionPoolCursorId: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
}).extend({
  name: z.string().min(1, "Name required").max(200, "Name too long"),
  fromName: z.string().max(200, "From name too long").optional().default(""),
  fromEmail: z.string().max(254, "Email too long").optional().default(""),
  replyEmail: z.preprocess(
    (v) => (v === "" ? null : v),
    z.string().email("Invalid reply email").max(254).nullable().optional()
  ),
  subject: z.string().max(998, "Subject too long").optional().default(""),
  preheader: z.string().max(500, "Preheader too long").nullable().optional(),
  htmlContent: z.string().max(5000000, "Content too large").optional().default(""),
  scheduledAt: campaignScheduledAtSchema,
  mtaId: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  segmentId: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  segmentIds: z.array(z.string().min(1)).refine(
    (ids) => new Set(ids).size === ids.length,
    "Audience segments must be unique",
  ).optional(),
  excludeSegmentId: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  excludeSegmentIds: z.array(z.string().min(1)).refine(
    (ids) => new Set(ids).size === ids.length,
    "Exclusion segments must be unique",
  ).optional(),
  sendingSpeed: z.enum(["drip", "very_slow", "slow", "medium", "fast", "godzilla"]).optional(),
  status: z.string().optional().default("draft"),
  // Step-by-step sending (Task #242). Must be a positive integer ≥ 1 when
  // set — zero or negative is rejected so the sender never sees an invalid limit.
  stepSendLimit: z.preprocess(
    (v) => (v === "" || v === null || v === undefined ? null : v),
    z.coerce.number().int().min(1, "Step send limit must be at least 1").nullable().optional()
  ),
  prioritizeActiveClickers: z.boolean().optional(),
  acquisitionPoolEnabled: z.boolean().optional(),
  acquisitionPoolPercent: z.coerce.number().min(0.1).max(50).optional(),
});

export const updateCampaignDraftSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  fromName: z.string().max(200).optional(),
  fromEmail: z.string().max(254).optional(),
  replyEmail: z.preprocess(
    (v) => (v === "" ? null : v),
    z.string().email().max(254).nullable().optional()
  ),
  subject: z.string().max(998).optional(),
  preheader: z.preprocess(
    (v) => (v === "" ? null : v),
    z.string().max(500).nullable().optional()
  ),
  htmlContent: z.string().max(5000000).optional(),
  mtaId: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  segmentId: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  segmentIds: z.array(z.string().min(1)).refine(
    (ids) => new Set(ids).size === ids.length,
    "Audience segments must be unique",
  ).optional(),
  excludeSegmentId: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  excludeSegmentIds: z.array(z.string().min(1)).refine(
    (ids) => new Set(ids).size === ids.length,
    "Exclusion segments must be unique",
  ).optional(),
  trackClicks: z.boolean().optional(),
  trackOpens: z.boolean().optional(),
  unsubscribeText: z.string().optional(),
  companyAddress: z.preprocess(
    (v) => (v === "" ? null : v),
    z.string().nullable().optional()
  ),
  sendingSpeed: z.enum(["drip", "very_slow", "slow", "medium", "fast", "godzilla"]).optional(),
  scheduledAt: campaignScheduledAtSchema,
  status: z.string().optional(),
  openTag: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  clickTag: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  unsubscribeTag: z.preprocess((v) => (v === "" ? null : v), z.string().nullable().optional()),
  prioritizeActiveClickers: z.boolean().optional(),
  acquisitionPoolEnabled: z.boolean().optional(),
  acquisitionPoolPercent: z.coerce.number().min(0.1).max(50).optional(),
  // Auto-resend to openers — set on the parent in the wizard.
  // Delay range is 1h-168h (= 7 days) per product spec.
  followUpEnabled: z.boolean().optional(),
  followUpDelayHours: z.coerce.number().int().min(1).max(168).optional(),
  followUpSubject: z.preprocess((v) => (v === "" ? null : v), z.string().max(998).nullable().optional()),
  // Step-by-step sending (Task #242). null clears the limit. Must be a
  // positive integer ≥ 1 when set — zero or negative is rejected at the
  // schema level so the sender never sees a non-positive limit.
  stepSendLimit: z.preprocess(
    (v) => (v === "" || v === null || v === undefined ? null : v),
    z.coerce.number().int().min(1, "Step send limit must be at least 1").nullable().optional()
  ),
});
export const insertImportJobSchema = createInsertSchema(importJobs).omit({ 
  id: true, 
  processedRows: true, 
  newSubscribers: true, 
  updatedSubscribers: true,
  failedRows: true,
  status: true,
  errorMessage: true,
  failureReasons: true,
  skippedRows: true,
  createdAt: true,
  completedAt: true,
});
export const insertErrorLogSchema = createInsertSchema(errorLogs).omit({ 
  id: true, 
  timestamp: true,
});
export const insertNullsinkCaptureSchema = createInsertSchema(nullsinkCaptures).omit({ 
  id: true, 
  timestamp: true,
});

// Types
export type Subscriber = typeof subscribers.$inferSelect;
export type InsertSubscriber = z.infer<typeof insertSubscriberSchema>;

export type Segment = typeof segments.$inferSelect;
export type InsertSegment = z.infer<typeof insertSegmentSchema>;

export type Mta = typeof mtas.$inferSelect;
export type InsertMta = z.infer<typeof insertMtaSchema>;

export type EmailHeader = typeof emailHeaders.$inferSelect;
export type InsertEmailHeader = z.infer<typeof insertEmailHeaderSchema>;

export type Campaign = typeof campaigns.$inferSelect & { segmentIds?: string[]; excludeSegmentIds?: string[] };
export type CampaignSendStateTotals = {
  /** All tracked contacts: finalized plus still pending/in flight. */
  processed: number;
  /** Terminal outcomes: sent plus failed (including legacy bounced rows). */
  finalized: number;
  sent: number;
  failed: number;
  /** All non-finalized rows. Deferred is a subset of this number. */
  pending: number;
  /** Live pressure-guard backlog: pending rows with an eligibility date. */
  deferred: number;
};
export type CampaignWithSendState = Campaign & {
  sendState: CampaignSendStateTotals;
  /** Backward-compatible aliases used by the shared progress component. */
  pressureHeldCount: number;
  realPendingCount: number;
};
export type CampaignListItem = Campaign & {
  mtaName: string | null;
  /** Canonical ordered segment associations; falls back to legacy segmentId in repository reads. */
  segmentIds: string[];
  // Live count of sends currently held by the Marketing Pressure Guard for
  // this campaign — i.e. `campaign_sends` rows with `status = 'pending'`
  // AND `eligible_at IS NOT NULL`. Computed on every list query (not a
  // cached counter) so it drops to 0 the moment the drain queue empties,
  // unlike the cumulative `campaigns.deferred_count`.
  pressureHeldCount: number;
  // Live total count of pending sends for this campaign — i.e. `campaign_sends`
  // rows with `status = 'pending'` (held + active, no eligible_at filter).
  // Added 2026-05-24 because the cached `campaigns.pending_count` column is
  // observed to drift wildly upwards on long-running sends (e.g. cached=313k
  // vs real=502 on 4210618c-…). The progress bar and any UI that needs the
  // real outstanding count MUST prefer this field over the cached one.
  // Optional so older/external API consumers and any cached/stale payload
  // shapes remain valid; callers fall back to `pendingCount` when missing.
  realPendingCount?: number;
  orangeWanadooSentCount: number;
  orangeWanadooComplaintsCount: number;
  orangeWanadooComplaintRate: number | null;
  orangeWanadooComplaintStatus: "green" | "orange" | "red" | "unknown";
};
export type CampaignCalendarItem = Pick<
  Campaign,
  | "id"
  | "name"
  | "mtaId"
  | "status"
  | "scheduledAt"
> & {
  mtaName: string | null;
  segments: Array<Pick<Segment, "id" | "name">>;
};
export type CampaignCalendarMta = Pick<Mta, "id" | "name">;
export type InsertCampaign = z.infer<typeof insertCampaignSchema>;

export type CampaignStat = typeof campaignStats.$inferSelect;

export type CampaignSend = typeof campaignSends.$inferSelect;

export type ImportJob = typeof importJobs.$inferSelect;
export type InsertImportJob = z.infer<typeof insertImportJobSchema>;

export type ErrorLog = typeof errorLogs.$inferSelect;
export type InsertErrorLog = z.infer<typeof insertErrorLogSchema>;
export type ErrorLogType = "send_failed" | "import_failed" | "import_row_failed" | "campaign_failed" | "system_error";
export type ErrorLogSeverity = "error" | "warning" | "info";

export type NullsinkCapture = typeof nullsinkCaptures.$inferSelect;
export type InsertNullsinkCapture = z.infer<typeof insertNullsinkCaptureSchema>;
export type MtaMode = "real" | "nullsink";

export type CampaignJob = typeof campaignJobs.$inferSelect;
export type CampaignJobStatus = "pending" | "processing" | "completed" | "failed";

export type PendingTagOperation = typeof pendingTagOperations.$inferSelect;
export type TagOperationType = "positive" | "negative";
export type TagEventType = "open" | "click" | "unsubscribe";

export type ImportJobQueueItem = typeof importJobQueue.$inferSelect;
export type ImportJobQueueStatus = "pending" | "processing" | "completed" | "failed";

export type FlushJob = typeof flushJobs.$inferSelect;
export type FlushJobStatus = "pending" | "processing" | "completed" | "failed" | "cancelled";

// ====== Segment Rules DSL v2 ======

export const campaignReferenceIdSchema = z.string()
  .regex(/^[A-Za-z0-9_-]{1,255}$/, "A valid campaign must be selected");

// not_received_campaign may carry a bounded list of campaign ids (Smart
// segment excludes every recent send of a brand in one condition); the other
// campaign operators stay single-valued.
export const campaignReferenceIdListSchema = z.union([
  campaignReferenceIdSchema,
  z.array(campaignReferenceIdSchema).min(1).max(50),
]);

export const segmentConditionSchema = z.object({
  type: z.literal("condition"),
  field: z.enum(["email", "tags", "refs", "date_added", "ip_address", "engagement"]),
  operator: z.enum([
    "equals", "not_equals", "contains", "not_contains", "starts_with", "ends_with", "is_empty", "is_not_empty",
    "has_tag", "not_has_tag", "has_any_tag", "has_no_tags", "tag_contains", "tag_not_contains",
    "has_ref", "not_has_ref", "has_any_ref", "has_no_refs", "ref_contains",
    "before", "after", "between", "in_last_days", "not_in_last_days",
    "engaged_recently", "not_engaged_recently", "engaged_lapsed", "dormant", "clicked_recently", "top_active_clicker", "ultra_active_clicker",
    "not_opened_from_bot_ip", "unsubscribed_from_fewer_campaigns", "opened_campaign", "clicked_campaign",
    "not_received_campaign",
    "sent_in_last_days", "not_sent_in_last_days",
  ]),
  value: z.union([z.string(), z.array(z.string()), z.null()]),
  value2: z.string().nullable().default(null),
}).superRefine((condition, ctx) => {
  if (
    condition.operator === "unsubscribed_from_fewer_campaigns" &&
    (typeof condition.value !== "string" || !/^[1-9]\d*$/.test(condition.value.trim()))
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["value"],
      message: "Campaign count must be a positive whole number",
    });
  }
  if (
    (condition.operator === "sent_in_last_days" || condition.operator === "not_sent_in_last_days") &&
    (typeof condition.value !== "string" || !/^[1-9]\d*$/.test(condition.value.trim()))
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["value"],
      message: "Day count must be a positive whole number",
    });
  }
  if (
    ((condition.operator === "opened_campaign" || condition.operator === "clicked_campaign") &&
      !campaignReferenceIdSchema.safeParse(condition.value).success) ||
    (condition.operator === "not_received_campaign" &&
      !campaignReferenceIdListSchema.safeParse(condition.value).success)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["value"],
      message: "A valid campaign must be selected",
    });
  }
});

export type SegmentCondition = z.output<typeof segmentConditionSchema>;

export const similarityCandidateSchema = z.object({
  ref: z.string().min(1).max(255).refine((ref) => ref !== "DEL", "DEL cannot be a similarity ref"),
  commonCount: z.number().int().nonnegative(),
  additionalCount: z.number().int().nonnegative(),
  sourceFrequency: z.number().min(0).max(1),
  referenceFrequency: z.number().min(0).max(1),
  lift: z.number().nonnegative(),
  score: z.number().nonnegative(),
});

export const segmentSimilaritySchema = z.object({
  type: z.literal("similarity"),
  ruleId: z.string().uuid(),
  sourceRef: z.string().min(1).max(255).refine((ref) => ref !== "DEL", "DEL cannot be a similarity source"),
  analysisId: z.string().uuid(),
  resolvedRefs: z.array(z.string().min(1).max(255).refine((ref) => ref !== "DEL", "DEL cannot be a similarity ref")).min(1).max(3)
    .refine((refs) => new Set(refs).size === refs.length, "Resolved refs must be unique"),
  analyzedAt: z.string().datetime(),
  candidates: z.array(similarityCandidateSchema).min(1).max(3),
  calibration: z.literal("production-v1"),
}).superRefine((rule, ctx) => {
  if (rule.resolvedRefs.includes(rule.sourceRef)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["resolvedRefs"],
      message: "The source ref cannot be a resolved similar ref",
    });
  }
  if (
    rule.resolvedRefs.length !== rule.candidates.length
    || rule.candidates.some((candidate, index) => candidate.ref !== rule.resolvedRefs[index])
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["candidates"],
      message: "Candidate metrics must match resolved refs in order",
    });
  }
});

export type SegmentSimilarity = z.infer<typeof segmentSimilaritySchema>;

type SegmentGroupInput = {
  type: "group";
  combinator: "AND" | "OR";
  children: Array<z.input<typeof segmentConditionSchema> | z.input<typeof segmentSimilaritySchema> | SegmentGroupInput>;
};

export const segmentGroupSchema: z.ZodType<SegmentGroupInput> = z.object({
  type: z.literal("group"),
  combinator: z.enum(["AND", "OR"]),
  children: z.lazy(() => z.array(z.union([segmentConditionSchema, segmentSimilaritySchema, segmentGroupSchema]))),
});

export type SegmentGroup = z.infer<typeof segmentGroupSchema>;

export const segmentRulesV2Schema = z.object({
  version: z.literal(2),
  root: segmentGroupSchema,
});

export type SegmentRulesV2 = z.infer<typeof segmentRulesV2Schema>;

export const fieldOperatorsV2 = {
  email: ["equals", "not_equals", "contains", "not_contains", "starts_with", "ends_with", "is_empty", "is_not_empty"],
  tags: ["has_tag", "not_has_tag", "has_any_tag", "has_no_tags", "tag_contains", "tag_not_contains"],
  refs: ["has_ref", "not_has_ref", "has_any_ref", "has_no_refs", "ref_contains"],
  date_added: ["before", "after", "between", "in_last_days", "not_in_last_days"],
  ip_address: ["equals", "not_equals", "starts_with", "contains", "is_empty", "is_not_empty"],
  engagement: ["engaged_recently", "not_engaged_recently", "engaged_lapsed", "dormant", "clicked_recently", "opened_campaign", "clicked_campaign", "not_received_campaign", "not_sent_in_last_days", "sent_in_last_days", "top_active_clicker", "ultra_active_clicker", "not_opened_from_bot_ip", "unsubscribed_from_fewer_campaigns"],
} as const;

// Default window pre-filled by the builder for the "email received" operators.
export const SENT_RECENCY_DEFAULT_DAYS = 60;

export const operatorLabelsV2: Record<string, string> = {
  equals: "equals",
  not_equals: "does not equal",
  contains: "contains",
  not_contains: "does not contain",
  starts_with: "starts with",
  ends_with: "ends with",
  is_empty: "is empty",
  is_not_empty: "is not empty",
  has_tag: "has tag",
  not_has_tag: "does not have tag",
  tag_contains: "contains",
  tag_not_contains: "does not contain",
  has_any_tag: "has any tag",
  has_no_tags: "has no tags",
  has_ref: "has ref",
  not_has_ref: "does not have ref",
  ref_contains: "contains",
  has_any_ref: "has any ref",
  has_no_refs: "has no refs",
  before: "is before",
  after: "is after",
  between: "is between",
  in_last_days: "in the last N days",
  not_in_last_days: "not in the last N days",
  engaged_recently: "opened/clicked in last 60 days",
  clicked_recently: "clicked in last 60 days (complaint-IP bot subscribers ignored)",
  opened_campaign: "opened a specific campaign",
  clicked_campaign: "Clicked a specific campaign",
  not_received_campaign: "did not receive a specific campaign",
  not_sent_in_last_days: "received no email in the last N days (or never)",
  sent_in_last_days: "received at least one email in the last N days",
  not_engaged_recently: "no open/click in last 60 days",
  engaged_lapsed: "last open/click between 61 and 180 days ago",
  dormant: "no open/click in last 180 days (or never)",
  top_active_clicker: "Top active clicker — clicked >3 campaigns in last 60 days (complaint-IP bot subscribers ignored)",
  ultra_active_clicker: "Ultra active clicker — clicked >5 campaigns in last 60 days (complaint-IP bot subscribers ignored)",
  not_opened_from_bot_ip: "never opened from IP 195.154.17.225",
  unsubscribed_from_fewer_campaigns: "unsubscribed from fewer than X campaigns",
};

export const segmentRulesInputSchema = z.union([
  segmentRulesV2Schema,
  z.array(z.any()).min(1, "At least one rule is required"),
]);

export function migrateRulesV1toV2(rules: any[]): SegmentRulesV2 {
  function convertCondition(rule: any): SegmentCondition {
    let operator = rule.operator;
    if (rule.field === "tags") {
      if (operator === "contains") operator = "has_tag";
      else if (operator === "not_contains") operator = "not_has_tag";
    }
    return {
      type: "condition" as const,
      field: rule.field,
      operator,
      value: rule.value ?? null,
      value2: rule.value2 ?? null,
    };
  }

  function convertGroup(group: any): SegmentGroup {
    return {
      type: "group" as const,
      combinator: group.combinator || "AND",
      children: (group.rules || []).map((r: any) => convertCondition(r)),
    };
  }

  const rootChildren: Array<SegmentCondition | SegmentGroup> = [];
  let orChildren: Array<SegmentCondition | SegmentGroup> = [];

  for (const rule of rules) {
    if (rule.type === "group") {
      const nested = convertGroup(rule);
      if (rule.logic === "OR") {
        orChildren.push(nested);
      } else {
        rootChildren.push(nested);
      }
    } else {
      const cond = convertCondition(rule);
      if (rule.logic === "OR") {
        orChildren.push(cond);
      } else {
        rootChildren.push(cond);
      }
    }
  }

  if (orChildren.length > 0) {
    rootChildren.push({
      type: "group" as const,
      combinator: "OR",
      children: orChildren,
    });
  }

  return {
    version: 2,
    root: {
      type: "group" as const,
      combinator: "AND",
      children: rootChildren,
    },
  };
}

export const MANDATORY_DEL_REF = "DEL";

export function makeMandatoryDelCondition(): SegmentCondition {
  return {
    type: "condition",
    field: "refs",
    operator: "not_has_ref",
    value: MANDATORY_DEL_REF,
    value2: null,
  };
}

export function isMandatoryDelCondition(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const c = node as Partial<SegmentCondition>;
  return (
    c.type === "condition" &&
    c.field === "refs" &&
    c.operator === "not_has_ref" &&
    typeof c.value === "string" &&
    c.value.trim() === MANDATORY_DEL_REF
  );
}

/**
 * Guarantees that every segment excludes subscribers carrying ref `DEL` at the
 * top-level AND group. If the existing root is an OR group, wraps it inside an
 * AND group so the OR semantics are preserved while `DEL` remains strictly
 * excluded. Idempotent.
 */
export function ensureMandatoryDelRule(rules: SegmentRulesV2): SegmentRulesV2 {
  const root = rules.root;
  if (root.combinator === "AND") {
    if (root.children.some((child) => isMandatoryDelCondition(child))) {
      return rules;
    }
    return {
      version: 2,
      root: {
        ...root,
        children: [makeMandatoryDelCondition(), ...root.children],
      },
    };
  }
  return {
    version: 2,
    root: {
      type: "group",
      combinator: "AND",
      children: [makeMandatoryDelCondition(), root],
    },
  };
}

/** @deprecated Use segmentConditionSchema instead */
export const segmentRuleSchema = z.object({
  field: z.enum(["tags", "email", "date_added", "ip_address"]),
  operator: z.enum(["contains", "not_contains", "equals", "not_equals", "starts_with", "ends_with", "before", "after", "between"]),
  value: z.string(),
  value2: z.string().optional(),
  logic: z.enum(["AND", "OR"]).optional(),
});

/** @deprecated Use SegmentCondition instead */
export type SegmentRule = z.infer<typeof segmentRuleSchema>;

/** @deprecated Use segmentGroupSchema instead */
export const segmentRuleGroupSchema = z.object({
  type: z.literal("group"),
  logic: z.enum(["AND", "OR"]),
  combinator: z.enum(["AND", "OR"]),
  rules: z.array(segmentRuleSchema),
});

/** @deprecated Use SegmentGroup instead */
export type SegmentRuleGroup = z.infer<typeof segmentRuleGroupSchema>;

/** @deprecated Use SegmentCondition | SegmentGroup instead */
export type SegmentRuleItem = SegmentRule | SegmentRuleGroup;

/** @deprecated Use segmentRulesInputSchema instead */
export const segmentRuleItemSchema: z.ZodType<SegmentRuleItem> = z.union([
  segmentRuleSchema,
  segmentRuleGroupSchema,
]);

/** @deprecated Use segmentRulesInputSchema instead */
export const segmentRulesArraySchema = z.array(segmentRuleItemSchema).min(1, "At least one rule is required");

/** @deprecated Use fieldOperatorsV2 instead */
export const fieldOperators = {
  tags: ["contains", "not_contains", "equals", "not_equals"] as const,
  email: ["contains", "not_contains", "equals", "not_equals", "starts_with", "ends_with"] as const,
  date_added: ["before", "after", "between"] as const,
  ip_address: ["equals", "not_equals", "starts_with", "contains"] as const,
};

/** @deprecated Use operatorLabelsV2 instead */
export const operatorLabels: Record<string, string> = {
  contains: "contains",
  not_contains: "does not contain",
  equals: "equals",
  not_equals: "does not equal",
  starts_with: "starts with",
  ends_with: "ends with",
  before: "is before",
  after: "is after",
  between: "is between",
};

// Sending speed configuration
export const sendingSpeedConfig = {
  drip: { emailsPerMinute: 100, label: "Drip (100/min)" },
  very_slow: { emailsPerMinute: 250, label: "Very Slow (250/min)" },
  slow: { emailsPerMinute: 500, label: "Slow (500/min)" },
  medium: { emailsPerMinute: 1000, label: "Medium (1,000/min)" },
  fast: { emailsPerMinute: 2000, label: "Fast (2,000/min)" },
  godzilla: { emailsPerMinute: 3000, label: "Godzilla (3,000/min)" },
} as const;

export type SendingSpeed = keyof typeof sendingSpeedConfig;

// Campaign status types
export type CampaignStatus = "draft" | "scheduled" | "sending" | "paused" | "completed" | "failed";

// Keep users for future auth
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
  // Pressure Guard hardening (Task #145, R13). DB-backed admin gate that
  // supersedes the legacy `ADMIN_USER_IDS` env var. The env var is still
  // honoured as a bootstrap fallback so first-deployment ergonomics are
  // preserved (see server/routes/pressure.ts requireAdmin).
  isAdmin: boolean("is_admin").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertUserSchema = createInsertSchema(users).pick({
  username: true,
  password: true,
});

export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

// ====== A/B Testing ======

export const abTestVariants = pgTable("ab_test_variants", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  subject: text("subject"),
  htmlContent: text("html_content"),
  fromName: text("from_name"),
  preheader: text("preheader"),
  allocationPercent: integer("allocation_percent").notNull().default(50),
  sentCount: integer("sent_count").notNull().default(0),
  openCount: integer("open_count").notNull().default(0),
  clickCount: integer("click_count").notNull().default(0),
  unsubscribeCount: integer("unsubscribe_count").notNull().default(0),
  bounceCount: integer("bounce_count").notNull().default(0),
  isWinner: boolean("is_winner").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  campaignIdx: index("ab_test_variants_campaign_idx").on(table.campaignId),
}));

export const abTestVariantsRelations = relations(abTestVariants, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [abTestVariants.campaignId],
    references: [campaigns.id],
  }),
}));

// ====== IP Warmup Schedules ======

export const warmupSchedules = pgTable("warmup_schedules", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  mtaId: varchar("mta_id").notNull().references(() => mtas.id, { onDelete: 'cascade' }),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  startDate: timestamp("start_date").notNull().defaultNow(),
  currentDay: integer("current_day").notNull().default(1),
  totalDays: integer("total_days").notNull().default(30),
  dailyVolumeCap: integer("daily_volume_cap").notNull().default(50),
  maxDailyVolume: integer("max_daily_volume").notNull().default(100000),
  rampMultiplier: text("ramp_multiplier").notNull().default("1.5"),
  sentToday: integer("sent_today").notNull().default(0),
  lastResetDate: timestamp("last_reset_date").defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  mtaIdx: index("warmup_schedules_mta_idx").on(table.mtaId),
  statusIdx: index("warmup_schedules_status_idx").on(table.status),
}));

export const warmupSchedulesRelations = relations(warmupSchedules, ({ one }) => ({
  mta: one(mtas, {
    fields: [warmupSchedules.mtaId],
    references: [mtas.id],
  }),
}));

// ====== Automation Workflows ======

export const automationWorkflows = pgTable("automation_workflows", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  description: text("description"),
  status: text("status").notNull().default("draft"),
  triggerType: text("trigger_type").notNull(),
  triggerConfig: jsonb("trigger_config").notNull().default(sql`'{}'::jsonb`),
  steps: jsonb("steps").notNull().default(sql`'[]'::jsonb`),
  mtaId: varchar("mta_id"),
  // Synthetic-campaign id used by the automation engine so open/click events
  // dispatched by send_email steps can be persisted into `campaign_stats`
  // (which has a NOT NULL FK to `campaigns.id`). Lazy-created on first
  // send_email run via `ensureAutomationTrackingCampaign` and reused for
  // every subsequent send by the same workflow. The synthetic row uses
  // status='automation_internal' so it is filtered out of the user-facing
  // campaigns list. Idempotent bootstrap migration adds this column in
  // `runAutomationBootstrapMigrations`.
  trackingCampaignId: varchar("tracking_campaign_id"),
  totalEnrolled: integer("total_enrolled").notNull().default(0),
  totalCompleted: integer("total_completed").notNull().default(0),
  totalFailed: integer("total_failed").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  statusIdx: index("automation_workflows_status_idx").on(table.status),
  triggerTypeIdx: index("automation_workflows_trigger_type_idx").on(table.triggerType),
}));

export const automationEnrollments = pgTable("automation_enrollments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  workflowId: varchar("workflow_id").notNull().references(() => automationWorkflows.id, { onDelete: 'cascade' }),
  subscriberId: varchar("subscriber_id").notNull().references(() => subscribers.id, { onDelete: 'cascade' }),
  currentStepIndex: integer("current_step_index").notNull().default(0),
  status: text("status").notNull().default("active"),
  enrolledAt: timestamp("enrolled_at").notNull().defaultNow(),
  nextActionAt: timestamp("next_action_at"),
  completedAt: timestamp("completed_at"),
  lastError: text("last_error"),
}, (table) => ({
  workflowIdx: index("automation_enrollments_workflow_idx").on(table.workflowId),
  subscriberIdx: index("automation_enrollments_subscriber_idx").on(table.subscriberId),
  statusIdx: index("automation_enrollments_status_idx").on(table.status),
  nextActionIdx: index("automation_enrollments_next_action_idx").on(table.nextActionAt),
  uniqueEnrollment: uniqueIndex("automation_enrollments_unique_idx").on(table.workflowId, table.subscriberId),
}));

export const automationEnrollmentsRelations = relations(automationEnrollments, ({ one }) => ({
  workflow: one(automationWorkflows, {
    fields: [automationEnrollments.workflowId],
    references: [automationWorkflows.id],
  }),
  subscriber: one(subscribers, {
    fields: [automationEnrollments.subscriberId],
    references: [subscribers.id],
  }),
}));

// ====== Advanced Analytics ======

export const analyticsDaily = pgTable("analytics_daily", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  date: timestamp("date").notNull(),
  campaignId: varchar("campaign_id").references(() => campaigns.id),
  totalSent: integer("total_sent").notNull().default(0),
  totalDelivered: integer("total_delivered").notNull().default(0),
  totalOpens: integer("total_opens").notNull().default(0),
  uniqueOpens: integer("unique_opens").notNull().default(0),
  totalClicks: integer("total_clicks").notNull().default(0),
  uniqueClicks: integer("unique_clicks").notNull().default(0),
  totalBounces: integer("total_bounces").notNull().default(0),
  totalUnsubscribes: integer("total_unsubscribes").notNull().default(0),
  totalComplaints: integer("total_complaints").notNull().default(0),
  subscriberGrowth: integer("subscriber_growth").notNull().default(0),
  subscriberChurn: integer("subscriber_churn").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  dateIdx: index("analytics_daily_date_idx").on(table.date),
  campaignIdx: index("analytics_daily_campaign_idx").on(table.campaignId),
  dateCampaignIdx: uniqueIndex("analytics_daily_date_campaign_idx").on(table.date, table.campaignId),
}));

export const analyticsDailyRelations = relations(analyticsDaily, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [analyticsDaily.campaignId],
    references: [campaigns.id],
  }),
}));

// Insert schemas for enterprise features
export const insertAbTestVariantSchema = createInsertSchema(abTestVariants).omit({ id: true, sentCount: true, openCount: true, clickCount: true, unsubscribeCount: true, bounceCount: true, isWinner: true, createdAt: true }).extend({
  name: z.string().min(1).max(100),
  allocationPercent: z.number().int().min(1).max(100),
});

export const insertWarmupScheduleSchema = createInsertSchema(warmupSchedules).omit({ id: true, sentToday: true, lastResetDate: true, createdAt: true, currentDay: true }).extend({
  name: z.string().min(1).max(200),
  totalDays: z.number().int().min(1).max(90),
  dailyVolumeCap: z.number().int().min(1),
  maxDailyVolume: z.number().int().min(100),
  rampMultiplier: z.string().regex(/^\d+(\.\d+)?$/, "Must be a number"),
});

export const insertAutomationWorkflowSchema = createInsertSchema(automationWorkflows).omit({ id: true, totalEnrolled: true, totalCompleted: true, totalFailed: true, createdAt: true, updatedAt: true }).extend({
  name: z.string().min(1).max(200),
  triggerType: z.enum(["subscriber_added", "tag_added", "tag_removed", "subscriber_opened", "subscriber_clicked"]),
});

export const insertAnalyticsDailySchema = createInsertSchema(analyticsDaily).omit({ id: true, updatedAt: true });

// Single-row materialized totals — read by /api/analytics/overview so it
// never has to scan campaign_sends/campaign_stats/subscribers/campaigns.
// The rollup refreshes this once per cycle (every 15 minutes).
export const analyticsTotals = pgTable("analytics_totals", {
  id: varchar("id").primaryKey().default(sql`'global'`),
  totalSubscribers: integer("total_subscribers").notNull().default(0),
  totalCampaigns: integer("total_campaigns").notNull().default(0),
  totalSent: integer("total_sent").notNull().default(0),
  totalBounces: integer("total_bounces").notNull().default(0),
  totalOpens: integer("total_opens").notNull().default(0),
  totalClicks: integer("total_clicks").notNull().default(0),
  totalUnsubscribes: integer("total_unsubscribes").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type AnalyticsTotals = typeof analyticsTotals.$inferSelect;

// Database maintenance rules - configurable cleanup for heavy tables
export const dbMaintenanceRules = pgTable("db_maintenance_rules", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tableName: text("table_name").notNull().unique(),
  displayName: text("display_name").notNull(),
  description: text("description"),
  retentionDays: integer("retention_days").notNull().default(90),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at"),
  lastRowsDeleted: integer("last_rows_deleted").default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Database maintenance execution log
export const dbMaintenanceLogs = pgTable("db_maintenance_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  ruleId: varchar("rule_id").notNull().references(() => dbMaintenanceRules.id),
  tableName: text("table_name").notNull(),
  rowsDeleted: integer("rows_deleted").notNull().default(0),
  durationMs: integer("duration_ms").notNull().default(0),
  status: text("status").notNull().default("success"),
  errorMessage: text("error_message"),
  triggeredBy: text("triggered_by").notNull().default("auto"),
  executedAt: timestamp("executed_at").notNull().defaultNow(),
}, (table) => ({
  ruleIdx: index("db_maint_log_rule_idx").on(table.ruleId),
  executedAtIdx: index("db_maint_log_executed_idx").on(table.executedAt),
}));

export const insertDbMaintenanceRuleSchema = createInsertSchema(dbMaintenanceRules).omit({ id: true, lastRunAt: true, lastRowsDeleted: true, createdAt: true });

// Types for enterprise features
export type AbTestVariant = typeof abTestVariants.$inferSelect;
export type InsertAbTestVariant = z.infer<typeof insertAbTestVariantSchema>;

export type WarmupSchedule = typeof warmupSchedules.$inferSelect;
export type InsertWarmupSchedule = z.infer<typeof insertWarmupScheduleSchema>;

export type AutomationWorkflow = typeof automationWorkflows.$inferSelect;
export type InsertAutomationWorkflow = z.infer<typeof insertAutomationWorkflowSchema>;

export type AutomationEnrollment = typeof automationEnrollments.$inferSelect;

export type AnalyticsDaily = typeof analyticsDaily.$inferSelect;
export type InsertAnalyticsDaily = z.infer<typeof insertAnalyticsDailySchema>;

export type TriggerType = "subscriber_added" | "tag_added" | "tag_removed" | "subscriber_opened" | "subscriber_clicked";
export type WorkflowStatus = "draft" | "active" | "paused" | "archived";
export type WarmupStatus = "active" | "paused" | "completed";
export type EnrollmentStatus = "active" | "completed" | "failed" | "cancelled";

export type DbMaintenanceRule = typeof dbMaintenanceRules.$inferSelect;
export type InsertDbMaintenanceRule = z.infer<typeof insertDbMaintenanceRuleSchema>;
export type DbMaintenanceLog = typeof dbMaintenanceLogs.$inferSelect;

// ═══════════════════════════════════════════════════════════════
// MARKETING PRESSURE GUARD (Task #144) — flush audit log
// ═══════════════════════════════════════════════════════════════
// Records every "flush" (manual fail-now) action against deferred sends in
// /campaigns/:id/queue. One row per flush invocation; `count` is the number
// of campaign_sends rows force-failed. Append-only — never updated/deleted.
export const pressureFlushAudit = pgTable("pressure_flush_audit", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id"),
  userId: varchar("user_id"),
  scope: text("scope").notNull(),
  count: integer("count").notNull().default(0),
  reason: text("reason").notNull().default(""),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  campaignIdx: index("pressure_flush_audit_campaign_idx").on(table.campaignId),
  createdAtIdx: index("pressure_flush_audit_created_idx").on(table.createdAt),
}));

export type PressureFlushAudit = typeof pressureFlushAudit.$inferSelect;

// ═══════════════════════════════════════════════════════════════
// PMTA QUEUE MONITORING (Task #193)
// ═══════════════════════════════════════════════════════════════
// Periodic snapshots of `pmta show queue <domain>` output collected over SSH
// from the PMTA host. The collector runs every 5 minutes (lease-table leader
// election in `pmta_collector_leader` — NEVER pg_try_advisory_lock on Neon
// PgBouncer per architectural rule documented in replit.md). The HTTP route
// (`GET /api/pmta/snapshots/latest`) reads cached rows only and NEVER opens
// an SSH connection on the request path.
// One row per configured PMTA host. v1 expects exactly one row (single
// hardcoded server populated from PMTA_SSH_* env on startup), but the
// `server_id` FK on snapshots leaves room for multi-server support without
// a future migration. Credentials are NEVER stored here — only a reference
// to the secret name (`ssh_key_secret_ref`).
export const pmtaServers = pgTable("pmta_servers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  host: text("host").notNull(),
  port: integer("port").notNull().default(22),
  username: text("username").notNull(),
  sshKeySecretRef: text("ssh_key_secret_ref").notNull().default("PMTA_SSH_PRIVATE_KEY"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  uniqueHostPort: uniqueIndex("pmta_servers_host_port_unique").on(table.host, table.port),
}));

export type PmtaServer = typeof pmtaServers.$inferSelect;

export const pmtaQueueSnapshots = pgTable("pmta_queue_snapshots", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  // FK to pmta_servers — nullable in dev when no server row exists yet, but
  // the collector always populates it. Index allows per-server filtering.
  serverId: varchar("server_id").references(() => pmtaServers.id, { onDelete: "set null" }),
  domain: text("domain").notNull(),
  capturedAt: timestamp("captured_at").notNull().defaultNow(),
  // Total messages queued for the domain (pmta `kmsg` aggregate).
  pendingCount: integer("pending_count").notNull().default(0),
  // Lines from the queue dump that match the error pattern
  // (error|timeout|refused|blocked|defer|421|450|451|452|550|554).
  errorCount: integer("error_count").notNull().default(0),
  // 'ok' | 'ssh_error' | 'parse_error'
  status: text("status").notNull().default("ok"),
  errorMessage: text("error_message"),
  // Up to ~50 matched error lines (truncated) for the UI to render verbatim.
  errorLines: jsonb("error_lines").notNull().default(sql`'[]'::jsonb`),
  // Truncated raw stdout (first ~8 KB) for forensics.
  rawExcerpt: text("raw_excerpt"),
}, (table) => ({
  domainCapturedIdx: index("pmta_snapshots_domain_captured_idx").on(table.domain, table.capturedAt),
  capturedAtIdx: index("pmta_snapshots_captured_at_idx").on(table.capturedAt),
  serverIdx: index("pmta_snapshots_server_idx").on(table.serverId),
}));

export type PmtaQueueSnapshot = typeof pmtaQueueSnapshots.$inferSelect;
export type InsertPmtaQueueSnapshot = typeof pmtaQueueSnapshots.$inferInsert;

// Single-row signal table for cross-process operator-triggered refresh.
// Process model: the web HTTP process is NOT necessarily the collector
// leader (split web/worker deployment). Operator hits POST /refresh on
// ANY process → that handler upserts `requested_at = NOW()` here →
// the leader process polls this row every few seconds and, when
// `requested_at > processed_at`, runs an out-of-cycle collectOnce and
// bumps `processed_at`. This is the only durable way to guarantee the
// "Refresh now" button actually causes a tick across PM2 processes
// without a separate message bus.
export const pmtaRefreshSignal = pgTable("pmta_refresh_signal", {
  id: text("id").primaryKey(), // always 'global' — singleton
  requestedAt: timestamp("requested_at"),
  requestedBy: text("requested_by"), // userId for audit
  processedAt: timestamp("processed_at"),
  processedBy: text("processed_by"), // collector process id
});

export type PmtaRefreshSignal = typeof pmtaRefreshSignal.$inferSelect;

// Lease-table leader election for the 5-minute PMTA collector.
// Singleton row keyed on `lock_key='global'`. Holder is the PM2 process id
// + hostname; expires_at is renewed on every successful tick. NEVER use
// pg_try_advisory_lock here — it leaks on Neon's PgBouncer transaction
// pooling (same defect resolved for the pressure-guard drain leader).
export const pmtaCollectorLeader = pgTable("pmta_collector_leader", {
  lockKey: text("lock_key").primaryKey(),
  holder: text("holder").notNull(),
  acquiredAt: timestamp("acquired_at").notNull().defaultNow(),
  expiresAt: timestamp("expires_at").notNull(),
});

// ─────────────────────────────────────────────────────────────────────────
// Pressure-guard operational tables (Tasks #149, #160).
//
// These four tables are also created at runtime by the idempotent raw-SQL
// bootstrap in `server/services/pressure-guard.ts` (CREATE TABLE IF NOT
// EXISTS). They are mirrored here ONLY so `drizzle-kit push --force`
// (run during deploy) sees no schema drift — without these definitions
// drizzle treats them as "removed" tables and, when other new tables are
// added, its rename detector emits interactive prompts and may drop the
// live coordination tables. Keep these definitions byte-for-byte aligned
// with the DDL in pressure-guard.ts; the raw-SQL bootstrap remains the
// self-heal path for installs that predate this schema entry.
// ─────────────────────────────────────────────────────────────────────────

// R3: single-row state table for cluster-wide once/day maintenance.
export const pressureMaintenanceState = pgTable("pressure_maintenance_state", {
  id: boolean("id").primaryKey().default(true),
  lastHeavyRunDate: date("last_heavy_run_date"),
}, (table) => ({
  singleton: check("pressure_maintenance_state_singleton", sql`${table.id} = true`),
}));

export type PressureMaintenanceState = typeof pressureMaintenanceState.$inferSelect;

// Task #149/#160: lease-table for cross-cluster leader election + per-tick
// heartbeat. NEVER pg_try_advisory_lock (leaks on Neon PgBouncer).
export const pressureGuardLeader = pgTable("pressure_guard_leader", {
  lockKey: text("lock_key").primaryKey(),
  holderId: text("holder_id").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastTickAt: timestamp("last_tick_at", { withTimezone: true }),
  lastTickDrained: integer("last_tick_drained").notNull().default(0),
  lastTickErrors: integer("last_tick_errors").notNull().default(0),
  lastTickEligible: integer("last_tick_eligible").notNull().default(0),
});

export type PressureGuardLeader = typeof pressureGuardLeader.$inferSelect;

// Task #160: cross-process drain-tick error log (auto-pruned to 24h).
export const pressureDrainTickErrors = pgTable("pressure_drain_tick_errors", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  holderId: text("holder_id"),
  errorMsg: text("error_msg"),
}, (table) => ({
  // Raw-SQL bootstrap uses `(occurred_at DESC)`; Postgres defaults DESC to
  // NULLS FIRST, so match that exactly (drizzle's .desc() defaults to NULLS
  // LAST) — otherwise push sees index drift.
  occurredAtIdx: index("pressure_drain_tick_errors_occurred_at_idx").on(table.occurredAt.desc().nullsFirst()),
}));

export type PressureDrainTickError = typeof pressureDrainTickErrors.$inferSelect;

// Single-row marker recording that the one-time pressure-guard backfill ran.
export const pressureGuardBackfillDone = pgTable("pressure_guard_backfill_done", {
  id: integer("id").primaryKey(),
});

export type PressureGuardBackfillDone = typeof pressureGuardBackfillDone.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────
// Acquisition Pool (Vivier d'acquisition)
// Keeps newly acquired unsegmented contacts isolated from ordinary segments
// while preserving one canonical subscriber identity per email.
// ─────────────────────────────────────────────────────────────────────────

export const acquisitionPoolSources = pgTable("acquisition_pool_sources", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  status: varchar("status", { length: 32 }).notNull().default("active"),
  pausedAt: timestamp("paused_at"),
  importedTotal: integer("imported_total").notNull().default(0),
  addedCount: integer("added_count").notNull().default(0),
  skippedExistingCount: integer("skipped_existing_count").notNull().default(0),
  skippedInvalidCount: integer("skipped_invalid_count").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  statusIdx: index("acquisition_pool_sources_status_idx").on(table.status),
  createdAtIdx: index("acquisition_pool_sources_created_at_idx").on(table.createdAt),
}));

export type AcquisitionPoolSource = typeof acquisitionPoolSources.$inferSelect;
export type InsertAcquisitionPoolSource = typeof acquisitionPoolSources.$inferInsert;

export const acquisitionPoolMembers = pgTable("acquisition_pool_members", {
  subscriberId: varchar("subscriber_id")
    .primaryKey()
    .references(() => subscribers.id, { onDelete: "cascade" }),
  sourceId: varchar("source_id")
    .notNull()
    .references(() => acquisitionPoolSources.id, { onDelete: "restrict" }),
  status: varchar("status", { length: 32 }).notNull().default("pending"),
  isOpener: boolean("is_opener").notNull().default(false),
  sendsCount: integer("sends_count").notNull().default(0),
  firstSentAt: timestamp("first_sent_at"),
  lastSentAt: timestamp("last_sent_at"),
  qualifiedAt: timestamp("qualified_at"),
  qualifiedCampaignId: varchar("qualified_campaign_id"),
  qualifiedBrandRef: varchar("qualified_brand_ref", { length: 255 }),
  exitedAt: timestamp("exited_at"),
  exitReason: varchar("exit_reason", { length: 64 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  isolatedIdx: index("acquisition_pool_members_isolated_idx")
    .on(table.subscriberId)
    .where(sql`${table.status} <> 'qualified'`),
  sourceStatusIdx: index("acquisition_pool_members_source_status_idx").on(table.sourceId, table.status),
  eligibleIdx: index("acquisition_pool_members_eligible_idx")
    .on(table.sourceId, table.lastSentAt, table.createdAt)
    .where(sql`${table.status} IN ('pending', 'active')`),
}));

export type AcquisitionPoolMember = typeof acquisitionPoolMembers.$inferSelect;
export type InsertAcquisitionPoolMember = typeof acquisitionPoolMembers.$inferInsert;

export const acquisitionPoolSends = pgTable("acquisition_pool_sends", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id")
    .notNull()
    .references(() => campaigns.id, { onDelete: "cascade" }),
  subscriberId: varchar("subscriber_id")
    .notNull()
    .references(() => subscribers.id, { onDelete: "cascade" }),
  sourceId: varchar("source_id")
    .notNull()
    .references(() => acquisitionPoolSources.id, { onDelete: "restrict" }),
  brandRef: varchar("brand_ref", { length: 255 }),
  status: varchar("status", { length: 32 }).notNull().default("reserved"),
  reservedAt: timestamp("reserved_at").notNull().defaultNow(),
  sentAt: timestamp("sent_at"),
  openedAt: timestamp("opened_at"),
  clickedAt: timestamp("clicked_at"),
  unsubscribedAt: timestamp("unsubscribed_at"),
  complainedAt: timestamp("complained_at"),
  bouncedAt: timestamp("bounced_at"),
}, (table) => ({
  campaignSubscriberUnique: uniqueIndex("acquisition_pool_sends_campaign_subscriber_unique").on(
    table.campaignId,
    table.subscriberId,
  ),
  subscriberReservedIdx: index("acquisition_pool_sends_subscriber_reserved_idx").on(
    table.subscriberId,
    table.reservedAt.desc().nullsFirst(),
  ),
  sourceStatusIdx: index("acquisition_pool_sends_source_status_idx").on(table.sourceId, table.status),
}));

export type AcquisitionPoolSend = typeof acquisitionPoolSends.$inferSelect;
export type InsertAcquisitionPoolSend = typeof acquisitionPoolSends.$inferInsert;
