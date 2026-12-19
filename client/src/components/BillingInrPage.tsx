import React, { useEffect, useState } from 'react';
import { CheckCircle2, CreditCard, Printer, Receipt, Save } from 'lucide-react';
import { dial247Api, getStaffApiKey, getTenantId } from '../services/api';

function loadRazorpayCheckoutScript(): Promise<boolean> {
  return new Promise((resolve) => {
    if ((window as any).Razorpay) return resolve(true);
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export const BillingInrPage: React.FC = () => {
  const [plans, setPlans] = useState<Array<{ id: string; name: string; monthlyInr: number; includedMinutes: number; overagePerMinInr: number; features: string[] }>>([]);
  const [razorpayKeyId, setRazorpayKeyId] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<any>(null);
  const [invoices, setInvoices] = useState<any[]>([]);
  const [legalName, setLegalName] = useState('');
  const [gstin, setGstin] = useState('');
  const [stateCode, setStateCode] = useState('27');
  const [billingEmail, setBillingEmail] = useState('');
  const [toast, setToast] = useState<string | null>(null);

  const load = async () => {
    const [pRes, uRes] = await Promise.all([dial247Api.getIndiaPlans(), dial247Api.getIndiaBillingUsage()]);
    if (pRes.ok && Array.isArray(pRes.data?.plans)) {
      setPlans(pRes.data.plans);
      setRazorpayKeyId((pRes.data as any)?.razorpayKeyId || null);
    }
    if (uRes.ok && uRes.data?.estimate) {
      setEstimate(uRes.data.estimate);
      setInvoices(uRes.data.invoices || []);
      setLegalName(uRes.data.estimate.profile?.legalName || '');
      setGstin(uRes.data.estimate.profile?.gstin || '');
      setStateCode(uRes.data.estimate.profile?.stateCode || '27');
      setBillingEmail(uRes.data.estimate.profile?.billingEmail || '');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const selectPlan = async (planId: string) => {
    await dial247Api.saveIndiaBillingProfile({ planId });
    setToast(`Switched billing estimate to ${planId.toUpperCase()} plan.`);
    void load();
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await dial247Api.saveIndiaBillingProfile({ legalName, gstin, stateCode, billingEmail });
    setToast(res.ok ? 'Saved GST billing profile.' : 'Could not save billing profile.');
    void load();
  };

  const handlePrintInvoice = async (invoiceId: string) => {
    const resp = await fetch(`/api/v1/india-billing/invoices/${encodeURIComponent(invoiceId)}/html`, {
      headers: {
        'X-Staff-Key': getStaffApiKey(),
        'X-Clinic-Id': getTenantId(),
      },
    });
    if (!resp.ok) {
      setToast('Unable to open printable GST invoice.');
      return;
    }
    const html = await resp.text();
    const w = window.open('', '_blank', 'noopener,noreferrer');
    if (w) {
      w.document.write(html);
      w.document.close();
    }
  };

  const handlePayRazorpay = async (inv: any) => {
    if (!razorpayKeyId) {
      setToast(`Sandbox order ${inv.razorpayOrderId}: configure RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET for live checkout.`);
      return;
    }
    const loaded = await loadRazorpayCheckoutScript();
    if (!loaded) {
      setToast('Failed to load Razorpay Checkout.js.');
      return;
    }
    const rzp = new (window as any).Razorpay({
      key: razorpayKeyId,
      amount: Math.round(inv.totalInr * 100),
      currency: 'INR',
      name: 'Dial247',
      description: `Invoice ${inv.invoiceNumber}`,
      order_id: inv.razorpayOrderId,
      handler: () => setToast(`Payment submitted for ${inv.invoiceNumber}.`),
    });
    rzp.open();
  };

  const handleGenerateOrder = async () => {
    const res = await dial247Api.createRazorpayOrder();
    if (res.ok && res.data?.invoice) {
      setToast(`Generated GST invoice ${res.data.invoice.invoiceNumber} (Razorpay Order: ${res.data.invoice.razorpayOrderId})`);
      void load();
    } else {
      setToast('Failed to generate invoice.');
    }
  };

  return (
    <div className="space-y-6">
      {/* Plans */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {plans.map((p) => {
          const active = estimate?.plan?.id === p.id;
          return (
            <div
              key={p.id}
              className={`rounded-2xl border p-5 ${
                active ? 'border-indigo-500 bg-indigo-950/30' : 'border-slate-800 bg-slate-900'
              }`}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white">{p.name}</h3>
                {active && <span className="rounded-full bg-indigo-500/20 px-2.5 py-0.5 text-[10px] text-indigo-200">Current</span>}
              </div>
              <div className="mt-2 text-2xl font-bold text-white">
                ₹{p.monthlyInr.toLocaleString('en-IN')}<span className="text-xs font-normal text-slate-400">/mo + 18% GST</span>
              </div>
              <div className="mt-1 text-xs text-slate-400">
                {p.includedMinutes.toLocaleString('en-IN')} mins included • ₹{p.overagePerMinInr}/min overage
              </div>
              <ul className="mt-4 space-y-1.5 text-xs text-slate-300">
                {p.features.map((f) => (
                  <li key={f} className="flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> {f}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                onClick={() => selectPlan(p.id)}
                className="mt-4 w-full rounded-xl bg-indigo-600 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                {active ? 'Selected' : `Choose ${p.name}`}
              </button>
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Live Metering & GST Summary */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <CreditCard className="h-4 w-4 text-emerald-400" />
            <h2 className="text-base font-semibold text-white">Current Month Metering & GST</h2>
          </div>
          {estimate ? (
            <div className="space-y-2 text-xs">
              <div className="flex justify-between text-slate-300">
                <span>AI Voice Minutes Used ({estimate.periodMonth})</span>
                <span className="font-mono">{estimate.usedMinutes} / {estimate.includedMinutes} min</span>
              </div>
              <div className="flex justify-between text-slate-300">
                <span>Base Plan ({estimate.plan.name})</span>
                <span className="font-mono">₹{estimate.plan.monthlyInr.toLocaleString('en-IN')}</span>
              </div>
              <div className="flex justify-between text-slate-300">
                <span>Overage ({estimate.overageMinutes} min)</span>
                <span className="font-mono">₹{estimate.overageAmountInr.toLocaleString('en-IN')}</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>CGST (9%) + SGST (9%) / IGST (18%)</span>
                <span className="font-mono">
                  {estimate.igstInr > 0
                    ? `IGST ₹${estimate.igstInr}`
                    : `₹${estimate.cgstInr} + ₹${estimate.sgstInr}`}
                </span>
              </div>
              <div className="flex justify-between border-t border-slate-800 pt-2 text-sm font-bold text-white">
                <span>Total Payable</span>
                <span className="font-mono">₹{estimate.totalInr.toLocaleString('en-IN')}</span>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-400">Loading usage...</p>
          )}
          <button
            type="button"
            onClick={handleGenerateOrder}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-2.5 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            <Receipt className="h-3.5 w-3.5" /> Generate GST Invoice & Razorpay Order
          </button>
        </div>

        {/* GSTIN Billing Profile */}
        <form onSubmit={handleSaveProfile} className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-3">
          <h2 className="text-base font-semibold text-white">GSTIN Billing Details</h2>
          <input
            value={legalName}
            onChange={(e) => setLegalName(e.target.value)}
            placeholder="Legal Company Name"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <div className="grid grid-cols-2 gap-3">
            <input
              value={gstin}
              onChange={(e) => setGstin(e.target.value)}
              placeholder="GSTIN (e.g. 27ABCDE1234F1Z5)"
              className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
            />
            <input
              value={stateCode}
              onChange={(e) => setStateCode(e.target.value)}
              placeholder="State Code (27=MH, 29=KA)"
              className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
            />
          </div>
          <input
            type="email"
            value={billingEmail}
            onChange={(e) => setBillingEmail(e.target.value)}
            placeholder="accounts@company.in"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Save className="h-3.5 w-3.5" /> Save GST Profile
          </button>
        </form>
      </div>

      {toast && <p className="text-xs text-emerald-300">{toast}</p>}

      {invoices.length > 0 && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
          <h3 className="mb-3 text-sm font-semibold text-white">GST Invoices</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-4">Invoice #</th>
                  <th className="py-2 pr-4">Period</th>
                  <th className="py-2 pr-4">Total (INR)</th>
                  <th className="py-2 pr-4">Razorpay Order</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {invoices.map((inv) => (
                  <tr key={inv.id}>
                    <td className="py-2 pr-4 font-mono text-white">{inv.invoiceNumber}</td>
                    <td className="py-2 pr-4 text-slate-300">{inv.periodMonth}</td>
                    <td className="py-2 pr-4 font-mono text-emerald-300">₹{inv.totalInr.toLocaleString('en-IN')}</td>
                    <td className="py-2 pr-4 font-mono text-slate-400">{inv.razorpayOrderId}</td>
                    <td className="py-2 pr-4 text-amber-300">{inv.status}</td>
                    <td className="py-2 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => handlePrintInvoice(inv.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-200 hover:border-indigo-500"
                      >
                        <Printer className="h-3 w-3" /> GST PDF
                      </button>
                      {inv.status !== 'paid' && (
                        <button
                          type="button"
                          onClick={() => handlePayRazorpay(inv)}
                          className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                        >
                          Pay ₹
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
