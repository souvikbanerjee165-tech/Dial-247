-- Phase 4: DND/NCPR suppression list, India billing profiles, and GST invoice ledger

CREATE TABLE IF NOT EXISTS dnc_opt_outs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'Opt-out requested',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, phone)
);

CREATE INDEX IF NOT EXISTS idx_dnc_opt_outs_tenant_phone
  ON dnc_opt_outs (tenant_id, phone);

CREATE TABLE IF NOT EXISTS india_billing_profiles (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE,
  plan_id TEXT NOT NULL DEFAULT 'starter',
  legal_name TEXT,
  gstin TEXT,
  state_code TEXT NOT NULL DEFAULT '27',
  billing_email TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS india_invoices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  invoice_number TEXT NOT NULL UNIQUE,
  period_month TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  base_amount_inr NUMERIC(12, 2) NOT NULL,
  used_minutes INTEGER NOT NULL DEFAULT 0,
  included_minutes INTEGER NOT NULL DEFAULT 0,
  overage_minutes INTEGER NOT NULL DEFAULT 0,
  overage_amount_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
  subtotal_inr NUMERIC(12, 2) NOT NULL,
  gst_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 18,
  cgst_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
  sgst_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
  igst_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_inr NUMERIC(12, 2) NOT NULL,
  razorpay_order_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending_payment',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dnc_opt_outs ENABLE ROW LEVEL SECURITY;
ALTER TABLE india_billing_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE india_invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dnc_opt_outs_tenant_isolation ON dnc_opt_outs;
CREATE POLICY dnc_opt_outs_tenant_isolation ON dnc_opt_outs
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');

DROP POLICY IF EXISTS india_billing_profiles_tenant_isolation ON india_billing_profiles;
CREATE POLICY india_billing_profiles_tenant_isolation ON india_billing_profiles
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');

DROP POLICY IF EXISTS india_invoices_tenant_isolation ON india_invoices;
CREATE POLICY india_invoices_tenant_isolation ON india_invoices
  USING (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) OR auth.role() = 'service_role');
