-- Phase 8: Persistent Supabase tables for outbound campaigns and IVR/ACD queue configs

CREATE TABLE IF NOT EXISTS dial_campaigns (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  playbook_id TEXT,
  agent_mode TEXT NOT NULL DEFAULT 'ai',
  concurrency INTEGER NOT NULL DEFAULT 2,
  max_retries INTEGER NOT NULL DEFAULT 2,
  retry_delay_min INTEGER NOT NULL DEFAULT 60,
  is_transactional BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'draft',
  leads JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dial_campaigns_tenant
  ON dial_campaigns (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ivr_queue_configs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE,
  business_hours_start_ist TEXT NOT NULL DEFAULT '09:00',
  business_hours_end_ist TEXT NOT NULL DEFAULT '20:00',
  greeting TEXT NOT NULL,
  after_hours_greeting TEXT NOT NULL,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  agents JSONB NOT NULL DEFAULT '[]'::jsonb,
  next_agent_cursor JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dial_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE ivr_queue_configs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dial_campaigns_tenant_isolation ON dial_campaigns;
CREATE POLICY dial_campaigns_tenant_isolation ON dial_campaigns
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');

DROP POLICY IF EXISTS ivr_queue_configs_tenant_isolation ON ivr_queue_configs;
CREATE POLICY ivr_queue_configs_tenant_isolation ON ivr_queue_configs
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');
