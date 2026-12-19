import React, { useEffect, useRef, useState } from 'react';
import { Headphones, Mic, MicOff, Pause, Play } from 'lucide-react';
import { dial247Api } from '../services/api';

interface WebRtcSoftphoneProps {
  activeCallId?: string;
}

const DTMF_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

export const WebRtcSoftphone: React.FC<WebRtcSoftphoneProps> = ({ activeCallId }) => {
  const streamRef = useRef<MediaStream | null>(null);
  const [micReady, setMicReady] = useState(false);
  const [muted, setMuted] = useState(false);
  const [onHold, setOnHold] = useState(false);
  const [supervisorMode, setSupervisorMode] = useState<'listen' | 'whisper' | 'barge'>('listen');
  const [digits, setDigits] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const checkMic = async () => {
    try {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      stream.getAudioTracks().forEach((t) => {
        t.enabled = !muted && !onHold;
      });
      setMicReady(true);
      setNotice('Browser microphone live & ready for WebRTC audio tracks.');
    } catch {
      setMicReady(false);
      setNotice('Microphone permission unavailable (allow mic access for live audio).');
    }
  };

  const toggleMute = () => {
    setMuted((prev) => {
      const next = !prev;
      streamRef.current?.getAudioTracks().forEach((t) => {
        t.enabled = !next && !onHold;
      });
      return next;
    });
  };

  const toggleHold = () => {
    setOnHold((prev) => {
      const next = !prev;
      streamRef.current?.getAudioTracks().forEach((t) => {
        t.enabled = !muted && !next;
      });
      return next;
    });
  };

  const applySupervisor = async (mode: 'listen' | 'whisper' | 'barge') => {
    setSupervisorMode(mode);
    if (!activeCallId) {
      setNotice(`Supervisor mode set to ${mode.toUpperCase()} (will apply when a line is active).`);
      return;
    }
    const res = await dial247Api.setSupervisorMode(activeCallId, mode);
    setNotice(res.ok ? `Supervisor ${mode.toUpperCase()} active on ${activeCallId}` : `Mode updated locally: ${mode}`);
  };

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Headphones className="h-4 w-4 text-indigo-400" />
          <h3 className="text-sm font-semibold text-white">WebRTC Softphone & Supervisor</h3>
        </div>
        <button
          type="button"
          onClick={checkMic}
          className={`rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
            micReady ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
          }`}
        >
          {micReady ? 'Mic Live' : 'Enable Mic'}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={toggleMute}
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl border py-1.5 text-xs ${
            muted ? 'border-rose-500/40 bg-rose-500/10 text-rose-200' : 'border-slate-700 bg-slate-950 text-slate-200'
          }`}
        >
          {muted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
          {muted ? 'Muted' : 'Mute'}
        </button>
        <button
          type="button"
          onClick={toggleHold}
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl border py-1.5 text-xs ${
            onHold ? 'border-amber-500/40 bg-amber-500/10 text-amber-200' : 'border-slate-700 bg-slate-950 text-slate-200'
          }`}
        >
          {onHold ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          {onHold ? 'Resume' : 'Hold'}
        </button>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        {(['listen', 'whisper', 'barge'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => applySupervisor(m)}
            className={`rounded-lg border py-1 text-[11px] font-medium capitalize ${
              supervisorMode === m
                ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                : 'border-slate-700 bg-slate-950 text-slate-400'
            }`}
          >
            {m}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        {DTMF_KEYS.map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setDigits((d) => (d + k).slice(-12))}
            className="rounded-lg border border-slate-800 bg-slate-950 py-1 font-mono text-xs text-slate-200 hover:border-indigo-500"
          >
            {k}
          </button>
        ))}
      </div>

      {digits && <div className="font-mono text-[11px] text-indigo-300">DTMF: {digits}</div>}
      {notice && <p className="text-[11px] text-slate-400">{notice}</p>}
    </div>
  );
};
