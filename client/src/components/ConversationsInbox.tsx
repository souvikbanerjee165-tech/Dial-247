import React, { useEffect, useMemo, useState } from 'react';
import { MessageCircle, PhoneCall, PhoneIncoming, Send } from 'lucide-react';
import { dial247Api } from '../services/api';
import type { CtiCallLog } from '../types/dial247';

interface ConversationsInboxProps {
  onCallContact: (phone: string, name: string) => void;
}

export const ConversationsInbox: React.FC<ConversationsInboxProps> = ({ onCallContact }) => {
  const [logs, setLogs] = useState<CtiCallLog[]>([]);
  const [selectedPhone, setSelectedPhone] = useState<string>('');
  const [replyText, setReplyText] = useState('');
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    dial247Api.listCallLogs().then((res) => {
      if (res.ok && Array.isArray(res.data?.logs)) {
        setLogs(res.data.logs);
      }
    });
  }, []);

  const threads = useMemo(() => {
    const map = new Map<string, { phone: string; name: string; items: CtiCallLog[] }>();
    for (const log of logs) {
      const phone = (log.direction === 'inbound' ? log.fromNumber : log.toNumber) || 'Unknown';
      const entry = map.get(phone) || { phone, name: log.contactName || phone, items: [] };
      if (!entry.name || entry.name === phone) {
        entry.name = log.contactName || phone;
      }
      entry.items.push(log);
      map.set(phone, entry);
    }
    return Array.from(map.values()).map((t) => ({
      ...t,
      items: t.items.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    }));
  }, [logs]);

  const activeThread = threads.find((t) => t.phone === selectedPhone) || threads[0] || null;

  const handleSendWhatsApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeThread || !replyText.trim()) return;
    setToast('Sending WhatsApp...');
    const res = await dial247Api.sendWhatsAppFollowup({
      phone: activeThread.phone,
      contactName: activeThread.name,
      message: replyText.trim(),
    });
    if (res.ok && res.data?.sent) {
      setToast(`Delivered WhatsApp to ${activeThread.phone}`);
      setReplyText('');
    } else {
      setToast(res.data?.error || 'Queued in sandbox (configure WHATSAPP_API_TOKEN for live delivery).');
    }
  };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* Left: Contact Thread List */}
      <aside className="rounded-2xl border border-slate-800 bg-slate-900 p-4 lg:col-span-4">
        <h2 className="mb-3 text-sm font-semibold text-white">Unified Conversations ({threads.length})</h2>
        {threads.length === 0 ? (
          <p className="text-xs text-slate-400">No calls or messages yet. Place a call to start a thread.</p>
        ) : (
          <div className="space-y-1.5 max-h-[540px] overflow-y-auto">
            {threads.map((t) => {
              const last = t.items[t.items.length - 1];
              const active = activeThread?.phone === t.phone;
              return (
                <button
                  key={t.phone}
                  type="button"
                  onClick={() => setSelectedPhone(t.phone)}
                  className={`w-full rounded-xl border p-3 text-left transition ${
                    active ? 'border-indigo-500 bg-indigo-600/15' : 'border-slate-800 bg-slate-950 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">{t.name}</span>
                    <span className="text-[10px] text-slate-500">{t.items.length} event(s)</span>
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-400">{t.phone}</div>
                  {last?.summary && (
                    <div className="mt-1 truncate text-[11px] text-slate-500">{last.summary}</div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </aside>

      {/* Right: Unified Thread View */}
      <section className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900 p-5 lg:col-span-8">
        {!activeThread ? (
          <div className="flex flex-1 items-center justify-center py-20 text-xs text-slate-500">
            Select a contact thread to view call transcripts, AI summaries, and WhatsApp follow-ups.
          </div>
        ) : (
          <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white">{activeThread.name}</h3>
                <p className="font-mono text-xs text-slate-400">{activeThread.phone}</p>
              </div>
              <button
                type="button"
                onClick={() => onCallContact(activeThread.phone, activeThread.name)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                <PhoneCall className="h-3.5 w-3.5" /> Call Back
              </button>
            </div>

            <div className="flex-1 space-y-3 max-h-[420px] overflow-y-auto pr-1">
              {activeThread.items.map((item) => (
                <div key={item.id} className="rounded-xl border border-slate-800 bg-slate-950 p-3.5 text-xs">
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                      {item.direction === 'inbound' ? (
                        <PhoneIncoming className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <PhoneCall className="h-3.5 w-3.5 text-indigo-400" />
                      )}
                      {item.direction.toUpperCase()} • {item.agentMode.toUpperCase()} ({item.durationSec}s)
                    </span>
                    <span className="text-[11px]">
                      {new Date(item.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
                    </span>
                  </div>
                  {item.summary && <p className="mt-2 text-slate-300">{item.summary}</p>}
                  {item.transcript && (
                    <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-slate-900 p-2 font-sans text-[11px] text-slate-400">
                      {item.transcript}
                    </pre>
                  )}
                  {item.whatsappSent && (
                    <div className="mt-2 inline-flex items-center gap-1 text-[11px] text-emerald-300">
                      <MessageCircle className="h-3 w-3" /> WhatsApp follow-up dispatched
                    </div>
                  )}
                </div>
              ))}
            </div>

            <form onSubmit={handleSendWhatsApp} className="mt-4 flex gap-2 border-t border-slate-800 pt-3">
              <input
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder="Send WhatsApp follow-up message..."
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs text-white"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Send className="h-3.5 w-3.5" /> Send
              </button>
            </form>
            {toast && <p className="mt-2 text-[11px] text-emerald-300">{toast}</p>}
          </>
        )}
      </section>
    </div>
  );
};
