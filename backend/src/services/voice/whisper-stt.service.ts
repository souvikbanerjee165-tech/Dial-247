import {
  createGoogleGenAIClientsWithFailover,
  isVertexOrGeminiConfigured,
  resolveVoiceFlashCandidates,
} from '../ai/vertex-gemini.client.js';

export interface WhisperTranscriptionResult {
  text: string;
  latencyMs: number;
  engine: 'gemini-audio-fallback' | 'browser-web-speech';
  isFallback: boolean;
}

/**
 * Audio Transcription Service powered exclusively by Google Gemini Multimodal Audio
 * (Vertex AI primary when configured) with zero-latency Browser Web Speech fallback.
 * Local Whisper (:8880) and un-BAA OpenAI Whisper-1 are completely removed.
 */
export class WhisperSTTService {
  private static instance: WhisperSTTService;

  private constructor() {}

  public static getInstance(): WhisperSTTService {
    if (!WhisperSTTService.instance) {
      WhisperSTTService.instance = new WhisperSTTService();
    }
    return WhisperSTTService.instance;
  }

  public isOpenAIConfigured(): boolean {
    return false;
  }

  /**
   * Transcribes base64 audio using Google Gemini multimodal audio input (Vertex AI primary),
   * falling back cleanly to browser Web Speech transcript if audio is empty or offline.
   */
  public async transcribeBase64(
    audioBase64: string,
    mimeType: string = 'audio/wav',
    fallbackBrowserTranscript: string = ''
  ): Promise<WhisperTranscriptionResult> {
    const startT = performance.now();
    const cleanBase64 = (audioBase64 || '').replace(/^data:audio\/[\w+-]+;base64,/, '');

    if (cleanBase64.length > 300 && !fallbackBrowserTranscript.trim() && isVertexOrGeminiConfigured()) {
      try {
        const cleanMime = (mimeType || 'audio/wav').split(';')[0].trim() || 'audio/wav';
        const clients = createGoogleGenAIClientsWithFailover();
        const models = resolveVoiceFlashCandidates();
        for (const client of clients) {
          for (const model of models.slice(0, 2)) {
            try {
              const resp = await client.models.generateContent({
                model,
                contents: [
                  {
                    role: 'user',
                    parts: [
                      {
                        text: 'Transcribe ONLY the spoken words in this audio accurately in the original spoken language. If silent or unintelligible noise with no speech, return an empty string "". Do not add quotes or commentary.',
                      },
                      {
                        inlineData: {
                          mimeType: cleanMime,
                          data: cleanBase64,
                        },
                      },
                    ],
                  },
                ],
                config: {
                  temperature: 0,
                  maxOutputTokens: 160,
                  thinkingConfig: { thinkingBudget: 0 },
                },
              });
              const text = (resp.text || '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
              if (text && text !== '""' && !/^\[?(silence|noise|unintelligible)\]?$/i.test(text)) {
                return {
                  text,
                  latencyMs: Math.round(performance.now() - startT),
                  engine: 'gemini-audio-fallback',
                  isFallback: false,
                };
              }
              break;
            } catch {
              continue;
            }
          }
        }
      } catch {
        // Fall through to Browser Web Speech fallback
      }
    }

    return {
      text: fallbackBrowserTranscript.trim(),
      latencyMs: Math.round(performance.now() - startT),
      engine: 'browser-web-speech',
      isFallback: true,
    };
  }
}

export const whisperSttService = WhisperSTTService.getInstance();
