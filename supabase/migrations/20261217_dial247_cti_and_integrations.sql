-- Dial247 India AI Cloud Telephony, Playbooks, CRM Integrations & DLT/TRAI Compliance Schema

CREATE TABLE IF NOT EXISTS cti_call_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  from_number TEXT NOT NULL,
  to_number TEXT NOT NULL,
  contact_name TEXT,
  agent_mode TEXT NOT NULL DEFAULT 'ai' CHECK (agent_mode IN ('ai', 'human', 'hybrid')),
  playbook_id TEXT,
  status TEXT NOT NULL DEFAULT 'initiating',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  transcript TEXT,
  sentiment TEXT,
  intent TEXT,
  budget_inr TEXT,
  lead_score INTEGER,
  whatsapp_sent BOOLEAN NOT NULL DEFAULT FALSE,
  crm_sync_results JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cti_call_logs_tenant_created
  ON cti_call_logs (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_playbooks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  industry TEXT NOT NULL DEFAULT 'general',
  agent_name TEXT NOT NULL DEFAULT 'Aarav',
  language TEXT NOT NULL DEFAULT 'Hinglish',
  system_prompt TEXT NOT NULL,
  whatsapp_template TEXT NOT NULL,
  transfer_number TEXT,
  auto_whatsapp BOOLEAN NOT NULL DEFAULT TRUE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_playbooks_tenant
  ON agent_playbooks (tenant_id);

CREATE TABLE IF NOT EXISTS crm_integrations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('zoho', 'leadsquared', 'google_sheets', 'webhook')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_sync_at TIMESTAMPTZ,
  last_sync_status TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, provider)
);

CREATE TABLE IF NOT EXISTS dlt_compliance_configs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE,
  dlt_entity_id TEXT,
  dlt_header TEXT,
  dlt_template_id TEXT,
  enforce_trai_hours BOOLEAN NOT NULL DEFAULT TRUE,
  dnd_scrub_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  byoc_carrier TEXT NOT NULL DEFAULT 'telnyx',
  byoc_sip_uri TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable Row Level Security (RLS) on all Dial247 tables
ALTER TABLE cti_call_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE dlt_compliance_configs ENABLE ROW LEVEL SECURITY;

-- Tenant-scoped RLS policies (expects app.tenant_id or service_role)
DROP POLICY IF EXISTS cti_call_logs_tenant_isolation ON cti_call_logs;
CREATE POLICY cti_call_logs_tenant_isolation ON cti_call_logs
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');

DROP POLICY IF EXISTS agent_playbooks_tenant_isolation ON agent_playbooks;
CREATE POLICY agent_playbooks_tenant_isolation ON agent_playbooks
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');

DROP POLICY IF EXISTS crm_integrations_tenant_isolation ON crm_integrations;
CREATE POLICY crm_integrations_tenant_isolation ON crm_integrations
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');

DROP POLICY IF EXISTS dlt_compliance_configs_tenant_isolation ON dlt_compliance_configs;
CREATE POLICY dlt_compliance_configs_tenant_isolation ON dlt_compliance_configs
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');
