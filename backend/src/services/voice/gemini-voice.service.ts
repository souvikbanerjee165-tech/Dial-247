import fs from 'fs';
import path from 'path';
import {
  createGoogleGenAIClientsWithFailover,
  FALLBACK_TTS_MODEL,
  isVertexOrGeminiConfigured,
  PRIMARY_TTS_MODEL,
} from '../ai/vertex-gemini.client.js';

export interface DailyVoiceQuota {
  date: string; // YYYY-MM-DD UTC
  requestsToday: number;
  dailyLimit: number;
  lastRequestTimestamp: string;
}

export interface VoiceSynthesisResult {
  audioBase64: string | null;
  clipId?: string;
  latencyMs: number;
  engine: string;
  voice: string;
  quotaRemaining: number;
  isFallback: boolean;
  error?: string;
}

const QUOTA_FILE_PATH = path.join(process.cwd(), 'data', 'gemini_voice_quota.json');
const DEFAULT_DAILY_LIMIT = 1500;

export class GeminiVoiceService {
  private static instance: GeminiVoiceService;
  private quota: DailyVoiceQuota;
  private modelCooldownUntil: Map<string, number> = new Map();

  private constructor() {
    this.quota = this.loadQuota();
  }

  static getInstance(): GeminiVoiceService {
    if (!GeminiVoiceService.instance) {
      GeminiVoiceService.instance = new GeminiVoiceService();
    }
    return GeminiVoiceService.instance;
  }

  private loadQuota(): DailyVoiceQuota {
    const todayUtc = new Date().toISOString().split('T')[0];
    try {
      if (fs.existsSync(QUOTA_FILE_PATH)) {
        const raw = fs.readFileSync(QUOTA_FILE_PATH, 'utf-8');
        const parsed = JSON.parse(raw) as DailyVoiceQuota;
        if (parsed.date === todayUtc) {
          return parsed;
        }
      }
    } catch (err) {
      console.warn('[VoiceTTS] Quota file read notice:', err);
    }

    const newQuota: DailyVoiceQuota = {
      date: todayUtc,
      requestsToday: 0,
      dailyLimit: DEFAULT_DAILY_LIMIT,
      lastRequestTimestamp: new Date().toISOString(),
    };
    this.saveQuota(newQuota);
    return newQuota;
  }

