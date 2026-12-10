-- Migration 0011: Acquisition Pool (Vivier d'acquisition)
-- Production deployments run with SKIP_SCHEMA_PUSH=1, so run this idempotent
-- DDL before deploying the new code.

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
);

CREATE INDEX IF NOT EXISTS acquisition_pool_sources_status_idx
  ON acquisition_pool_sources (status);

CREATE INDEX IF NOT EXISTS acquisition_pool_sources_created_at_idx
  ON acquisition_pool_sources (created_at);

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
);

-- Partial index for fast NOT EXISTS isolation on ordinary segment queries.
CREATE INDEX IF NOT EXISTS acquisition_pool_members_isolated_idx
  ON acquisition_pool_members (subscriber_id)
  WHERE status <> 'qualified';

CREATE INDEX IF NOT EXISTS acquisition_pool_members_source_status_idx
  ON acquisition_pool_members (source_id, status);

CREATE INDEX IF NOT EXISTS acquisition_pool_members_eligible_idx
  ON acquisition_pool_members (source_id, last_sent_at, created_at)
  WHERE status IN ('pending', 'active');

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
);

CREATE UNIQUE INDEX IF NOT EXISTS acquisition_pool_sends_campaign_subscriber_unique
  ON acquisition_pool_sends (campaign_id, subscriber_id);

CREATE INDEX IF NOT EXISTS acquisition_pool_sends_subscriber_reserved_idx
  ON acquisition_pool_sends (subscriber_id, reserved_at DESC);

CREATE INDEX IF NOT EXISTS acquisition_pool_sends_source_status_idx
  ON acquisition_pool_sends (source_id, status);
