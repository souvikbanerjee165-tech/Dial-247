import React, { useEffect, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  FileText,
  MessageCircle,
  Phone,
  PhoneCall,
  PhoneForwarded,
  PhoneIncoming,
  PhoneOff,
  Radio,
  Sparkles,
  UserCheck,
} from 'lucide-react';
import { dial247Api } from '../services/api';
import type { ActiveVoiceLine, AgentMode, AgentPlaybook, CtiCallLog } from '../types/dial247';
import { MultiLineCallSwitchboard } from './MultiLineCallSwitchboard';
import { WebRtcSoftphone } from './WebRtcSoftphone';

interface DialerConsoleProps {
  playbooks: AgentPlaybook[];
  prefillPhone?: string;
  prefillName?: string;
  traiWindowOpen: boolean;
  onRefreshLogs?: () => void;
}

const VOICE_WS_URL =
  ((import.meta as any).env?.VITE_VOICE_WS_URL as string) || 'ws://127.0.0.1:8000/ws/cti';

export const DialerConsole: React.FC<DialerConsoleProps> = ({
  playbooks,
  prefillPhone,
  prefillName,
  traiWindowOpen,
  onRefreshLogs,
}) => {
  const [phoneInput, setPhoneInput] = useState(prefillPhone || '+91 ');
  const [contactName, setContactName] = useState(prefillName || '');
  const [agentMode, setAgentMode] = useState<AgentMode>('ai');
  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string>('');
  const [objective, setObjective] = useState('');
  const [isTransactional, setIsTransactional] = useState(false);
  const [dialing, setDialing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [activeLines, setActiveLines] = useState<ActiveVoiceLine[]>([]);
  const [logs, setLogs] = useState<CtiCallLog[]>([
    {
      id: 'demo_in_01',
      tenantId: 'default',
      direction: 'inbound',
      fromNumber: '+919820112233',
      toNumber: '+918045678900',
      contactName: 'Ananya Verma',
      agentMode: 'ai',
      status: 'completed',
      durationSec: 142,
      summary:
        'Caller inquired about enterprise pricing in INR. AI agent qualified budget (₹35,000/mo) and scheduled callback for 4:00 PM IST.',
      sentiment: 'Positive',
      whatsappSent: true,
      crmSyncResults: [],
      createdAt: new Date().toISOString(),
    },
  ]);

  useEffect(() => {
    if (prefillPhone) setPhoneInput(prefillPhone);
    if (prefillName) setContactName(prefillName);
  }, [prefillPhone, prefillName]);

  useEffect(() => {
    if (playbooks.length > 0 && !selectedPlaybookId) {
      const def = playbooks.find((p) => p.isDefault) || playbooks[0];
      setSelectedPlaybookId(def.id);
      setObjective(def.systemPrompt);
    }
  }, [playbooks, selectedPlaybookId]);

  const loadLogs = async () => {
    const res = await dial247Api.listCallLogs();
    if (res.ok && Array.isArray(res.data?.logs) && res.data.logs.length > 0) {
      setLogs(res.data.logs);
    }
  };

  useEffect(() => {
    void loadLogs();
  }, []);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let cancelled = false;

    const connectWs = async () => {
      let targetUrl = VOICE_WS_URL;
      const ticketRes = await dial247Api.getWsTicket();
      if (cancelled) return;
      if (ticketRes.ok && ticketRes.data?.wsUrl) {
        targetUrl = ticketRes.data.wsUrl;
      }

      try {
        ws = new WebSocket(targetUrl);
        ws.onopen = () => setWsConnected(true);
        ws.onclose = () => setWsConnected(false);
        ws.onerror = () => setWsConnected(false);
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'cti.connected' && Array.isArray(msg.active_lines)) {
              setActiveLines(msg.active_lines);
            } else if (msg.type === 'call.started' || msg.type === 'call.inbound_screen_pop' || msg.type === 'call.transferred') {
              if (msg.data) {
                setActiveLines((prev) => [msg.data, ...prev.filter((l) => l.call_id !== msg.data.call_id)]);
              }
            } else if (msg.type === 'call.ended' && msg.data) {
              setActiveLines((prev) => prev.filter((l) => l.call_id !== msg.data.call_id));
              void loadLogs();
              onRefreshLogs?.();
            }
          } catch {
            // ignore malformed event
          }
        };
      } catch {
        setWsConnected(false);
      }
    };

    void connectWs();
    return () => {
      cancelled = true;
      ws?.close();
    };
  }, []);

  const handlePlaybookChange = (id: string) => {
    setSelectedPlaybookId(id);
    const pb = playbooks.find((p) => p.id === id);
    if (pb) setObjective(pb.systemPrompt);
  };

  const handleDial = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!phoneInput.trim()) return;
    setDialing(true);
    setStatusMessage(null);

    const res = await dial247Api.placeCall({
      toNumber: phoneInput,
      contactName: contactName || 'Customer',
      mode: agentMode,
      playbookId: selectedPlaybookId || undefined,
      systemPrompt: objective || undefined,
      isTransactional,
    });

    if (res.ok && res.data?.call) {
      setLogs((prev) => [res.data.call!, ...prev]);
      setStatusMessage(`Call initiated to ${res.data.call.toNumber} (${res.data.call.status})`);
      onRefreshLogs?.();
    } else {
      setStatusMessage(res.data?.message || `Dial returned HTTP ${res.status}. Enter Staff API Key in header if auth is enabled.`);
    }
    setDialing(false);
  };

  const handleHangup = async (callId: string) => {
    const res = await dial247Api.hangupCall(callId);
    setActiveLines((prev) => prev.filter((l) => l.call_id !== callId));
    setStatusMessage(res.ok ? `Ended call ${callId}` : res.data?.message || 'Hangup completed locally.');
    await loadLogs();
    onRefreshLogs?.();
  };

  const handleWarmTransfer = async (callId: string) => {
    const pb = playbooks.find((p) => p.id === selectedPlaybookId);
    const target = pb?.transferNumber || '+918000000001';
    const res = await dial247Api.transferCall(callId, target);
    setStatusMessage(res.ok ? `Warm transfer initiated to ${target}` : res.data?.message || 'Transfer failed.');
  };

  const handleSendWhatsApp = async (log: CtiCallLog) => {
    const phone = log.direction === 'inbound' ? log.fromNumber : log.toNumber;
    const res = await dial247Api.sendWhatsAppFollowup({
      phone,
      contactName: log.contactName,
      summary: log.summary,
      callId: log.id,
    });
    if (res.ok && res.data?.sent) {
      setLogs((prev) => prev.map((l) => (l.id === log.id ? { ...l, whatsappSent: true } : l)));
      setStatusMessage(`WhatsApp follow-up delivered to ${phone}`);
    } else {
      setStatusMessage(res.data?.error || 'WhatsApp sandbox queued (configure WHATSAPP_API_TOKEN for live delivery).');
    }
  };

  return (
    <div className="space-y-6">
      <MultiLineCallSwitchboard
        lines={activeLines}
        wsConnected={wsConnected}
        onTransfer={handleWarmTransfer}
        onHangup={handleHangup}
      />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left: Dialer Form */}
      <section className="space-y-5 lg:col-span-5">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-base font-semibold text-white">India CTI & AI Dialer</h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                wsConnected ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-400'
              }`}
            >
              <Radio className="h-3 w-3" />
              {wsConnected ? 'Switchboard Live' : 'WS Standby'}
            </span>
          </div>

          <form onSubmit={handleDial} className="space-y-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">
                Playbook Template
              </label>
              <select
                value={selectedPlaybookId}
                onChange={(e) => handlePlaybookChange(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {playbooks.map((pb) => (
                  <option key={pb.id} value={pb.id}>
                    {pb.name} ({pb.language})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">
                Phone Number (+91 or 10-digit Indian mobile)
              </label>
              <input
                type="tel"
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                placeholder="+91 98765 43210"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 font-mono text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Contact / Lead Name</label>
              <input
                type="text"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
                placeholder="e.g. Rohan Sharma"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Call Mode</label>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: 'ai', label: 'AI Agent', icon: Bot },
                  { id: 'human', label: 'Human CTI', icon: UserCheck },
                  { id: 'hybrid', label: 'Hybrid Barge', icon: Sparkles },
                ].map((m) => {
                  const Icon = m.icon;
                  const active = agentMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setAgentMode(m.id as AgentMode)}
                      className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                        active
                          ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                          : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Agent Prompt / Objective</label>
              <textarea
                rows={3}
                value={objective}
                onChange={(e) => setObjective(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={isTransactional}
                onChange={(e) => setIsTransactional(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950 text-indigo-600"
              />
              Transactional / Service Callback (exempt from TRAI 9 PM–9 AM promo block)
            </label>

            {!traiWindowOpen && !isTransactional && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                Outside TRAI 9 AM–9 PM IST promotional window. Enable transactional flag or adjust Compliance settings.
              </div>
            )}

            <button
              type="submit"
              disabled={dialing}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-indigo-600/25 transition hover:bg-indigo-500 disabled:opacity-50"
            >
              <Phone className="h-4 w-4" />
              {dialing ? 'Connecting...' : 'Place Call via Dial247'}
            </button>
          </form>

          {statusMessage && (
            <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950 px-3.5 py-2.5 text-xs text-slate-300">
              {statusMessage}
            </div>
          )}
        </div>
        <WebRtcSoftphone activeCallId={activeLines[0]?.call_id} />
      </section>

      {/* Right: Active Lines & Persistent CRM Call Log */}
      <section className="space-y-5 lg:col-span-7">
        {activeLines.length > 0 && (
          <div className="rounded-2xl border border-indigo-500/40 bg-indigo-950/30 p-5">
            <h3 className="mb-3 text-sm font-semibold text-indigo-200">
              Active Switchboard Lines ({activeLines.length})
            </h3>
            <div className="space-y-2.5">
              {activeLines.map((line) => (
                <div
                  key={line.call_id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-500/30 bg-slate-950/90 p-3.5"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                      <span className="font-mono text-sm font-semibold text-white">
                        {line.direction === 'inbound' ? line.from_number : line.to_number}
                      </span>
                      <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[11px] text-indigo-200">
                        {line.status}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-400">
                      {line.contact_name || 'Caller'} • {line.mode.toUpperCase()}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleWarmTransfer(line.call_id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:border-indigo-500"
                    >
                      <PhoneForwarded className="h-3.5 w-3.5" /> Transfer
                    </button>
                    <button
                      type="button"
                      onClick={() => handleHangup(line.call_id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                    >
                      <PhoneOff className="h-3.5 w-3.5" /> End
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-white">Call Switchboard & CRM Auto-Log</h2>
              <p className="text-xs text-slate-400">
                Calls trigger instant WhatsApp follow-up and sync to Zoho, LeadSquared, Google Sheets & Webhooks.
              </p>
            </div>
            <span className="rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
              {logs.length} Calls
            </span>
          </div>

          <div className="space-y-3">
            {logs.map((log) => (
              <div
                key={log.id}
                className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 transition hover:border-slate-700"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    {log.direction === 'inbound' ? (
                      <PhoneIncoming className="h-4 w-4 text-emerald-400" />
                    ) : (
                      <PhoneCall className="h-4 w-4 text-indigo-400" />
                    )}
                    <span className="font-mono text-sm font-semibold text-white">
                      {log.direction === 'inbound' ? log.fromNumber : log.toNumber}
                    </span>
                    {log.contactName && <span className="text-xs text-slate-300">({log.contactName})</span>}
                    <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] uppercase text-slate-300">
                      {log.direction} • {log.agentMode}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    {log.whatsappSent && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-emerald-300">
                        <MessageCircle className="h-3 w-3" /> WhatsApp Sent
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <CheckCircle2 className="h-3.5 w-3.5 text-indigo-400" />
                      {log.status}
                    </span>
                  </div>
                </div>

                {log.summary && (
                  <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-slate-900/90 p-2.5 text-xs text-slate-300">
                    <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-400" />
                    <p>{log.summary}</p>
                  </div>
                )}

                {(log.intent || log.budgetInr || log.callbackTimeIst || log.nextAction) && (
                  <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                    {log.intent && (
                      <span className="rounded bg-indigo-500/15 px-2 py-0.5 text-indigo-200">{log.intent}</span>
                    )}
                    {log.budgetInr && (
                      <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-200">Budget: {log.budgetInr}</span>
                    )}
                    {log.callbackTimeIst && (
                      <span className="rounded bg-amber-500/15 px-2 py-0.5 text-amber-200">Callback: {log.callbackTimeIst}</span>
                    )}
                    {log.nextAction && (
                      <span className="rounded bg-slate-800 px-2 py-0.5 text-slate-300">Next: {log.nextAction}</span>
                    )}
                  </div>
                )}

                {log.recordingUrl && (
                  <div className="mt-2.5">
                    <audio controls preload="none" src={log.recordingUrl} className="h-8 w-full" />
                  </div>
                )}

                {log.transcript && (
                  <details className="mt-2 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-[11px] text-slate-400">
                    <summary className="cursor-pointer font-medium text-slate-300">View Call Transcript</summary>
                    <pre className="mt-1.5 whitespace-pre-wrap font-sans leading-relaxed text-slate-400">
                      {log.transcript}
                    </pre>
                  </details>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>Duration: {log.durationSec}s</span>
                    {log.crmSyncResults?.map((sync) => (
                      <span
                        key={sync.provider}
                        className={`rounded px-2 py-0.5 ${
                          sync.success
                            ? 'bg-emerald-500/10 text-emerald-300'
                            : 'bg-rose-500/10 text-rose-300'
                        }`}
                      >
                        {sync.provider}: {sync.success ? 'Synced' : 'Err'}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleSendWhatsApp(log)}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20"
                  >
                    <MessageCircle className="h-3 w-3" /> Send WhatsApp
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
      </div>
    </div>
  );
};
