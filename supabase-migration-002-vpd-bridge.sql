-- BRPD Inspector: Migration 002 - Virtual PD bridge columns and tables.
-- Run in the BRPD Supabase project: Dashboard > SQL Editor > New query.
--
-- Safe to run BEFORE deploying the new app: it only adds columns and
-- server-only tables, and the current app keeps working. Run it first, so the
-- new app's sync (which sends these columns) works from its first minute.
-- Sign-in is enforced separately by migration 003.

-- =============================================================================
-- 1. Columns the app already uses locally but never synced, plus sign-off.
-- =============================================================================
ALTER TABLE inspections ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE inspections ADD COLUMN IF NOT EXISTS signed_off_at TIMESTAMPTZ;
ALTER TABLE inspections ADD COLUMN IF NOT EXISTS signed_off_by TEXT;

-- =============================================================================
-- 2. Virtual PD bridge columns on check items.
--    Inspector-owned (synced from the device): action_id, due_date,
--      required_verification, bridge_revision.
--    Server-owned (written ONLY by /api/vpd/relay and /api/webhooks/virtual-pd;
--      the device never sends them): everything else below.
--    status is never changed by the bridge: it stays what the inspector saw.
-- =============================================================================
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS action_id UUID;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS due_date DATE;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS required_verification TEXT NOT NULL DEFAULT '';
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS bridge_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS external_query_id UUID;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS vpd_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS vpd_status TEXT
  CHECK (vpd_status IN ('open', 'evidence_submitted', 'needs_rework', 'closed', 'wont_close', 'withdrawn'));
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS vpd_permalink TEXT;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS evidence_urls TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS evidence_files JSONB NOT NULL DEFAULT '[]';
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS close_out_note TEXT;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS close_out_by TEXT;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS decision_note TEXT;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS closed_by TEXT;
ALTER TABLE check_items ADD COLUMN IF NOT EXISTS closure_source TEXT CHECK (closure_source IN ('vpd', 'inspector'));

CREATE INDEX IF NOT EXISTS idx_check_items_action_id ON check_items(action_id);

-- =============================================================================
-- 3. Server-only tables (RLS on, no write policies: only the service role).
-- =============================================================================

-- One BRPD project <-> one Virtual PD link. Holds the HMAC secret, so it must
-- never be readable from the browser.
CREATE TABLE IF NOT EXISTS vpd_links (
  brpd_project_id             UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  vpd_base_url                TEXT NOT NULL,
  link_id                     UUID NOT NULL UNIQUE,
  secret                      TEXT NOT NULL,
  previous_secret             TEXT,
  previous_secret_expires_at  TIMESTAMPTZ,
  updated_by                  TEXT,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Webhooks already processed (idempotency on event_id).
CREATE TABLE IF NOT EXISTS vpd_inbound_events (
  event_id     UUID PRIMARY KEY,
  link_id      UUID NOT NULL,
  status_code  INTEGER NOT NULL,
  response     JSONB NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Audit log of every bridge event on an inspection (both directions).
CREATE TABLE IF NOT EXISTS audit_log (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id     UUID REFERENCES projects(id) ON DELETE CASCADE,
  inspection_id  UUID REFERENCES inspections(id) ON DELETE CASCADE,
  action_id      UUID,
  event          TEXT NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('brpd', 'vpd')),
  actor          TEXT,
  detail         JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_inspection ON audit_log(inspection_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action_id, created_at);

ALTER TABLE vpd_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE vpd_inbound_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

-- Signed-in users may READ the audit log; only the server writes it.
DROP POLICY IF EXISTS "Signed-in users read audit log" ON audit_log;
CREATE POLICY "Signed-in users read audit log" ON audit_log FOR SELECT TO authenticated USING (true);

REVOKE ALL ON vpd_links, vpd_inbound_events, audit_log FROM anon, authenticated;
GRANT SELECT ON audit_log TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON vpd_links, vpd_inbound_events, audit_log TO service_role;
