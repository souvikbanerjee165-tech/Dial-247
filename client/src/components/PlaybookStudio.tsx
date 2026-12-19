import React, { useState } from 'react';
import { BookOpen, Globe, Save, Search, Sparkles, Upload } from 'lucide-react';
import { dial247Api } from '../services/api';
import type { AgentPlaybook } from '../types/dial247';

interface PlaybookStudioProps {
  playbooks: AgentPlaybook[];
  onPlaybooksUpdated: () => void;
}

export const PlaybookStudio: React.FC<PlaybookStudioProps> = ({ playbooks, onPlaybooksUpdated }) => {
  const [selected, setSelected] = useState<AgentPlaybook | null>(playbooks[0] || null);
  const [saving, setSaving] = useState(false);
  const [pbMessage, setPbMessage] = useState<string | null>(null);

  const [kbUrl, setKbUrl] = useState('');
  const [kbQuery, setKbQuery] = useState('');
  const [kbStatus, setKbStatus] = useState<string | null>(null);
  const [kbResults, setKbResults] = useState<Array<{ content: string; similarity?: number }>>([]);

  const activePb = selected || playbooks[0];

  const updateField = <K extends keyof AgentPlaybook>(key: K, value: AgentPlaybook[K]) => {
    if (!activePb) return;
    setSelected({ ...activePb, [key]: value });
  };

  const handleSavePlaybook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePb) return;
    setSaving(true);
    setPbMessage(null);
    const res = await dial247Api.savePlaybook(activePb);
    setSaving(false);
    if (res.ok) {
      setPbMessage(`Saved "${res.data.playbook.name}"`);
      onPlaybooksUpdated();
    } else {
      setPbMessage(res.data?.message || 'Failed to save playbook (check Staff API Key).');
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setKbStatus(`Uploading ${file.name}...`);
    const res = await dial247Api.uploadKnowledgeFile(file);
    setKbStatus(res.ok ? res.data?.message || 'Document indexed.' : res.data?.message || 'Upload failed.');
  };

  const handleIngestUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbUrl.trim()) return;
    setKbStatus(`Scraping ${kbUrl}...`);
    const res = await dial247Api.ingestKnowledgeUrl(kbUrl.trim());
    setKbStatus(res.ok ? res.data?.message || 'Website indexed.' : res.data?.message || 'URL scrape failed.');
  };

  const handleTestQuery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbQuery.trim()) return;
    setKbStatus('Searching knowledge base...');
    const res = await dial247Api.queryKnowledge(kbQuery.trim());
    if (res.ok) {
      setKbResults(res.data?.chunks || []);
      setKbStatus(`Found ${res.data?.chunksFound || 0} matching chunk(s).`);
    } else {
      setKbStatus('Knowledge search failed.');
    }
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left: 5 India Playbook Presets & Editor */}
      <section className="space-y-4 lg:col-span-7">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
          <div className="mb-4 flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" />
            <h2 className="text-base font-semibold text-white">No-Code AI Agent Playbooks (India)</h2>
          </div>

          <div className="mb-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {playbooks.map((pb) => {
              const isCurrent = activePb?.id === pb.id;
              return (
                <button
                  key={pb.id}
                  type="button"
                  onClick={() => setSelected(pb)}
                  className={`rounded-xl border p-3 text-left transition ${
                    isCurrent
                      ? 'border-indigo-500 bg-indigo-600/15'
                      : 'border-slate-800 bg-slate-950 hover:border-slate-700'
                  }`}
                >
                  <div className="text-xs font-semibold text-white">{pb.name}</div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    {pb.agentName} • {pb.language} {pb.autoWhatsapp ? '• Auto-WhatsApp' : ''}
                  </div>
                </button>
              );
            })}
          </div>

          {activePb && (
            <form onSubmit={handleSavePlaybook} className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Agent Name</label>
                  <input
                    value={activePb.agentName}
                    onChange={(e) => updateField('agentName', e.target.value)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Language</label>
                  <select
                    value={activePb.language}
                    onChange={(e) => updateField('language', e.target.value)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  >
                    <option value="Hinglish">Hinglish</option>
                    <option value="English">English (India)</option>
                    <option value="Hindi">Hindi</option>
                    <option value="English / Hinglish">English / Hinglish</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Human Transfer #</label>
                  <input
                    value={activePb.transferNumber || ''}
                    onChange={(e) => updateField('transferNumber', e.target.value)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-400">AI System Prompt</label>
                <textarea
                  rows={4}
                  value={activePb.systemPrompt}
                  onChange={(e) => updateField('systemPrompt', e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  Post-Call WhatsApp Template (supports {'{{contactName}}'}, {'{{summary}}'}, {'{{businessName}}'})
                </label>
                <textarea
                  rows={2}
                  value={activePb.whatsappTemplate}
                  onChange={(e) => updateField('whatsappTemplate', e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={activePb.autoWhatsapp}
                  onChange={(e) => updateField('autoWhatsapp', e.target.checked)}
                />
                Automatically send WhatsApp follow-up when call completes
              </label>

              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? 'Saving...' : 'Save Playbook'}
              </button>
              {pbMessage && <p className="text-xs text-emerald-300">{pbMessage}</p>}
            </form>
          )}
        </div>
      </section>

      {/* Right: Knowledge Base RAG Studio */}
      <section className="space-y-4 lg:col-span-5">
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-emerald-400" />
            <h2 className="text-base font-semibold text-white">Knowledge Base (RAG)</h2>
          </div>
          <p className="text-xs text-slate-400">
            Upload price sheets, brochures (PDF/DOCX/TXT) or scrape your website so AI answers questions mid-call.
          </p>

          <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-slate-700 bg-slate-950 px-4 py-4 text-xs text-slate-300 hover:border-indigo-500">
            <Upload className="h-4 w-4 text-indigo-400" />
            <span>Upload PDF, DOCX, TXT, or Markdown</span>
            <input type="file" accept=".pdf,.docx,.txt,.md" onChange={handleFileUpload} className="hidden" />
          </label>

          <form onSubmit={handleIngestUrl} className="flex gap-2">
            <input
              type="url"
              value={kbUrl}
              onChange={(e) => setKbUrl(e.target.value)}
              placeholder="https://yourcompany.in/pricing"
              className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 px-3 py-2 text-xs font-medium text-white hover:bg-slate-700"
            >
              <Globe className="h-3.5 w-3.5" /> Scrape
            </button>
          </form>

          <form onSubmit={handleTestQuery} className="flex gap-2">
            <input
              type="text"
              value={kbQuery}
              onChange={(e) => setKbQuery(e.target.value)}
              placeholder="Test RAG query (e.g. GST invoice or refund policy)"
              className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500"
            >
              <Search className="h-3.5 w-3.5" /> Query
            </button>
          </form>

          {kbStatus && <p className="text-xs text-indigo-300">{kbStatus}</p>}
          {kbResults.length > 0 && (
            <div className="space-y-2">
              {kbResults.map((c, idx) => (
                <div key={idx} className="rounded-lg border border-slate-800 bg-slate-950 p-2.5 text-xs text-slate-300">
                  {c.content}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
