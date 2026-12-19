import React from 'react';
import { FileCheck2, ShieldCheck } from 'lucide-react';

export const LegalDpdpPage: React.FC = () => {
  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
        <div className="mb-3 flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-emerald-400" />
          <h2 className="text-base font-semibold text-white">India Legal, DPDP Act 2023 & TRAI Compliance</h2>
        </div>
        <p className="text-xs leading-relaxed text-slate-400">
          Template compliance policies for workspaces operating Dial247 in India. Have your legal counsel review and
          customize these disclosures before commercial launch.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        {[
          {
            title: '1. DPDP Act 2023 Privacy Notice',
            body: 'Dial247 processes caller phone numbers, audio recordings, transcripts, and CRM metadata solely as a Data Processor on behalf of the workspace (Data Fiduciary). Data principals may request access, correction, or erasure of their call records.',
          },
          {
            title: '2. Call Recording & AI Disclosure',
            body: 'All inbound and outbound AI calls play an opening greeting disclosing that the call is assisted by AI and may be recorded for quality and follow-up purposes. Callers may request transfer to a human representative or opt out at any time.',
          },
          {
            title: '3. TRAI TCCCPR & Calling Window',
            body: 'Promotional calls are restricted to 09:00–21:00 IST. Workspaces must register as a Principal Entity on DLT portals (Airtel/Jio/Vi) with approved headers and templates for commercial SMS, and maintain verifiable caller consent logs.',
          },
          {
            title: '4. PII Redaction & Security',
            body: 'Transcripts and AI tool arguments automatically mask Aadhaar numbers, PAN IDs, and payment card digits prior to storage. External CRM OAuth/API secrets are encrypted at rest with AES-256-GCM.',
          },
        ].map((card) => (
          <div key={card.title} className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-white">
              <FileCheck2 className="h-4 w-4 text-indigo-400" />
              {card.title}
            </div>
            <p className="text-xs leading-relaxed text-slate-400">{card.body}</p>
          </div>
        ))}
      </div>
    </div>
  );
};
