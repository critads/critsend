import { pool } from "./db";
import { logger } from "./logger";

let bootstrapPromise: Promise<void> | null = null;

async function runAcquisitionPoolBootstrap(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('acquisition_pool_bootstrap'))");

    await client.query(`
      CREATE TABLE IF NOT EXISTS acquisition_pool_sources (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(255) NOT NULL,
        description text,
        status varchar(32) NOT NULL DEFAULT 'active',
        paused_at timestamp,
        imported_total integer NOT NULL DEFAULT 0,
        added_count integer NOT NULL DEFAULT 0,
        skipped_existing_count integer NOT NULL DEFAULT 0,
        skipped_invalid_count integer NOT NULL DEFAULT 0,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_sources_status_idx
      ON acquisition_pool_sources (status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_sources_created_at_idx
      ON acquisition_pool_sources (created_at)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS acquisition_pool_members (
        subscriber_id varchar PRIMARY KEY REFERENCES subscribers(id) ON DELETE CASCADE,
        source_id varchar NOT NULL REFERENCES acquisition_pool_sources(id) ON DELETE RESTRICT,
        status varchar(32) NOT NULL DEFAULT 'pending',
        is_opener boolean NOT NULL DEFAULT false,
        sends_count integer NOT NULL DEFAULT 0,
        first_sent_at timestamp,
        last_sent_at timestamp,
        qualified_at timestamp,
        qualified_campaign_id varchar,
        qualified_brand_ref varchar(255),
        exited_at timestamp,
        exit_reason varchar(64),
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_members_isolated_idx
      ON acquisition_pool_members (subscriber_id)
      WHERE status <> 'qualified'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_members_source_status_idx
      ON acquisition_pool_members (source_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_members_eligible_idx
      ON acquisition_pool_members (source_id, last_sent_at, created_at)
      WHERE status IN ('pending', 'active')
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS acquisition_pool_sends (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id varchar NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        subscriber_id varchar NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
        source_id varchar NOT NULL REFERENCES acquisition_pool_sources(id) ON DELETE RESTRICT,
        brand_ref varchar(255),
        status varchar(32) NOT NULL DEFAULT 'reserved',
        reserved_at timestamp NOT NULL DEFAULT now(),
        sent_at timestamp,
        opened_at timestamp,
        clicked_at timestamp,
        unsubscribed_at timestamp,
        complained_at timestamp,
        bounced_at timestamp
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS acquisition_pool_sends_campaign_subscriber_unique
      ON acquisition_pool_sends (campaign_id, subscriber_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_sends_subscriber_reserved_idx
      ON acquisition_pool_sends (subscriber_id, reserved_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS acquisition_pool_sends_source_status_idx
      ON acquisition_pool_sends (source_id, status)
    `);

    await client.query(`
      ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS acquisition_pool_enabled boolean NOT NULL DEFAULT false
    `);
    await client.query(`
      ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS acquisition_pool_percent double precision NOT NULL DEFAULT 1
    `);
    await client.query(`
      ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS acquisition_pool_reserved_count integer NOT NULL DEFAULT 0
    `);
    await client.query(`
      ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS acquisition_pool_phase varchar(16)
    `);
    await client.query(`
      ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS acquisition_pool_cursor_id varchar(36)
    `);

    await client.query("COMMIT");
    logger.info("[ACQUISITION_POOL] Schema ready");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function ensureAcquisitionPoolSchema(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = runAcquisitionPoolBootstrap().catch((error) => {
      bootstrapPromise = null;
      throw error;
    });
  }
  return bootstrapPromise;
}
