import React from 'react';
import { PhoneForwarded, PhoneOff, Radio } from 'lucide-react';
import type { ActiveVoiceLine } from '../types/dial247';

interface MultiLineCallSwitchboardProps {
  lines: ActiveVoiceLine[];
  wsConnected: boolean;
  onTransfer: (callId: string) => void;
  onHangup: (callId: string) => void;
}

/**
 * Dial247 4-Channel Multi-Line Call Switchboard HUD.
 * Wired to live /ws/cti ActiveVoiceLine events (zero mock dental data).
 */
export const MultiLineCallSwitchboard: React.FC<MultiLineCallSwitchboardProps> = ({
  lines,
  wsConnected,
  onTransfer,
  onHangup,
}) => {
  const slots = [0, 1, 2, 3].map((idx) => lines[idx] || null);

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-xl">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Radio className={`h-4 w-4 ${wsConnected ? 'text-emerald-400' : 'text-slate-500'}`} />
          <h3 className="text-sm font-semibold text-white">4-Line Live Switchboard HUD</h3>
        </div>
        <span className="text-[11px] text-slate-400">
          {lines.length} / 4 active • {wsConnected ? 'WebSocket live' : 'Standby'}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {slots.map((line, idx) => (
          <div
            key={line ? line.call_id : `empty-${idx}`}
            className={`rounded-xl border p-3 text-xs transition ${
              line
                ? 'border-indigo-500/40 bg-indigo-950/30'
                : 'border-dashed border-slate-800 bg-slate-950/60 text-slate-500'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
                Line {idx + 1}
              </span>
              {line ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                  {line.status}
                </span>
              ) : (
                <span className="text-[10px]">Idle</span>
              )}
            </div>

            {line ? (
              <>
                <div className="mt-1.5 truncate font-mono text-xs font-semibold text-white">
                  {line.direction === 'inbound' ? line.from_number : line.to_number}
                </div>
                <div className="truncate text-[11px] text-slate-400">
                  {line.contact_name || 'Caller'} • {line.mode.toUpperCase()}
                </div>
                <div className="mt-2.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onTransfer(line.call_id)}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-900 py-1 text-[10px] text-slate-200 hover:border-indigo-500"
                  >
                    <PhoneForwarded className="h-3 w-3" /> Transfer
                  </button>
                  <button
                    type="button"
                    onClick={() => onHangup(line.call_id)}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-rose-600 py-1 text-[10px] font-medium text-white hover:bg-rose-500"
                  >
                    <PhoneOff className="h-3 w-3" /> End
                  </button>
                </div>
              </>
            ) : (
              <p className="mt-3 text-[11px] text-slate-600">Ready for inbound or AI outbound</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
