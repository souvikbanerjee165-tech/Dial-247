import React, { useEffect, useState } from 'react';
import { BarChart3, MessageCircle, PhoneCall, Users } from 'lucide-react';
import { dial247Api } from '../services/api';
import type { CrmLeadRecord, CtiCallLog } from '../types/dial247';

interface LeadsAnalyticsProps {
  onCallLead: (phone: string, name: string) => void;
}

export const LeadsAnalytics: React.FC<LeadsAnalyticsProps> = ({ onCallLead }) => {
  const [logs, setLogs] = useState<CtiCallLog[]>([]);
  const [leads, setLeads] = useState<CrmLeadRecord[]>([]);
  const [serverMetrics, setServerMetrics] = useState<{
    totalCalls: number;
    aiCalls: number;
    avgDurationSec: number;
    whatsappSent: number;
    crmSyncSuccessRatePct: number;
    dndSuppressedCount: number;
    activeCampaigns: number;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    dial247Api.getOperationalMetrics().then((res) => {
      if (res.ok && res.data?.metrics) setServerMetrics(res.data.metrics);
    });
    dial247Api.listCallLogs().then((res) => {
      if (res.ok && Array.isArray(res.data?.logs)) setLogs(res.data.logs);
    });
    dial247Api.listLeads().then((res) => {
      if (res.ok && Array.isArray(res.data?.leads)) setLeads(res.data.leads);
    });
  }, []);

  const totalCalls = serverMetrics?.totalCalls ?? logs.length;
  const aiCalls = serverMetrics?.aiCalls ?? logs.filter((l) => l.agentMode === 'ai').length;
  const waSent = serverMetrics?.whatsappSent ?? logs.filter((l) => l.whatsappSent).length;
  const crmRate =
    serverMetrics?.crmSyncSuccessRatePct ??
    (() => {
      const synced = logs.filter((l) => (l.crmSyncResults || []).some((r) => r.success)).length;
      return logs.length ? Math.round((synced / logs.length) * 100) : 100;
    })();
  const avgSec =
    serverMetrics?.avgDurationSec ??
    (logs.length ? Math.round(logs.reduce((acc, l) => acc + (l.durationSec || 0), 0) / logs.length) : 0);

  const handleQuickWhatsApp = async (lead: CrmLeadRecord) => {
    const res = await dial247Api.sendWhatsAppFollowup({
      phone: lead.phone,
      contactName: lead.name,
      summary: lead.conversationSummary,
    });
    setToast(res.data?.sent ? `WhatsApp sent to ${lead.name}` : res.data?.error || 'WhatsApp queued in sandbox.');
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
        {[
          { label: 'Total Calls', value: String(totalCalls) },
          { label: 'AI Handled', value: totalCalls ? `${Math.round((aiCalls / totalCalls) * 100)}%` : '0%' },
          { label: 'Avg Duration', value: `${avgSec}s` },
          { label: 'WhatsApp Sent', value: String(waSent) },
          { label: 'CRM Sync Rate', value: `${crmRate}%` },
          { label: 'DND Blocked / Camp.', value: `${serverMetrics?.dndSuppressedCount ?? 0} / ${serverMetrics?.activeCampaigns ?? 0}` },
        ].map((kpi) => (
          <div key={kpi.label} className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
            <div className="text-[11px] text-slate-400">{kpi.label}</div>
            <div className="mt-1 text-lg font-bold text-white">{kpi.value}</div>
          </div>
        ))}
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-indigo-400" />
            <h2 className="text-base font-semibold text-white">Captured Leads & Pipeline</h2>
          </div>
          <span className="inline-flex items-center gap-1 text-xs text-slate-400">
            <BarChart3 className="h-3.5 w-3.5" /> {leads.length} leads
          </span>
        </div>

        {toast && <p className="mb-3 text-xs text-emerald-300">{toast}</p>}

        {leads.length === 0 ? (
          <p className="text-xs text-slate-400">
            No CRM leads returned yet. Complete an AI call to auto-capture qualified leads.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-4">Lead</th>
                  <th className="py-2 pr-4">Phone</th>
                  <th className="py-2 pr-4">Score</th>
                  <th className="py-2 pr-4">Summary</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {leads.map((lead) => (
                  <tr key={lead.id}>
                    <td className="py-3 pr-4 font-medium text-white">{lead.name}</td>
                    <td className="py-3 pr-4 font-mono text-slate-300">{lead.phone}</td>
                    <td className="py-3 pr-4">
                      <span className="rounded bg-indigo-500/15 px-2 py-0.5 text-indigo-300">
                        {lead.leadScore}/100
                      </span>
                    </td>
                    <td className="py-3 pr-4 text-slate-400 max-w-md truncate">{lead.conversationSummary}</td>
                    <td className="py-3 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => onCallLead(lead.phone, lead.name)}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
                      >
                        <PhoneCall className="h-3 w-3" /> Call
                      </button>
                      <button
                        type="button"
                        onClick={() => handleQuickWhatsApp(lead)}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300"
                      >
                        <MessageCircle className="h-3 w-3" /> WhatsApp
                      </button>
                    </td>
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