  private saveQuota(quota: DailyVoiceQuota) {
    try {
      const dir = path.dirname(QUOTA_FILE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(QUOTA_FILE_PATH, JSON.stringify(quota, null, 2), 'utf-8');
    } catch (err) {
      console.warn('[VoiceTTS] Quota file save notice:', err);
    }
  }

  getQuotaStats(): {
    date: string;
    requestsToday: number;
    dailyLimit: number;
    remainingToday: number;
    quotaExceeded: boolean;
    primaryEngine: string;
    fallbackEngine: string;
  } {
    const todayUtc = new Date().toISOString().split('T')[0];
    if (this.quota.date !== todayUtc) {
      this.quota = this.loadQuota();
    }

    const remaining = Math.max(0, this.quota.dailyLimit - this.quota.requestsToday);
    return {
      date: this.quota.date,
      requestsToday: this.quota.requestsToday,
      dailyLimit: this.quota.dailyLimit,
      remainingToday: remaining,
      quotaExceeded: this.quota.requestsToday >= this.quota.dailyLimit,
      primaryEngine: 'Google Gemini Live Native Audio (Vertex AI)',
      fallbackEngine: `Google Gemini Neural Voice (${PRIMARY_TTS_MODEL})`,
    };
  }

  private extractCleanPcmFromAudioBuffer(rawBuffer: Buffer, fallbackRate = 24000): { pcm: Buffer; sampleRate: number } {
    if (
      rawBuffer.length >= 12 &&
      rawBuffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      rawBuffer.subarray(8, 12).toString('ascii') === 'WAVE'
    ) {
      let sampleRate = fallbackRate;
      let pos = 12;
      while (pos + 8 <= rawBuffer.length) {
        const chunkId = rawBuffer.subarray(pos, pos + 4).toString('ascii');
        const chunkSize = rawBuffer.readUInt32LE(pos + 4);
        const dataStart = pos + 8;
        const dataEnd = Math.min(rawBuffer.length, dataStart + chunkSize);
        if (chunkId === 'fmt ' && chunkSize >= 16 && dataStart + 8 <= dataEnd) {
          const sr = rawBuffer.readUInt32LE(dataStart + 4);
          if (sr >= 8000 && sr <= 48000) sampleRate = sr;
        } else if (chunkId === 'data' && dataEnd > dataStart) {
          // Return strictly the 'data' PCM payload (strips trailing C2PA/iXML/LIST metadata chunks that play as radio static!)
          return { pcm: Buffer.from(rawBuffer.subarray(dataStart, dataEnd)), sampleRate };
        }
        pos = dataStart + chunkSize + (chunkSize % 2);
      }
    }
    return { pcm: Buffer.from(rawBuffer), sampleRate: fallbackRate };
  }

  private pcmToWavBase64(pcmOrWavBase64: string, fallbackRate = 24000): string {
    const decoded = Buffer.from(pcmOrWavBase64, 'base64');
    const { pcm, sampleRate } = this.extractCleanPcmFromAudioBuffer(decoded, fallbackRate);
    // Align to 16-bit frame boundary
    const evenLen = pcm.length - (pcm.length % 2);
    const cleanPcm = evenLen === pcm.length ? pcm : Buffer.from(pcm.subarray(0, evenLen));

    // Smooth 10ms fade-in and 15ms fade-out at PCM endpoints to eliminate boundary clicks/squelch
    const fadeInSamples = Math.min(Math.floor(sampleRate * 0.01), Math.floor(cleanPcm.length / 4));
    const fadeOutSamples = Math.min(Math.floor(sampleRate * 0.015), Math.floor(cleanPcm.length / 4));
    const totalSamples = cleanPcm.length / 2;
    for (let i = 0; i < fadeInSamples; i++) {
      const gain = i / fadeInSamples;
      cleanPcm.writeInt16LE(Math.round(cleanPcm.readInt16LE(i * 2) * gain), i * 2);
    }
    for (let i = 0; i < fadeOutSamples; i++) {
      const idx = totalSamples - 1 - i;
      const gain = i / fadeOutSamples;
      cleanPcm.writeInt16LE(Math.round(cleanPcm.readInt16LE(idx * 2) * gain), idx * 2);
    }

    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + cleanPcm.length, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(1, 22);
    wavHeader.writeUInt32LE(sampleRate, 24);
    wavHeader.writeUInt32LE(sampleRate * 2, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(cleanPcm.length, 40);

    const wavBuffer = Buffer.concat([wavHeader, cleanPcm]);
    return `data:audio/wav;base64,${wavBuffer.toString('base64')}`;
  }

  /**
   * Speech Synthesis strictly powered by Google Gemini Neural Voice (Vertex AI primary).
   * Falls back only to zero-latency client speech synthesis if Gemini credentials/quota are unavailable.
   */
  async synthesize(params: {
    text: string;
    engine?: 'auto' | 'gemini' | 'kokoro';
    voice?: string;
    speed?: number;
  }): Promise<VoiceSynthesisResult> {
    const { text, voice } = params;
    const startT = performance.now();
    const quotaStats = this.getQuotaStats();

    const geminiVoices = ['Kore', 'Aoede', 'Puck', 'Charon', 'Fenrir', 'Leda'];
    const chosenGeminiVoice = geminiVoices.includes(voice || '') ? voice! : 'Kore';

    // Always synthesize via Google Gemini Neural Voice (Kokoro removed)
    if (isVertexOrGeminiConfigured() && !quotaStats.quotaExceeded) {
      try {
        const clients = createGoogleGenAIClientsWithFailover();
        const ttsModels = [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL];

        for (let cIdx = 0; cIdx < clients.length; cIdx++) {
          const ai = clients[cIdx];
          for (const modelName of ttsModels) {
            const cooldownKey = `${cIdx}:${modelName}`;
            const cooldownExp = this.modelCooldownUntil.get(cooldownKey) || 0;
            if (cooldownExp > Date.now()) {
              continue;
            }
            try {
              const controller = new AbortController();
              const timeout = setTimeout(() => controller.abort(), 6500);
              const response = await ai.models.generateContent({
                model: modelName,
                contents: [{ role: 'user', parts: [{ text }] }],
                config: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: {
                        voiceName: chosenGeminiVoice,
                      },
                    },
                  },
                  abortSignal: controller.signal,
                },
              });
              clearTimeout(timeout);

              const candidate = response?.candidates?.[0];
              const audioPart = candidate?.content?.parts?.find((p) => p.inlineData && p.inlineData.data);

              if (audioPart?.inlineData?.data) {
                const wavBase64 = this.pcmToWavBase64(audioPart.inlineData.data, 24000);
                const latencyMs = Math.round(performance.now() - startT);

                this.quota.requestsToday += 1;
                this.quota.lastRequestTimestamp = new Date().toISOString();
                this.saveQuota(this.quota);

                return {
                  audioBase64: wavBase64,
                  latencyMs,
                  engine: `Google Gemini Neural Voice (${chosenGeminiVoice} - ${modelName})`,
                  voice: chosenGeminiVoice,
                  quotaRemaining: Math.max(0, this.quota.dailyLimit - this.quota.requestsToday),
                  isFallback: false,
                };
              }
            } catch (ttsErr: any) {
              const msg = String(ttsErr?.message || '');
              if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
                this.modelCooldownUntil.set(cooldownKey, Date.now() + 60 * 60 * 1000);
              }
              console.warn(`[VoiceTTS] Model ${modelName} (client ${cIdx}) notice:`, msg || 'error');
            }
          }
        }
      } catch (geminiErr: any) {
        console.warn('[VoiceTTS] Gemini TTS notice:', geminiErr.message);
      }
    }

    return {
      audioBase64: null,
      latencyMs: Math.round(performance.now() - startT),
      engine: `Browser Neural SpeechSynthesis (${chosenGeminiVoice})`,
      voice: chosenGeminiVoice,
      quotaRemaining: quotaStats.remainingToday,
      isFallback: true,
      error: 'Using zero-latency browser voice fallback',
    };
  }
}

export const geminiVoiceService = GeminiVoiceService.getInstance();
