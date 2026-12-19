import React, { useEffect, useState } from 'react';
import { Ban, Download, PhoneForwarded, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { dial247Api } from '../services/api';
import type { ComplianceSettings } from '../types/dial247';

const CARRIERS = [
  { id: 'telnyx', label: 'Telnyx (International + Verified DID)' },
  { id: 'exotel', label: 'Exotel (India PSTN BYOC)' },
  { id: 'ozonetel', label: 'Ozonetel (India CloudAgent BYOC)' },
  { id: 'myoperator', label: 'MyOperator (India SIP BYOC)' },
  { id: 'plivo_in', label: 'Plivo India' },
  { id: 'airtel_sip', label: 'Airtel Business SIP Trunk' },
  { id: 'jio_sip', label: 'Jio IMS / Enterprise SIP' },
];

export const ComplianceAndSip: React.FC = () => {
  const [form, setForm] = useState<ComplianceSettings>({
    id: 'default',
    tenantId: 'default',
    dltEntityId: '',
    dltHeader: 'DIALIN',
    dltTemplateId: '',
    enforceTraiHours: true,
    dndScrubEnabled: true,
    byocCarrier: 'telnyx',
    byocSipUri: '',
    updatedAt: '',
  });
  const [status, setStatus] = useState<string | null>(null);

  const [dndList, setDndList] = useState<Array<{ id: string; phone: string; reason: string; source: string }>>([]);
  const [dndPhone, setDndPhone] = useState('');
  const [dndReason, setDndReason] = useState('Customer requested opt-out');
  const [dndMsg, setDndMsg] = useState<string | null>(null);

  const [dpdpPhone, setDpdpPhone] = useState('');
  const [retentionDays, setRetentionDays] = useState(180);
  const [dpdpMsg, setDpdpMsg] = useState<string | null>(null);

  const loadDnd = async () => {
    const res = await dial247Api.listDnd();
    if (res.ok && Array.isArray(res.data?.optOuts)) setDndList(res.data.optOuts);
  };

  useEffect(() => {
    dial247Api.getCompliance().then((res) => {
      if (res.ok && res.data?.compliance) setForm(res.data.compliance);
    });
    void loadDnd();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus('Saving...');
    const res = await dial247Api.saveCompliance(form);
    setStatus(res.ok ? 'Saved TRAI/DLT & BYOC SIP settings.' : 'Failed to save (check session).');
  };

  const handleAddDnd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dndPhone.trim()) return;
    const res = await dial247Api.addDnd(dndPhone.trim(), dndReason);
    if (res.ok) {
      setDndPhone('');
      setDndMsg('Added number to DND suppression list.');
      void loadDnd();
    } else {
      setDndMsg(res.data?.message || 'Could not add number.');
    }
  };

  const handleRemoveDnd = async (phone: string) => {
    await dial247Api.removeDnd(phone);
    void loadDnd();
  };

  const handleDpdpExport = async () => {
    if (!dpdpPhone.trim()) return;
    const res = await dial247Api.dpdpExport(dpdpPhone.trim());
    if (res.ok && res.data?.data) {
      const blob = new Blob([JSON.stringify(res.data.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dpdp_export_${dpdpPhone.replace(/\D/g, '')}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setDpdpMsg(`Exported ${res.data.data.callCount} call record(s).`);
    } else {
      setDpdpMsg(res.data?.message || 'Export failed.');
    }
  };

  const handleDpdpErase = async () => {
    if (!dpdpPhone.trim()) return;
    const res = await dial247Api.dpdpErase(dpdpPhone.trim());
    setDpdpMsg(
      res.ok && res.data?.result
        ? `Erased ${res.data.result.deletedCalls} call(s) and added number to DND.`
        : res.data?.message || 'Erase failed.'
    );
    void loadDnd();
  };

  const handlePurge = async () => {
    const res = await dial247Api.dpdpPurge(retentionDays);
    setDpdpMsg(
      res.ok && res.data?.result
        ? `Purged ${res.data.result.purgedCalls} expired record(s) older than ${retentionDays} days.`
        : 'Purge failed.'
    );
  };

  return (
    <div className="space-y-6">
      <form onSubmit={handleSave} className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <PhoneForwarded className="h-4 w-4 text-indigo-400" />
            <h2 className="text-base font-semibold text-white">BYOC Indian SIP Trunk</h2>
          </div>
          <p className="text-xs text-slate-400">
            Connect your own Indian telecom carrier (Exotel, Ozonetel, Airtel, Jio) to avoid 12-month Telnyx DID lock-in.
          </p>
          <div>
            <label className="mb-1 block text-xs text-slate-400">Carrier / SIP Preset</label>
            <select
              value={form.byocCarrier}
              onChange={(e) => setForm({ ...form, byocCarrier: e.target.value })}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              {CARRIERS.map((c) => (
                <option key={c.id} value={c.id}>{c.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-400">BYOC SIP URI / SBC Host</label>
            <input
              value={form.byocSipUri}
              onChange={(e) => setForm({ ...form, byocSipUri: e.target.value })}
              placeholder="sip:tenant@pstn.in2.exotel.com:5060"
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
            />
          </div>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            <h2 className="text-base font-semibold text-white">TRAI & DLT Compliance (India)</h2>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">DLT Entity ID</label>
              <input
                value={form.dltEntityId}
                onChange={(e) => setForm({ ...form, dltEntityId: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">DLT Header</label>
              <input
                value={form.dltHeader}
                onChange={(e) => setForm({ ...form, dltHeader: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">DLT Template ID</label>
              <input
                value={form.dltTemplateId}
                onChange={(e) => setForm({ ...form, dltTemplateId: e.target.value })}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={form.enforceTraiHours}
              onChange={(e) => setForm({ ...form, enforceTraiHours: e.target.checked })}
            />
            Enforce TRAI promotional calling window (09:00–21:00 IST)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={form.dndScrubEnabled}
              onChange={(e) => setForm({ ...form, dndScrubEnabled: e.target.checked })}
            />
            Block outbound promotional dials to DND / NCPR suppressed numbers
          </label>
          <button
            type="submit"
            className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Save className="h-3.5 w-3.5" /> Save Compliance Settings
          </button>
          {status && <p className="text-xs text-emerald-300">{status}</p>}
        </div>
      </form>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* DND / NCPR Suppression List */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Ban className="h-4 w-4 text-rose-400" />
            <h3 className="text-sm font-semibold text-white">DND / Opt-Out Suppression List ({dndList.length})</h3>
          </div>
          <form onSubmit={handleAddDnd} className="flex flex-wrap gap-2">
            <input
              value={dndPhone}
              onChange={(e) => setDndPhone(e.target.value)}
              placeholder="+91 98765 43210"
              className="flex-1 min-w-[140px] rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
            />
            <input
              value={dndReason}
              onChange={(e) => setDndReason(e.target.value)}
              placeholder="Reason"
              className="flex-1 min-w-[140px] rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <button type="submit" className="rounded-xl bg-rose-600 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-500">
              Block
            </button>
          </form>
          {dndMsg && <p className="text-xs text-emerald-300">{dndMsg}</p>}
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {dndList.map((r) => (
              <div key={r.id} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
                <div>
                  <span className="font-mono text-white">{r.phone}</span>
                  <span className="ml-2 text-slate-400">{r.reason}</span>
                </div>
                <button type="button" onClick={() => handleRemoveDnd(r.phone)} className="text-slate-500 hover:text-rose-300">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* DPDP Act 2023 Data Rights */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-white">DPDP Act 2023 — Access, Erasure & Retention</h3>
          </div>
          <div className="flex flex-wrap gap-2">
            <input
              value={dpdpPhone}
              onChange={(e) => setDpdpPhone(e.target.value)}
              placeholder="Caller phone (+91...)"
              className="flex-1 min-w-[160px] rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
            />
            <button
              type="button"
              onClick={handleDpdpExport}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200 hover:border-indigo-500"
            >
              <Download className="h-3.5 w-3.5" /> Export JSON
            </button>
            <button
              type="button"
              onClick={handleDpdpErase}
              className="inline-flex items-center gap-1 rounded-xl bg-rose-600 px-3 py-2 text-xs font-medium text-white hover:bg-rose-500"
            >
              <Trash2 className="h-3.5 w-3.5" /> Erase Data
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
            <span className="text-xs text-slate-400">Retention purge older than</span>
            <input
              type="number"
              min={1}
              value={retentionDays}
              onChange={(e) => setRetentionDays(Number(e.target.value) || 180)}
              className="w-20 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-white"
            />
            <span className="text-xs text-slate-400">days</span>
            <button
              type="button"
              onClick={handlePurge}
              className="ml-auto rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs text-amber-300 hover:bg-amber-500/20"
            >
              Run Purge
            </button>
          </div>
          {dpdpMsg && <p className="text-xs text-emerald-300">{dpdpMsg}</p>}
        </div>
      </div>
    </div>
  );
};
