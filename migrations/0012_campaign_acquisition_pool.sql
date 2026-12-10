-- Migration 0012: Campaign Acquisition Pool opt-in columns
-- Production deployments run with SKIP_SCHEMA_PUSH=1, so run this idempotent
-- DDL before deploying the new code.

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS acquisition_pool_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS acquisition_pool_percent double precision NOT NULL DEFAULT 1;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS acquisition_pool_reserved_count integer NOT NULL DEFAULT 0;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS acquisition_pool_phase varchar(16);

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS acquisition_pool_cursor_id varchar(36);
