import React, { useEffect, useState } from 'react';
import { GitBranch, Pause, Play, Plus, Save, SkipForward, Users } from 'lucide-react';
import { dial247Api } from '../services/api';

export const CampaignsAndIvrPage: React.FC = () => {
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [name, setName] = useState('');
  const [csvText, setCsvText] = useState('Rohan Sharma,9876543210\nPriya Nair,9123456789');
  const [concurrency, setConcurrency] = useState(2);
  const [maxRetries, setMaxRetries] = useState(2);
  const [msg, setMsg] = useState<string | null>(null);

  const [ivr, setIvr] = useState<any>(null);
  const [ivrMsg, setIvrMsg] = useState<string | null>(null);

  const loadAll = async () => {
    const [cRes, iRes] = await Promise.all([dial247Api.listCampaigns(), dial247Api.getIvrConfig()]);
    if (cRes.ok && Array.isArray(cRes.data?.campaigns)) setCampaigns(cRes.data.campaigns);
    if (iRes.ok && iRes.data?.ivr) setIvr(iRes.data.ivr);
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    const leads = csvText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(',').map((p) => p.trim());
        return parts.length >= 2 ? { name: parts[0], phone: parts[1] } : { phone: parts[0] };
      });
    const res = await dial247Api.createCampaign({ name: name.trim(), leads, concurrency, maxRetries });
    if (res.ok) {
      setName('');
      setMsg(`Created campaign (DND skipped: ${res.data.dndSkipped}, duplicates removed: ${res.data.duplicatesRemoved}).`);
      void loadAll();
    } else {
      setMsg('Failed to create campaign.');
    }
  };

  const handleAction = async (id: string, action: 'start' | 'pause' | 'tick') => {
    if (action === 'start') await dial247Api.startCampaign(id);
    if (action === 'pause') await dial247Api.pauseCampaign(id);
    if (action === 'tick') {
      const res = await dial247Api.tickCampaign(id, true);
      setMsg(res.ok ? `Dispatched ${res.data.dispatched} lead(s) (${res.data.reason || 'ok'}).` : 'Tick failed.');
    }
    void loadAll();
  };

  const handleSaveIvr = async () => {
    if (!ivr) return;
    const res = await dial247Api.saveIvrConfig(ivr);
    setIvrMsg(res.ok ? 'Saved IVR & ACD queue settings.' : 'Failed to save IVR.');
  };

  const handleTestQueue = async (queue: 'sales' | 'support') => {
    const res = await dial247Api.assignNextAgent(queue);
    setIvrMsg(
      res.ok && res.data?.agent
        ? `Round-robin assigned (${queue}): ${res.data.agent.name} (${res.data.agent.phone})`
        : `No online agents in ${queue} queue.`
    );
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      {/* Left: CSV Outbound Campaign Dialer */}
      <section className="space-y-4">
        <form onSubmit={handleCreateCampaign} className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-3">
          <h2 className="text-base font-semibold text-white">CSV Outbound Campaign Dialer</h2>
          <p className="text-xs text-slate-400">
            Paste <code>Name,Phone</code> rows. Numbers auto-normalize to +91, deduplicate, and scrub against DND/NCPR.
          </p>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Campaign name (e.g. Mumbai Realty Weekend Drive)"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-200"
          />
          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="text-slate-400">
              Concurrency
              <input
                type="number"
                min={1}
                max={20}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value) || 1)}
                className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-white"
              />
            </label>
            <label className="text-slate-400">
              Max Retries
              <input
                type="number"
                min={0}
                max={5}
                value={maxRetries}
                onChange={(e) => setMaxRetries(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-white"
              />
            </label>
          </div>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" /> Create Campaign
          </button>
          {msg && <p className="text-xs text-emerald-300">{msg}</p>}
        </form>

        <div className="space-y-2.5">
          {campaigns.map((c) => {
            const doneCount = (c.leads || []).filter((l: any) => l.status === 'completed').length;
            const dndCount = (c.leads || []).filter((l: any) => l.status === 'skipped_dnd').length;
            return (
              <div key={c.id} className="rounded-2xl border border-slate-800 bg-slate-900 p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-white">{c.name}</div>
                    <div className="text-slate-400">
                      {c.status.toUpperCase()} • {doneCount}/{c.leads.length} done • {dndCount} DND skipped
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleAction(c.id, 'start')}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1 text-white"
                    >
                      <Play className="inline h-3 w-3" /> Start
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAction(c.id, 'pause')}
                      className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-slate-200"
                    >
                      <Pause className="inline h-3 w-3" /> Pause
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAction(c.id, 'tick')}
                      className="rounded-lg bg-indigo-600 px-2.5 py-1 text-white"
                    >
                      <SkipForward className="inline h-3 w-3" /> Dispatch Batch
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Right: IVR Menu & ACD Agent Queues */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-indigo-400" />
          <h2 className="text-base font-semibold text-white">IVR Routing & ACD Agent Queues</h2>
        </div>

        {ivr ? (
          <>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="text-slate-400">
                Business Hours Start (IST)
                <input
                  value={ivr.businessHoursStartIst}
                  onChange={(e) => setIvr({ ...ivr, businessHoursStartIst: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-white"
                />
              </label>
              <label className="text-slate-400">
                Business Hours End (IST)
                <input
                  value={ivr.businessHoursEndIst}
                  onChange={(e) => setIvr({ ...ivr, businessHoursEndIst: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-white"
                />
              </label>
            </div>
            <label className="block text-xs text-slate-400">
              IVR Greeting
              <textarea
                rows={2}
                value={ivr.greeting}
                onChange={(e) => setIvr({ ...ivr, greeting: e.target.value })}
                className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-slate-200"
              />
            </label>
            <div className="space-y-1.5 text-xs">
              <div className="font-medium text-slate-300">DTMF Keys</div>
              {(ivr.options || []).map((o: any, i: number) => (
                <div key={i} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-2">
                  <span className="font-mono text-indigo-300">Press {o.digit}</span>
                  <span className="text-white">{o.label}</span>
                  <span className="text-slate-400">{o.action}</span>
                </div>
              ))}
            </div>
            <div className="space-y-2 border-t border-slate-800 pt-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <Users className="h-3.5 w-3.5 text-emerald-400" /> ACD Round-Robin Queues
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => handleTestQueue('sales')}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:border-indigo-500"
                >
                  Next Sales Agent
                </button>
                <button
                  type="button"
                  onClick={() => handleTestQueue('support')}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:border-indigo-500"
                >
                  Next Support Agent
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={handleSaveIvr}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              <Save className="h-3.5 w-3.5" /> Save IVR & Queues
            </button>
            {ivrMsg && <p className="text-xs text-emerald-300">{ivrMsg}</p>}
          </>
        ) : (
          <p className="text-xs text-slate-400">Loading IVR settings...</p>
        )}
      </section>
    </div>
  );
};
