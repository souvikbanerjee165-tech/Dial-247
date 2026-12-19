import React, { useEffect, useState } from 'react';
import { CheckCircle2, Download, ShieldAlert, ShieldCheck } from 'lucide-react';
import { dial247Api, getStaffApiKey, getTenantId, type AuditEvent } from '../services/api';

export const SecurityCenter: React.FC = () => {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [chainStatus, setChainStatus] = useState<{ valid: boolean; totalEvents?: number; message?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    const [evRes, chRes] = await Promise.all([dial247Api.getAuditEvents(50), dial247Api.verifyAuditChain()]);
    if (evRes.ok && Array.isArray(evRes.data?.events)) {
      setEvents(evRes.data.events);
    } else {
      setNotice(evRes.data?.message || 'Sign in with a valid tenant session or Admin API key to inspect audit logs.');
    }
    if (chRes.ok && chRes.data?.integrity) {
      setChainStatus(chRes.data.integrity);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleExportCsv = async () => {
    const resp = await fetch(dial247Api.getAuditExportUrl(), {
      headers: {
        'X-Staff-Key': getStaffApiKey(),
        'X-Clinic-Id': getTenantId(),
      },
    });
    if (!resp.ok) {
      setNotice('Unable to export CSV (check permissions).');
      return;
    }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dial247_audit_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900 p-5">
        <div className="flex items-center gap-3">
          {chainStatus?.valid === false ? (
            <ShieldAlert className="h-6 w-6 text-rose-400" />
          ) : (
            <ShieldCheck className="h-6 w-6 text-emerald-400" />
          )}
          <div>
            <h2 className="text-base font-semibold text-white">Security & Audit Center</h2>
            <p className="text-xs text-slate-400">
              AES-256-GCM encrypted secrets • Ed25519 Telnyx webhook verification • SHA-256 tamper-evident audit chain
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {chainStatus && (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
                chainStatus.valid
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-rose-500/15 text-rose-300'
              }`}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {chainStatus.valid ? 'Audit Chain Valid' : 'Integrity Warning'}
            </span>
          )}
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:border-indigo-500"
          >
            <Download className="h-3.5 w-3.5" /> Export CSV
          </button>
        </div>
      </div>

      {notice && <p className="text-xs text-amber-300">{notice}</p>}

      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
        <h3 className="mb-3 text-sm font-semibold text-white">Recent Audit Events ({events.length})</h3>
        {events.length === 0 ? (
          <p className="text-xs text-slate-400">No audit events recorded for this tenant yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-4">Timestamp (IST)</th>
                  <th className="py-2 pr-4">Action</th>
                  <th className="py-2 pr-4">Actor</th>
                  <th className="py-2">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {events.map((ev) => (
                  <tr key={ev.id}>
                    <td className="py-2.5 pr-4 whitespace-nowrap text-slate-400">
                      {new Date(ev.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-indigo-300">{ev.action}</td>
                    <td className="py-2.5 pr-4 text-slate-300">{ev.actorId}</td>
                    <td className="py-2.5 text-slate-400">{ev.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
