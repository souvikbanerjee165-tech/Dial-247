import crypto from 'node:crypto';
import { JsonCollection } from '../storage/json-store.js';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';
import { ctiStoreService } from '../cti/cti-store.service.js';

function isSupabaseReady(): boolean {
  return Boolean(
    config.supabase.url &&
      !config.supabase.url.includes('your-project-ref') &&
      config.supabase.serviceRoleKey &&
      !config.supabase.serviceRoleKey.includes('your_supabase')
  );
}

function syncProfileToSupabase(profile: IndiaBillingProfile): void {
  if (!isSupabaseReady()) return;
  void supabase
    .from('india_billing_profiles')
    .upsert({
      id: profile.id,
      tenant_id: profile.tenantId,
      plan_id: profile.planId,
      legal_name: profile.legalName,
      gstin: profile.gstin,
      state_code: profile.stateCode,
      billing_email: profile.billingEmail,
      updated_at: profile.updatedAt,
    })
    .then(() => undefined, () => undefined);
}

function syncInvoiceToSupabase(inv: IndiaGstInvoice): void {
  if (!isSupabaseReady()) return;
  void supabase
    .from('india_invoices')
    .upsert({
      id: inv.id,
      tenant_id: inv.tenantId,
      invoice_number: inv.invoiceNumber,
      period_month: inv.periodMonth,
      plan_id: inv.planId,
      base_amount_inr: inv.baseAmountInr,
      used_minutes: inv.usedMinutes,
      included_minutes: inv.includedMinutes,
      overage_minutes: inv.overageMinutes,
      overage_amount_inr: inv.overageAmountInr,
      subtotal_inr: inv.subtotalInr,
      gst_rate_pct: inv.gstRatePct,
      cgst_inr: inv.cgstInr,
      sgst_inr: inv.sgstInr,
      igst_inr: inv.igstInr,
      total_inr: inv.totalInr,
      razorpay_order_id: inv.razorpayOrderId || null,
      status: inv.status,
      created_at: inv.createdAt,
    })
    .then(() => undefined, () => undefined);
}

export type IndiaPlanId = 'starter' | 'growth' | 'scale';

export interface IndiaPlanDef {
  id: IndiaPlanId;
  name: string;
  monthlyInr: number;
  includedMinutes: number;
  overagePerMinInr: number;
  features: string[];
}

export const INDIA_PLANS: Record<IndiaPlanId, IndiaPlanDef> = {
  starter: {
    id: 'starter',
    name: 'Starter',
    monthlyInr: 4999,
    includedMinutes: 500,
    overagePerMinInr: 6,
    features: ['500 AI voice minutes/mo', 'WhatsApp follow-up loop', 'Google Sheets & Webhook sync', 'TRAI & DND guardrails'],
  },
  growth: {
    id: 'growth',
    name: 'Growth',
    monthlyInr: 14999,
    includedMinutes: 2000,
    overagePerMinInr: 5,
    features: ['2,000 AI voice minutes/mo', 'Zoho CRM & LeadSquared sync', 'Chrome Extension CTI', 'Call recordings & transcripts'],
  },
  scale: {
    id: 'scale',
    name: 'Scale',
    monthlyInr: 39999,
    includedMinutes: 7000,
    overagePerMinInr: 4,
    features: ['7,000 AI voice minutes/mo', 'BYOC Indian SIP trunks', 'Multi-line switchboard & team roles', 'Priority SLA & DPDP audit logs'],
  },
};

export interface IndiaBillingProfile {
  id: string; // tenantId
  tenantId: string;
  planId: IndiaPlanId;
  legalName: string;
  gstin: string;
  stateCode: string; // e.g., '27' Maharashtra, '29' Karnataka
  billingEmail: string;
  updatedAt: string;
}

export interface IndiaGstInvoice {
  id: string;
  tenantId: string;
  invoiceNumber: string;
  periodMonth: string; // YYYY-MM
  planId: IndiaPlanId;
  baseAmountInr: number;
  usedMinutes: number;
  includedMinutes: number;
  overageMinutes: number;
  overageAmountInr: number;
  subtotalInr: number;
  gstRatePct: number;
  cgstInr: number;
  sgstInr: number;
  igstInr: number;
  totalInr: number;
  razorpayOrderId?: string;
  status: 'draft' | 'pending_payment' | 'paid';
  createdAt: string;
}

const SUPPLIER_STATE_CODE = process.env.DIAL247_SUPPLIER_STATE_CODE || '27'; // Maharashtra default

