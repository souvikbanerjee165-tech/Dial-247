import React, { useState } from 'react';
import { ArrowRight, CheckCircle2, PhoneForwarded, Sparkles } from 'lucide-react';
import { dial247Api, getTenantId, markTenantOnboarded } from '../services/api';

interface OnboardingWizardProps {
  onComplete: () => void;
}

export const OnboardingWizard: React.FC<OnboardingWizardProps> = ({ onComplete }) => {
  const [step, setStep] = useState(1);
  const [agentName, setAgentName] = useState('Aarav');
  const [language, setLanguage] = useState('Hinglish');
  const [objective, setObjective] = useState(
    'Answer incoming queries in natural Hinglish, qualify budget in INR, and send a WhatsApp summary.'
  );
  const [carrier, setCarrier] = useState('telnyx');
  const [dltHeader, setDltHeader] = useState('DIALIN');
  const [saving, setSaving] = useState(false);

  const finishOnboarding = async () => {
    setSaving(true);
    await dial247Api.savePlaybook({
      name: 'Default India Voice Agent',
      agentName,
      language,
      systemPrompt: objective,
      autoWhatsapp: true,
      isDefault: true,
    });
    await dial247Api.saveCompliance({
      byocCarrier: carrier,
      dltHeader,
      enforceTraiHours: true,
      dndScrubEnabled: true,
    });
    markTenantOnboarded(getTenantId());
    setSaving(false);
    onComplete();
  };

  return (
    <div className="mx-auto max-w-2xl rounded-2xl border border-indigo-500/30 bg-slate-900 p-7 shadow-2xl">
      <div className="mb-5 flex items-center justify-between">
        <div>
          <h2 className="text-lg font-bold text-white">Welcome to Dial247 — Quick Setup</h2>
          <p className="text-xs text-slate-400">Workspace: {getTenantId()}</p>
        </div>
        <span className="rounded-full bg-indigo-500/15 px-3 py-1 text-xs font-medium text-indigo-300">
          Step {step} of 2
        </span>
      </div>

      {step === 1 && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Sparkles className="h-4 w-4 text-indigo-400" /> Configure your AI Voice Agent
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Agent Name</label>
              <input
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Primary Language</label>
              <select
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="Hinglish">Hinglish</option>
                <option value="English">English (India)</option>
                <option value="Hindi">Hindi</option>
              </select>
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-400">Call Objective / Greeting</label>
            <textarea
              rows={3}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setStep(2)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              Next: Carrier & TRAI <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <PhoneForwarded className="h-4 w-4 text-emerald-400" /> Choose Telephony Carrier & DLT Header
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-400">Carrier / BYOC SIP Trunk</label>
            <select
              value={carrier}
              onChange={(e) => setCarrier(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="telnyx">Telnyx (International + Sandbox Ready)</option>
              <option value="exotel">Exotel (India BYOC)</option>
              <option value="ozonetel">Ozonetel (India BYOC)</option>
              <option value="airtel_sip">Airtel Business SIP</option>
              <option value="jio_sip">Jio IMS SIP</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-400">DLT Sender Header (optional)</label>
            <input
              value={dltHeader}
              onChange={(e) => setDltHeader(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
            />
          </div>
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setStep(1)}
              className="rounded-xl border border-slate-700 px-3.5 py-2 text-xs text-slate-300"
            >
              Back
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={finishOnboarding}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {saving ? 'Saving...' : 'Launch Dial247 Workspace'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
