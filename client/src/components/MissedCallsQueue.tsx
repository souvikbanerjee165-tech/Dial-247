import React, { useEffect, useState } from 'react';
import { MessageCircle, PhoneCall, PhoneMissed, RefreshCw } from 'lucide-react';
import { dial247Api } from '../services/api';
import type { CtiCallLog } from '../types/dial247';

interface MissedCallsQueueProps {
  onCallBack: (phone: string, name: string) => void;
}

const MISSED_STATUSES = new Set([
  'missed',
  'no-answer',
  'no_answer',
  'busy',
  'failed',
  'queued_offline_engine',
  'telnyx_error_sandbox',
]);

export const MissedCallsQueue: React.FC<MissedCallsQueueProps> = ({ onCallBack }) => {
  const [logs, setLogs] = useState<CtiCallLog[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  const load = async () => {
    const res = await dial247Api.listCallLogs();
    if (res.ok && Array.isArray(res.data?.logs)) {
      setLogs(res.data.logs);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const missed = logs.filter((l) => MISSED_STATUSES.has(l.status.toLowerCase()) || (l.durationSec === 0 && l.status !== 'ringing'));

  const handleRecoverWhatsApp = async (log: CtiCallLog) => {
    const phone = log.direction === 'inbound' ? log.fromNumber : log.toNumber;
    const res = await dial247Api.sendWhatsAppFollowup({
      phone,
      contactName: log.contactName,
      message: `Namaste ${log.contactName || 'there'}, sorry we missed your call! Reply here or let us know a good IST time for a quick callback.`,
      callId: log.id,
    });
    setToast(res.data?.sent ? `Recovery WhatsApp sent to ${phone}` : res.data?.error || `Queued recovery WhatsApp for ${phone}`);
  };

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <PhoneMissed className="h-5 w-5 text-amber-400" />
          <div>
            <h2 className="text-base font-semibold text-white">Missed Call Recovery Queue ({missed.length})</h2>
            <p className="text-xs text-slate-400">
              Automatically capture missed, busy, no-answer, and offline calls for 1-click AI callback or WhatsApp recovery.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:border-indigo-500"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </button>
      </div>

      {toast && <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">{toast}</div>}

      {missed.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-950 p-8 text-center text-xs text-slate-400">
          Zero missed calls awaiting recovery. Every caller has been handled!
        </div>
      ) : (
        <div className="space-y-2.5">
          {missed.map((log) => {
            const phone = log.direction === 'inbound' ? log.fromNumber : log.toNumber;
            return (
              <div
                key={log.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/20 bg-slate-950 p-4"
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-white">{phone}</span>
                    {log.contactName && <span className="text-xs text-slate-300">({log.contactName})</span>}
                    <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">{log.status}</span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">
                    {log.direction.toUpperCase()} • {new Date(log.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onCallBack(phone, log.contactName || 'Caller')}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                  >
                    <PhoneCall className="h-3.5 w-3.5" /> AI Callback
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRecoverWhatsApp(log)}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
                  >
                    <MessageCircle className="h-3.5 w-3.5" /> WhatsApp Recovery
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