export function computeGstBreakdown(
  subtotalInr: number,
  customerStateCode: string,
  supplierStateCode = SUPPLIER_STATE_CODE
): { gstRatePct: number; cgstInr: number; sgstInr: number; igstInr: number; totalInr: number } {
  const gstRatePct = 18;
  const totalGst = Math.round(subtotalInr * (gstRatePct / 100) * 100) / 100;
  const isIntraState = customerStateCode && customerStateCode === supplierStateCode;

  if (isIntraState) {
    const half = Math.round((totalGst / 2) * 100) / 100;
    return {
      gstRatePct,
      cgstInr: half,
      sgstInr: Math.round((totalGst - half) * 100) / 100,
      igstInr: 0,
      totalInr: Math.round((subtotalInr + totalGst) * 100) / 100,
    };
  }

  return {
    gstRatePct,
    cgstInr: 0,
    sgstInr: 0,
    igstInr: totalGst,
    totalInr: Math.round((subtotalInr + totalGst) * 100) / 100,
  };
}

export function verifyRazorpaySignature(
  orderId: string,
  paymentId: string,
  signature: string,
  keySecret: string
): boolean {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  if (expected.length !== signature.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

class IndiaBillingService {
  private profiles = new JsonCollection<IndiaBillingProfile>('dial247_india_billing_profiles', { maxItems: 1000 });
  private invoices = new JsonCollection<IndiaGstInvoice>('dial247_india_invoices', { maxItems: 5000 });

  public listPlans(): IndiaPlanDef[] {
    return Object.values(INDIA_PLANS);
  }

  public getProfile(tenantId: string): IndiaBillingProfile {
    const existing = this.profiles.get(tenantId);
    if (existing) return existing;
    const init: IndiaBillingProfile = {
      id: tenantId,
      tenantId,
      planId: 'starter',
      legalName: '',
      gstin: '',
      stateCode: SUPPLIER_STATE_CODE,
      billingEmail: '',
      updatedAt: new Date().toISOString(),
    };
    this.profiles.set(init);
    return init;
  }

  public saveProfile(tenantId: string, patch: Partial<Omit<IndiaBillingProfile, 'id' | 'tenantId'>>): IndiaBillingProfile {
    const cur = this.getProfile(tenantId);
    const validPlan: IndiaPlanId =
      patch.planId && patch.planId in INDIA_PLANS ? patch.planId : cur.planId;
    const updated: IndiaBillingProfile = {
      ...cur,
      ...patch,
      planId: validPlan,
      gstin: typeof patch.gstin === 'string' ? patch.gstin.trim().toUpperCase() : cur.gstin,
      updatedAt: new Date().toISOString(),
    };
    this.profiles.set(updated);
    syncProfileToSupabase(updated);
    return updated;
  }

  public async getCurrentUsageAndEstimate(tenantId: string, monthOverride?: string) {
    const profile = this.getProfile(tenantId);
    const plan = INDIA_PLANS[profile.planId];
    const periodMonth = monthOverride || new Date().toISOString().slice(0, 7);

    const logs = ctiStoreService
      .allCallLogsForTenant(tenantId)
      .filter((l) => (l.createdAt || '').startsWith(periodMonth));

    const totalSec = logs.reduce((acc, l) => acc + (Number(l.durationSec) || 0), 0);
    const usedMinutes = Math.ceil(totalSec / 60);
    const overageMinutes = Math.max(0, usedMinutes - plan.includedMinutes);
    const overageAmountInr = overageMinutes * plan.overagePerMinInr;
    const subtotalInr = plan.monthlyInr + overageAmountInr;
    const gst = computeGstBreakdown(subtotalInr, profile.stateCode || SUPPLIER_STATE_CODE);

    return {
      periodMonth,
      profile,
      plan,
      callCount: logs.length,
      usedMinutes,
      includedMinutes: plan.includedMinutes,
      overageMinutes,
      overageAmountInr,
      subtotalInr,
      ...gst,
    };
  }

  public async createRazorpayOrderInvoice(tenantId: string): Promise<IndiaGstInvoice> {
    const estimate = await this.getCurrentUsageAndEstimate(tenantId);
    const invId = `inv_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const invoiceNumber = `D247/${estimate.periodMonth.replace('-', '')}/${invId.slice(-4).toUpperCase()}`;

    let razorpayOrderId = `order_sandbox_${crypto.randomBytes(6).toString('hex')}`;
    const keyId = process.env.RAZORPAY_KEY_ID?.trim();
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();

    if (keyId && keySecret) {
      try {
        const basic = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const resp = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basic}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: Math.round(estimate.totalInr * 100), // paise
            currency: 'INR',
            receipt: invoiceNumber,
            notes: { tenantId, planId: estimate.plan.id, gstin: estimate.profile.gstin },
          }),
        });
        if (resp.ok) {
          const data: any = await resp.json();
          if (data?.id) razorpayOrderId = data.id;
        }
      } catch {
        // Fallback to sandbox order id if Razorpay unreachable
      }
    }

    const invoice: IndiaGstInvoice = {
      id: invId,
      tenantId,
      invoiceNumber,
      periodMonth: estimate.periodMonth,
      planId: estimate.plan.id,
      baseAmountInr: estimate.plan.monthlyInr,
      usedMinutes: estimate.usedMinutes,
      includedMinutes: estimate.includedMinutes,
      overageMinutes: estimate.overageMinutes,
      overageAmountInr: estimate.overageAmountInr,
      subtotalInr: estimate.subtotalInr,
      gstRatePct: estimate.gstRatePct,
      cgstInr: estimate.cgstInr,
      sgstInr: estimate.sgstInr,
      igstInr: estimate.igstInr,
      totalInr: estimate.totalInr,
      razorpayOrderId,
      status: 'pending_payment',
      createdAt: new Date().toISOString(),
    };
    this.invoices.set(invoice);
    syncInvoiceToSupabase(invoice);
    return invoice;
  }

  public getInvoice(tenantId: string, invoiceId: string): IndiaGstInvoice | null {
    const inv = this.invoices.get(invoiceId);
    if (!inv || inv.tenantId !== tenantId) return null;
    return inv;
  }

  public renderInvoiceHtml(tenantId: string, invoiceId: string): string | null {
    const inv = this.getInvoice(tenantId, invoiceId);
    if (!inv) return null;
    const profile = this.getProfile(tenantId);
    const esc = (s: string) =>
      String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Tax Invoice ${esc(inv.invoiceNumber)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 32px auto; color: #0f172a; padding: 0 16px; }
    .head { display: flex; justify-content: space-between; border-bottom: 2px solid #0f172a; padding-bottom: 12px; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 10px 8px; text-align: left; font-size: 13px; }
    .right { text-align: right; }
    .total { font-weight: 700; font-size: 16px; }
    @media print { .no-print { display: none; } }
  </style>
</head>
<body>
  <div class="head">
    <div>
      <h1 style="margin:0;font-size:22px;">Dial247 Tax Invoice</h1>
      <p style="margin:4px 0;font-size:12px;color:#475569;">SAC 998314 — Cloud Telephony &amp; AI SaaS Services</p>
    </div>
    <div class="right" style="font-size:12px;">
      <div><strong>${esc(inv.invoiceNumber)}</strong></div>
      <div>Period: ${esc(inv.periodMonth)}</div>
      <div>Status: ${esc(inv.status.toUpperCase())}</div>
    </div>
  </div>
  <p style="font-size:13px;margin-top:16px;">
    <strong>Bill To:</strong> ${esc(profile.legalName || tenantId)}<br />
    <strong>GSTIN:</strong> ${esc(profile.gstin || 'Unregistered')} | <strong>State Code:</strong> ${esc(profile.stateCode)}<br />
    <strong>Razorpay Order:</strong> ${esc(inv.razorpayOrderId || 'N/A')}
  </p>
  <table>
    <thead><tr><th>Description</th><th class="right">Qty</th><th class="right">Amount (INR)</th></tr></thead>
    <tbody>
      <tr><td>Dial247 ${esc(inv.planId.toUpperCase())} Plan (${inv.includedMinutes} mins included)</td><td class="right">1</td><td class="right">₹${inv.baseAmountInr.toFixed(2)}</td></tr>
      <tr><td>AI Voice Overage Minutes (${inv.usedMinutes} used)</td><td class="right">${inv.overageMinutes}</td><td class="right">₹${inv.overageAmountInr.toFixed(2)}</td></tr>
      <tr><td>Subtotal</td><td></td><td class="right">₹${inv.subtotalInr.toFixed(2)}</td></tr>
      ${inv.igstInr > 0
        ? `<tr><td>IGST (${inv.gstRatePct}%)</td><td></td><td class="right">₹${inv.igstInr.toFixed(2)}</td></tr>`
        : `<tr><td>CGST (9%)</td><td></td><td class="right">₹${inv.cgstInr.toFixed(2)}</td></tr>
           <tr><td>SGST (9%)</td><td></td><td class="right">₹${inv.sgstInr.toFixed(2)}</td></tr>`}
      <tr class="total"><td>Total Payable</td><td></td><td class="right">₹${inv.totalInr.toFixed(2)}</td></tr>
    </tbody>
  </table>
  <button class="no-print" onclick="window.print()" style="margin-top:20px;padding:8px 16px;cursor:pointer;">Print / Save as PDF</button>
</body>
</html>`;
  }

  public listInvoices(tenantId: string): IndiaGstInvoice[] {
    return this.invoices
      .filter((i) => i.tenantId === tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public markInvoicePaid(tenantId: string, orderId: string, paymentId: string, signature: string): { ok: boolean; invoice?: IndiaGstInvoice; error?: string } {
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
    if (!verifyRazorpaySignature(orderId, paymentId, signature, keySecret)) {
      return { ok: false, error: 'Invalid Razorpay payment signature.' };
    }
    const match = this.invoices.filter((i) => i.tenantId === tenantId && i.razorpayOrderId === orderId)[0];
    if (!match) return { ok: false, error: 'Invoice not found for orderId.' };
    const updated: IndiaGstInvoice = { ...match, status: 'paid' };
    this.invoices.set(updated);
    syncInvoiceToSupabase(updated);
    return { ok: true, invoice: updated };
  }
}

export const indiaBillingService = new IndiaBillingService();
