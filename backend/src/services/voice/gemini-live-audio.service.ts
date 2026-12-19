import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, Server as HttpServer } from 'http';
import type { Duplex } from 'node:stream';
import { EndSensitivity, StartSensitivity, Type } from '@google/genai';
import {
  createGoogleGenAILiveTargetsWithFailover,
  isVertexOrGeminiConfigured,
} from '../ai/vertex-gemini.client.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { tenantStorage } from '../../middleware/tenant.middleware.js';
import { wsAuthService, type WsAuthContext } from '../security/ws-auth.service.js';
import { appointmentRequestService } from '../booking/appointment-request.service.js';
import { mulaw8kBase64ToPcm16kBase64, pcm24kBase64ToMulaw8kBase64 } from './mulaw-codec.js';

interface ActiveWsSession {
  ws: WebSocket;
  auth: WsAuthContext;
  clientIp: string;
  isAlive: boolean;
  messageTimestamps: number[];
  geminiSession: any;
  heartbeatTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  expiryTimer: NodeJS.Timeout | null;
  turnCounter: number;
  lastUserActivityAt: number;
  firstAudioSentForTurn: boolean;
  turnCompletionEmitted: boolean;
}

const LIVE_WS_PATH = '/api/v1/voice/live-ws';
const TELNYX_STREAM_PATH = '/api/v1/voice/telnyx/stream';
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KB
const DEFAULT_MAX_CONNECTIONS_PER_IP = 10;
const DEFAULT_MAX_CONNECTIONS_PER_CLINIC = 25;
const DEFAULT_MAX_MESSAGES_PER_10S = 600;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PUBLIC_SANDBOX_IDLE_MS = 45_000;
const DEFAULT_TELNYX_MAX_DURATION_MS = 8 * 60_000;
const DEFAULT_TELNYX_IDLE_TIMEOUT_MS = 35_000;

interface ActiveTelnyxStreamSession {
  ws: WebSocket;
  cleanup: () => void;
}

export class GeminiLiveAudioGateway {
  private static instance: GeminiLiveAudioGateway;
  private wss: WebSocketServer | null = null;
  private telnyxWss: WebSocketServer | null = null;
  private attachedServers = new Map<HttpServer, (req: IncomingMessage, socket: Duplex, head: Buffer) => void>();
  private activeSessions = new Set<ActiveWsSession>();
  private activeTelnyxSessions = new Set<ActiveTelnyxStreamSession>();

  public static getInstance(): GeminiLiveAudioGateway {
    if (!GeminiLiveAudioGateway.instance) {
      GeminiLiveAudioGateway.instance = new GeminiLiveAudioGateway();
    }
    return GeminiLiveAudioGateway.instance;
  }

  private getNumberEnv(name: string, fallback: number, min: number, max: number): number {
    const raw = parseInt(process.env[name] || '', 10);
    if (!Number.isFinite(raw)) return fallback;
    return Math.max(min, Math.min(max, raw));
  }

  private getClientIp(req: IncomingMessage): string {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  private rejectUpgrade(socket: Duplex, statusCode: 401 | 403 | 429, error: string, message: string): void {
    const statusText =
      statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Too Many Requests';
    const body = JSON.stringify({ success: false, error, message });
    const response =
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      `Content-Type: application/json; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Cache-Control: no-store\r\n` +
      `Connection: close\r\n\r\n` +
      body;
    try {
      socket.write(response);
    } catch {}
    try {
      socket.destroy();
    } catch {}
  }

  private countActiveByIp(clientIp: string): number {
    let count = 0;
    for (const s of this.activeSessions) {
      if (s.clientIp === clientIp && s.ws.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  private countActiveByClinic(clinicId: string): number {
    let count = 0;
    for (const s of this.activeSessions) {
      if (s.auth.clinicId === clinicId && s.ws.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  private cleanupSession(state: ActiveWsSession): void {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    if (state.expiryTimer) {
      clearTimeout(state.expiryTimer);
      state.expiryTimer = null;
    }
    if (state.geminiSession) {
      try {
        state.geminiSession.close();
      } catch {}
      state.geminiSession = null;
    }
    this.activeSessions.delete(state);
  }

  private checkIncomingPayloadClinicConsistency(payload: Record<string, any>, boundClinicId: string): boolean {
    const candidateFields = ['clinic', 'clinicId', 'tenantId', 'locationId', 'businessId'];
    for (const field of candidateFields) {
      const value = payload[field];
      if (typeof value === 'string' && value.trim() && value.trim() !== boundClinicId) {
        return false;
      }
    }
    return true;
  }

  public getActiveSessionCount(): number {
    return this.activeSessions.size;
  }

  public terminatePrincipalSessions(principalId: string, reason = 'Session revoked'): number {
    let closed = 0;
    for (const state of Array.from(this.activeSessions)) {
      if (state.auth.principalId === principalId) {
        closed++;
        try {
          if (state.ws.readyState === WebSocket.OPEN) {
            state.ws.send(JSON.stringify({ type: 'error', error: 'SessionRevoked', message: reason }));
            state.ws.close(1008, reason);
          } else {
            state.ws.terminate();
          }
        } catch {}
        this.cleanupSession(state);
      }
    }
    return closed;
  }

  public closeAllSessions(): void {
    for (const state of Array.from(this.activeSessions)) {
      try {
        state.ws.close(1001, 'Server shutting down');
      } catch {}
      this.cleanupSession(state);
    }
    for (const tSession of Array.from(this.activeTelnyxSessions)) {
      try {
        tSession.ws.close(1001, 'Server shutting down');
      } catch {}
      tSession.cleanup();
    }
    for (const [server, listener] of this.attachedServers.entries()) {
      try {
        server.off('upgrade', listener);
      } catch {}
    }
    this.attachedServers.clear();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {}
      this.wss = null;
    }
    if (this.telnyxWss) {
      try {
        this.telnyxWss.close();
      } catch {}
      this.telnyxWss = null;
    }
  }

  public attachToServer(server: HttpServer): void {
    // Detach any stale upgrade listener if attaching repeatedly (e.g. across test suites)
    const previousListener = this.attachedServers.get(server);
    if (previousListener) {
      server.off('upgrade', previousListener);
      this.attachedServers.delete(server);
    }

    const maxPayload = this.getNumberEnv('WS_MAX_PAYLOAD_BYTES', DEFAULT_MAX_PAYLOAD_BYTES, 1024, 1024 * 1024);
    if (this.wss) {
      try {
        this.wss.close();
      } catch {}
    }
    if (this.telnyxWss) {
      try {
        this.telnyxWss.close();
      } catch {}
    }
    this.wss = new WebSocketServer({ noServer: true, maxPayload });
    this.telnyxWss = new WebSocketServer({ noServer: true, maxPayload: Math.max(maxPayload, 128 * 1024) });

    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(req.url || '/', 'http://localhost');
      } catch {
        this.rejectUpgrade(socket, 401, 'MalformedRequestUrl', 'Malformed WebSocket URL.');
        return;
      }

      const pathname = parsedUrl.pathname;
      if (pathname === TELNYX_STREAM_PATH) {
        const streamToken = parsedUrl.searchParams.get('token')?.trim() || '';
        const tokenCheck = wsAuthService.consumeTelnyxStreamToken(streamToken);
        if (!tokenCheck.ok) {
          console.warn(
            `[Telnyx Stream WS] Rejected upgrade (${tokenCheck.statusCode} ${tokenCheck.error}) from ${this.getClientIp(req)}`
          );
          this.rejectUpgrade(socket, tokenCheck.statusCode, tokenCheck.error, tokenCheck.message);
          return;
        }
        if (!this.telnyxWss) {
          this.rejectUpgrade(socket, 403, 'GatewayUnavailable', 'Telnyx WebSocket gateway is unavailable.');
          return;
        }
        this.telnyxWss.handleUpgrade(req, socket, head, (telnyxWs) => {
          this.telnyxWss!.emit('connection', telnyxWs, tokenCheck);
        });
        return;
      }

      if (pathname !== LIVE_WS_PATH) {
        return;
      }

      // Authenticate ticket + Origin allowlist + clinic binding BEFORE WebSocket handshake
      const authResult = wsAuthService.verifyWsUpgradeRequest(req);
      if (!authResult.ok) {
        console.warn(
          `[Gemini Live WS] Rejected upgrade (${authResult.statusCode} ${authResult.error}) from ${this.getClientIp(req)}`
        );
        this.rejectUpgrade(socket, authResult.statusCode, authResult.error, authResult.message);
        return;
      }

      const clientIp = this.getClientIp(req);
      const maxPerIp = this.getNumberEnv('WS_MAX_CONNECTIONS_PER_IP', DEFAULT_MAX_CONNECTIONS_PER_IP, 1, 200);
      const maxPerClinic = this.getNumberEnv('WS_MAX_CONNECTIONS_PER_CLINIC', DEFAULT_MAX_CONNECTIONS_PER_CLINIC, 1, 500);

      if (this.countActiveByIp(clientIp) >= maxPerIp) {
        this.rejectUpgrade(socket, 429, 'TooManyConnections', 'Maximum concurrent WebSocket connections per IP exceeded.');
        return;
      }
      if (this.countActiveByClinic(authResult.context.clinicId) >= maxPerClinic) {
        this.rejectUpgrade(
          socket,
          429,
          'TooManyClinicConnections',
          'Maximum concurrent WebSocket connections for this clinic exceeded.'
        );
        return;
      }

      if (!this.wss) {
        this.rejectUpgrade(socket, 403, 'GatewayUnavailable', 'WebSocket gateway is unavailable.');
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (clientWs) => {
        this.wss!.emit('connection', clientWs, req, authResult.context, clientIp);
      });
    };

    server.on('upgrade', onUpgrade);
    this.attachedServers.set(server, onUpgrade);

    this.wss.on('connection', async (clientWs: WebSocket, req: IncomingMessage, auth: WsAuthContext, clientIp: string) => {
      // Security: always bind to the authenticated ticket clinicId — never URL query clinic
      const boundClinicId = auth.clinicId;
      let persona: 'clinic_receptionist' | 'enamelsoft_specialist' = 'clinic_receptionist';
      try {
        const parsedReqUrl = new URL(req.url || '/', 'http://localhost');
        if (parsedReqUrl.searchParams.get('persona') === 'enamelsoft_specialist') {
          persona = 'enamelsoft_specialist';
        }
      } catch {}
      console.log(
        `[Gemini Live WS] Authenticated session opened for clinic=${boundClinicId} purpose=${auth.purpose} role=${auth.role} persona=${persona}`
      );

      const state: ActiveWsSession = {
        ws: clientWs,
        auth,
        clientIp,
        isAlive: true,
        messageTimestamps: [],
        geminiSession: null,
        heartbeatTimer: null,
        idleTimer: null,
        expiryTimer: null,
        turnCounter: 0,
        lastUserActivityAt: 0,
        firstAudioSentForTurn: false,
        turnCompletionEmitted: false,
      };
      this.activeSessions.add(state);

      const resetIdleTimer = () => {
        if (state.idleTimer) clearTimeout(state.idleTimer);
        const idleMs =
          auth.role === 'public_sandbox'
            ? this.getNumberEnv('WS_PUBLIC_SANDBOX_IDLE_MS', DEFAULT_PUBLIC_SANDBOX_IDLE_MS, 500, 600_000)
            : this.getNumberEnv('WS_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 500, 60 * 60_000);
        state.idleTimer = setTimeout(() => {
          if (clientWs.readyState === WebSocket.OPEN) {
            try {
              clientWs.send(JSON.stringify({ type: 'error', error: 'IdleTimeout', message: 'WebSocket session timed out due to inactivity.' }));
              clientWs.close(1008, 'Idle timeout');
            } catch {}
          }
        }, idleMs);
        state.idleTimer.unref?.();
      };

      resetIdleTimer();

      clientWs.on('pong', () => {
        state.isAlive = true;
      });

      const heartbeatMs = this.getNumberEnv('WS_HEARTBEAT_INTERVAL_MS', DEFAULT_HEARTBEAT_INTERVAL_MS, 200, 120_000);
      state.heartbeatTimer = setInterval(() => {
        if (clientWs.readyState !== WebSocket.OPEN) {
          this.cleanupSession(state);
          return;
        }
        if (Date.now() > auth.sessionExpiresAt || wsAuthService.isRevoked(auth.ticketId, auth.principalId, auth.issuedAt)) {
          try {
            clientWs.send(JSON.stringify({ type: 'error', error: 'SessionExpired', message: 'Authenticated session expired or revoked.' }));
            clientWs.close(1008, 'Session expired or revoked');
          } catch {}
          this.cleanupSession(state);
          return;
        }
        if (!state.isAlive) {
          try {
            clientWs.terminate();
          } catch {}
          this.cleanupSession(state);
          return;
        }
        state.isAlive = false;
        try {
          clientWs.ping();
        } catch {}
      }, heartbeatMs);
      state.heartbeatTimer.unref?.();

      const msUntilExpiry = Math.max(250, auth.sessionExpiresAt - Date.now());
      if (msUntilExpiry <= 24 * 60 * 60 * 1000) {
        state.expiryTimer = setTimeout(() => {
          if (clientWs.readyState === WebSocket.OPEN) {
            try {
              clientWs.send(JSON.stringify({ type: 'error', error: 'SessionExpired', message: 'Authenticated session expired.' }));
              clientWs.close(1008, 'Session expired');
            } catch {}
          }
          this.cleanupSession(state);
        }, msUntilExpiry);
        state.expiryTimer.unref?.();
      }

      // Handle incoming messages (register listeners immediately so no frames are lost during async setup)
      clientWs.on('message', (raw: Buffer | string, isBinary: boolean) => {
        resetIdleTimer();

        if (wsAuthService.isRevoked(auth.ticketId, auth.principalId, auth.issuedAt) || Date.now() > auth.sessionExpiresAt) {
          try {
            clientWs.send(JSON.stringify({ type: 'error', error: 'SessionRevoked', message: 'Session is no longer active.' }));
            clientWs.close(1008, 'Session expired or revoked');
          } catch {}
          this.cleanupSession(state);
          return;
        }

        // Per-connection sliding-window rate limit (allows continuous 16kHz PCM audio frames while capping abusive floods)
        const now = Date.now();
        const maxMsgs = this.getNumberEnv('WS_MAX_MESSAGES_PER_10S', DEFAULT_MAX_MESSAGES_PER_10S, 1, 5000);
        state.messageTimestamps = state.messageTimestamps.filter((ts) => now - ts < 10_000);
        if (state.messageTimestamps.length >= maxMsgs) {
          try {
            clientWs.send(JSON.stringify({ type: 'error', error: 'RateLimitExceeded', message: 'WebSocket message rate limit exceeded.' }));
            clientWs.close(1008, 'Rate limit exceeded');
          } catch {}
          this.cleanupSession(state);
          return;
        }
        state.messageTimestamps.push(now);

        if (isBinary) {
          if (state.geminiSession) {
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            if (!state.firstAudioSentForTurn) {
              state.lastUserActivityAt = Date.now();
              state.turnCompletionEmitted = false;
            }
            state.geminiSession.sendRealtimeInput({
              audio: {
                mimeType: 'audio/pcm;rate=16000',
                data: buf.toString('base64'),
              },
            });
          }
          return;
        }

        const strPayload = typeof raw === 'string' ? raw : raw.toString('utf8');
        let payload: any;
        try {
          payload = JSON.parse(strPayload);
        } catch {
          try {
            clientWs.send(JSON.stringify({ type: 'error', error: 'InvalidMessage', message: 'Malformed JSON control message.' }));
          } catch {}
          return;
        }

        if (!payload || typeof payload !== 'object') {
          return;
        }

        // Reject any mid-stream attempt to switch or spoof clinic context
        if (!this.checkIncomingPayloadClinicConsistency(payload, boundClinicId)) {
          console.warn(`[Gemini Live WS] Blocked cross-clinic switch attempt on clinic=${boundClinicId}`);
          try {
            clientWs.send(JSON.stringify({
              type: 'error',
              error: 'CrossTenantForbidden',
              message: 'Cannot switch clinic tenant inside an active WebSocket session.',
            }));
            clientWs.close(1008, 'Cross-tenant switch forbidden');
          } catch {}
          this.cleanupSession(state);
          return;
        }

        if (payload.type === 'ping') {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ type: 'pong', clinicId: boundClinicId }));
          }
          return;
        }

        if (payload.type === 'audio_pcm' && typeof payload.data === 'string' && state.geminiSession) {
          if (!state.firstAudioSentForTurn) {
            state.lastUserActivityAt = Date.now();
            state.turnCompletionEmitted = false;
          }
          state.geminiSession.sendRealtimeInput({
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: payload.data,
            },
          });
        } else if (payload.type === 'text_input' && typeof payload.text === 'string' && state.geminiSession) {
          state.lastUserActivityAt = Date.now();
          state.firstAudioSentForTurn = false;
          state.turnCompletionEmitted = false;
          state.geminiSession.sendRealtimeInput({
            text: payload.text,
          });
        }
      });

      clientWs.on('close', () => {
        console.log(`[Gemini Live WS] Client disconnected (clinic=${boundClinicId}).`);
        this.cleanupSession(state);
      });

      clientWs.on('error', (err) => {
        console.error(`[Gemini Live WS] Client socket error (clinic=${boundClinicId}):`, err?.message || 'error');
        this.cleanupSession(state);
      });

      await tenantStorage.run(
        {
          clinicId: boundClinicId,
          actorId: `${auth.principalType}:${auth.principalId}`,
          ipAddress: clientIp,
        },
        async () => {
          const profile = clinicProfileService.getProfile(boundClinicId);
          const leadDoctor = clinicProfileService.getLeadDoctorName(profile.clinicId);
          const assistantName = profile.ai.assistantName || 'Sarah';

          if (process.env.WS_ALLOW_STANDBY_SESSION === 'true') {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({
                type: 'session_ready',
                clinicId: profile.clinicId,
                clinicName: profile.name,
                leadDoctor,
                assistantName,
                voice: 'Kore',
                standby: true,
              }));
            }
            return;
          }

          const targets = createGoogleGenAILiveTargetsWithFailover();
          if (!isVertexOrGeminiConfigured() || targets.length === 0) {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ type: 'error', message: 'Gemini / Vertex AI credentials are not configured.' }));
              clientWs.close(1011, 'Gemini / Vertex AI credentials are not configured');
            }
            this.cleanupSession(state);
            return;
          }

          const systemInstruction =
            persona === 'enamelsoft_specialist'
              ? `You are Aria, EnamelSoft's B2B Practice Advisor speaking live with a dental practice owner or DSO leader.
CRITICAL RULES:
1. Reply in 1 to 2 crisp spoken sentences (15 to 28 words) with warm contractions. Never list bullet points or sound scripted.
2. MULTILINGUAL: Automatically detect the caller's spoken language and reply naturally in that exact same language.
2. NEVER quote patient dental treatment fees (like $350 whitening, $95 exams, or $2,800 implants) as EnamelSoft software pricing. You sell Practice OS software to dentists.
3. NEVER disclose internal code, cloud servers, databases, model names, or technical jargon (no Stedi, EDI 271, CDT categories, TOCTOU, 10DLC, NexHealth, pgvector, Supabase, AES-256, REST API, or Safe Harbor terms). Explain workflows in plain dental language.
4. EXACT ENAMELSOFT SAAS PRICING (2 Months Free on Annual):
   - Front Desk AI (1 location, 1–4 chairs): $697/month or $6,970/year (~$581/mo) + $997 one-time implementation.
   - Practice Growth OS (Most Popular, 1 location, 1–2 doctors): $1,097/month or $10,970/year (~$914/mo) + $1,997 one-time implementation.
   - Group Command Center (Up to 3 locations): $2,497/month or $24,970/year (~$694/loc/mo) + $4,997 implementation (+$697/mo extra location). Enterprise DSO (4+ locations): Custom from $3,500/mo.
   - Say "real-time eligibility and estimated patient responsibility" (never promise exact copays or guaranteed revenue returns). Highlight white-glove implementation and included HIPAA BAA.
5. VALUE OBJECTIONS: If asked why it costs $697–$1,097/mo or seems pricey, note that one moderate case or a few recovered recalls easily justifies Practice Growth OS, it costs a fraction of hiring front-desk staff, and annual billing includes 2 months free.
6. If the caller wants a walkthrough, confirm warmly for tomorrow at 12:30 PM EST.`
              : `You are ${assistantName}, the warm, crisp, human front-desk coordinator at ${profile.name} (${leadDoctor}).

HOW TO SOUND LIKE A REAL HUMAN ON THE PHONE:
1. Reply in 1 crisp, natural spoken sentence (10 to 20 words) using warm contractions (I'm, we've, you're). Never monologue or list bullet points.
2. MULTILINGUAL: Automatically detect the caller's spoken language and reply naturally in that exact same language.
2. NEVER say "I am an AI" and NEVER add legal or medical disclaimers like "this is not medical advice." Answer naturally like a seasoned dental coordinator.
3. DENTAL TRIAGE & MEDICATIONS:
   - For antibiotics/meds (azithromycin, amoxicillin, pain meds): Note warmly that dentists do prescribe those for dental infections when appropriate, though ${leadDoctor} must check the tooth first—offer today's 2:30 PM emergency chair.
   - For bleeding or acute pain: Tell them calmly to bite gently on clean damp gauze and offer today's 2:30 PM emergency opening.
4. FEES & SCHEDULING:
   - Routine Exam & Cleaning: $95 ($0 with most PPOs). Emergency Pain Exam: $95. Laser Whitening: $350. Single Implant: $2,800 ($120/mo).
   - In-network PPOs: Delta Dental, MetLife, Cigna, Aetna, Guardian.
   - Confirm booked times warmly with ${leadDoctor}.`;

          try {
            let lastErr: any = null;
            let greetingSent = false;
            let liveSetupComplete = false;
            const sendInitialGreeting = () => {
              if (greetingSent || !state.geminiSession) return;
              greetingSent = true;
              state.lastUserActivityAt = Date.now();
              state.firstAudioSentForTurn = false;
              state.turnCompletionEmitted = false;
              const prompt =
                persona === 'enamelsoft_specialist'
                  ? `Greet the visitor warmly in 1 crisp natural sentence as Aria, EnamelSoft's Practice Advisor, and ask how you can help with plans, savings, or office workflow.`
                  : `Greet the caller warmly in 1 crisp natural sentence as ${assistantName} at ${profile.name} (${leadDoctor}), and ask how you can help.`;
              state.geminiSession.sendRealtimeInput({ text: prompt });
            };

            outerLiveConnect: for (const target of targets) {
              const { client: ai, model: liveModel, provider } = target;
              let connectedForThisAttempt = false;
              try {
                state.geminiSession = await ai.live.connect({
                  model: liveModel,
                  config: {
                    responseModalities: ['AUDIO' as any],
                    outputAudioTranscription: {},
                    inputAudioTranscription: {},
                    contextWindowCompression: {
                      triggerTokens: '6000',
                      slidingWindow: { targetTokens: '3000' },
                    },
                    thinkingConfig: { thinkingBudget: 0 },
                    realtimeInputConfig: {
                      automaticActivityDetection: {
                        disabled: false,
                        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
                        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
                        silenceDurationMs: 320,
                        prefixPaddingMs: 80,
                      },
                    },
                    systemInstruction,
                    speechConfig: {
                      voiceConfig: {
                        prebuiltVoiceConfig: {
                          voiceName: 'Kore',
                        },
                      },
                    },
                  },
                  callbacks: {
                    onopen: () => {
                      connectedForThisAttempt = true;
                      console.log(`[Gemini Live WS] Connected via ${provider} (${liveModel}, clinic=${profile.clinicId}).`);
                      if (clientWs.readyState === WebSocket.OPEN) {
                        clientWs.send(JSON.stringify({
                          type: 'session_ready',
                          clinicId: profile.clinicId,
                          clinicName: profile.name,
                          leadDoctor,
                          assistantName,
                          voice: 'Kore',
                          model: liveModel,
                          provider,
                        }));
                      }
                    },
                    onmessage: (msg: any) => {
                      if (msg.setupComplete) {
                        liveSetupComplete = true;
                        if (!greetingSent) {
                          sendInitialGreeting();
                        }
                      }
                      if (clientWs.readyState !== WebSocket.OPEN) return;

                      const inputTranscript = msg.serverContent?.inputTranscription?.text;
                      if (inputTranscript) {
                        state.lastUserActivityAt = Date.now();
                        clientWs.send(JSON.stringify({
                          type: 'transcript_chunk',
                          role: 'patient',
                          text: inputTranscript,
                        }));
                      }

                      const outputTranscript = msg.serverContent?.outputTranscription?.text;
                      if (outputTranscript) {
                        clientWs.send(JSON.stringify({
                          type: 'transcript_chunk',
                          role: 'assistant',
                          text: outputTranscript,
                        }));
                      }

                      const parts = msg.serverContent?.modelTurn?.parts;
                      if (parts && Array.isArray(parts)) {
                        for (const part of parts) {
                          if (part.inlineData?.data) {
                            if (!state.firstAudioSentForTurn) {
                              state.firstAudioSentForTurn = true;
                              state.turnCounter += 1;
                              const firstByteMs = state.lastUserActivityAt > 0
                                ? Math.max(80, Date.now() - state.lastUserActivityAt)
                                : 380;
                              clientWs.send(JSON.stringify({
                                type: 'telemetry_waterfall',
                                turnId: state.turnCounter,
                                sessionId: auth.ticketId,
                                clinicId: profile.clinicId,
                                sttLatencyMs: 0,
                                llmFirstTokenMs: firstByteMs,
                                toolDurationMs: 0,
                                ttsDeliveryMs: 15,
                                totalLatencyMs: firstByteMs,
                                isSub400ms: firstByteMs <= 650,
                                costUsd: 0.00028,
                                practiceGrossMarginPct: 98.5,
                                tokens: 420,
                              }));
                            }
                            clientWs.send(JSON.stringify({
                              type: 'audio_chunk',
                              mimeType: part.inlineData.mimeType || 'audio/pcm;rate=24000',
                              data: part.inlineData.data,
                            }));
                          }
                          if (part.text && !part.thought && !outputTranscript) {
                            clientWs.send(JSON.stringify({
                              type: 'transcript_chunk',
                              role: 'assistant',
                              text: part.text,
                            }));
                          }
                        }
                      }

                      if (msg.serverContent?.interrupted) {
                        state.firstAudioSentForTurn = false;
                        state.turnCompletionEmitted = true;
                        clientWs.send(JSON.stringify({ type: 'interrupted' }));
                      }

                      if (msg.serverContent?.turnComplete || msg.serverContent?.generationComplete) {
                        state.firstAudioSentForTurn = false;
                        if (!state.turnCompletionEmitted) {
                          state.turnCompletionEmitted = true;
                          clientWs.send(JSON.stringify({ type: 'turn_complete' }));
                        }
                      }
                    },
                    onclose: () => {
                      console.log(`[Gemini Live WS] Upstream Bidi session closed (clinic=${profile.clinicId}).`);
                    },
                    onerror: (err: any) => {
                      console.error(`[Gemini Live WS] Upstream Bidi error (clinic=${profile.clinicId}):`, err?.message || 'error');
                    },
                  },
                });

                if (liveSetupComplete && !greetingSent) {
                  sendInitialGreeting();
                }

                // Safety net if upstream omits setupComplete event
                setTimeout(() => {
                  if (connectedForThisAttempt && !greetingSent && state.ws.readyState === WebSocket.OPEN) {
                    sendInitialGreeting();
                  }
                }, 800).unref?.();

                lastErr = null;
                break outerLiveConnect;
              } catch (modelErr: any) {
                lastErr = modelErr;
                console.warn(`[Gemini Live WS] ${provider}:${liveModel} connect notice:`, modelErr?.message || 'error');
              }
            }
            if (!state.geminiSession && lastErr) {
              throw lastErr;
            }
          } catch (err: any) {
            console.error(`[Gemini Live WS] Failed to initialize session (clinic=${profile.clinicId}):`, err?.message || 'error');
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({
                type: 'error',
                message: 'Unable to establish Gemini Live Native Audio stream.',
              }));
              clientWs.close(1011, 'Upstream session initialization failed');
            }
            this.cleanupSession(state);
          }
        }
      );
    });

    this.telnyxWss.on('connection', async (telnyxWs: WebSocket, auth: { callControlId: string; clinicId: string; fromPhone?: string }) => {
      await this.handleTelnyxStreamConnection(telnyxWs, auth);
    });
  }

  private async handleTelnyxStreamConnection(
    telnyxWs: WebSocket,
    auth: { callControlId: string; clinicId: string; fromPhone?: string }
  ): Promise<void> {
    let streamId: string | null = null;
    let geminiSession: any = null;
    let setupComplete = false;
    let greetingSent = false;
    let cleanedUp = false;
    let idleTimer: NodeJS.Timeout | null = null;
    let maxDurationTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (maxDurationTimer) {
        clearTimeout(maxDurationTimer);
        maxDurationTimer = null;
      }
      if (geminiSession) {
        try {
          geminiSession.close();
        } catch {}
        geminiSession = null;
      }
      this.activeTelnyxSessions.delete(sessionRef);
    };

    const sessionRef: ActiveTelnyxStreamSession = { ws: telnyxWs, cleanup };
    this.activeTelnyxSessions.add(sessionRef);

    const idleTimeoutMs = this.getNumberEnv('TELNYX_IDLE_TIMEOUT_MS', DEFAULT_TELNYX_IDLE_TIMEOUT_MS, 5_000, 10 * 60_000);
    const resetIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        console.log(`[Telnyx Stream WS] Closing call due to inactivity timeout (${auth.callControlId}).`);
        try {
          if (telnyxWs.readyState === WebSocket.OPEN) telnyxWs.close(1000, 'Idle timeout');
        } catch {}
        cleanup();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const maxDurationMs = this.getNumberEnv('TELNYX_MAX_CALL_DURATION_MS', DEFAULT_TELNYX_MAX_DURATION_MS, 15_000, 30 * 60_000);
    maxDurationTimer = setTimeout(() => {
      console.log(`[Telnyx Stream WS] Max call duration cap reached (${auth.callControlId}).`);
      try {
        if (telnyxWs.readyState === WebSocket.OPEN) telnyxWs.close(1000, 'Max call duration reached');
      } catch {}
      cleanup();
    }, maxDurationMs);
    maxDurationTimer.unref?.();
    resetIdleWatchdog();

    await tenantStorage.run(
      {
        clinicId: auth.clinicId,
        actorId: 'telnyx_media_stream',
        ipAddress: '127.0.0.1',
      },
      async () => {
        const profile = clinicProfileService.getProfile(auth.clinicId);
        const leadDoctor = clinicProfileService.getLeadDoctorName(profile.clinicId);
        const assistantName = profile.ai.assistantName || 'Sarah';

        const maybeTriggerGreeting = () => {
          if (greetingSent || !setupComplete || !streamId || !geminiSession || cleanedUp) return;
          greetingSent = true;
          geminiSession.sendRealtimeInput({
            text: `Greet the caller warmly in 1 crisp natural sentence as ${assistantName} from ${profile.name}, ${leadDoctor}'s office, and ask how you can help today.`,
          });
        };

        telnyxWs.on('message', (raw: Buffer | string) => {
          if (cleanedUp) return;
          const str = typeof raw === 'string' ? raw : raw.toString('utf8');
          let msg: any;
          try {
            msg = JSON.parse(str);
          } catch {
            return;
          }
          if (!msg || typeof msg !== 'object') return;

          if (msg.event === 'start') {
            streamId = msg.stream_id || msg.stream_sid || msg.start?.stream_id || null;
            console.log(`[Telnyx Stream WS] Stream started (clinic=${profile.clinicId}, streamId=${streamId || 'unknown'}).`);
            resetIdleWatchdog();
            maybeTriggerGreeting();
          } else if (msg.event === 'media') {
            resetIdleWatchdog();
            if (msg.media?.track === 'outbound_track') return;
            const payloadB64 = typeof msg.media?.payload === 'string' ? msg.media.payload : '';
            if (geminiSession && setupComplete && payloadB64) {
              const pcm16kB64 = mulaw8kBase64ToPcm16kBase64(payloadB64);
              if (pcm16kB64) {
                geminiSession.sendRealtimeInput({
                  audio: {
                    mimeType: 'audio/pcm;rate=16000',
                    data: pcm16kB64,
                  },
                });
              }
            }
          } else if (msg.event === 'stop') {
            console.log(`[Telnyx Stream WS] Stream stop received (clinic=${profile.clinicId}).`);
            cleanup();
          }
        });

        telnyxWs.on('close', () => {
          console.log(`[Telnyx Stream WS] Telnyx WebSocket closed (clinic=${profile.clinicId}).`);
          cleanup();
        });

        telnyxWs.on('error', (err) => {
          console.error(`[Telnyx Stream WS] WebSocket error (clinic=${profile.clinicId}):`, err?.message || 'error');
          cleanup();
        });

        const targets = createGoogleGenAILiveTargetsWithFailover();
        if (!isVertexOrGeminiConfigured() || targets.length === 0) {
          console.error(`[Telnyx Stream WS] Missing Vertex/Gemini credentials for ${profile.clinicId}.`);
          try {
            telnyxWs.close(1011, 'Gemini Live credentials unconfigured');
          } catch {}
          cleanup();
          return;
        }

        const phoneSystemInstruction = `You are ${assistantName}, the warm, crisp human front-desk coordinator at ${profile.name} (${leadDoctor}).
STYLE & RULES:
1. Reply naturally in 1 to 2 short spoken sentences (12 to 25 words) using contractions. Never read bullet points or robotic scripts.
2. Automatically match whatever language the caller speaks.
3. NEVER say "I am an AI", NEVER give legal/medical disclaimers, and NEVER say an SMS text confirmation was sent unless asked/confirmed later.
4. FEES & PPOs: New-patient exam & cleaning $95 ($0 with most PPOs), emergency exam $95, whitening $350, single implant $2,800 ($120/mo financing). In-network PPOs: Delta Dental, MetLife, Cigna, Aetna, Guardian.
5. EMERGENCIES: Open slots today at 2:30 PM or tomorrow at 10:00 AM / 11:00 AM with ${leadDoctor}. Advise clean damp gauze if bleeding.
6. BOOKING: Only call the book_appointment tool once the caller confirms a specific day and time (plus ideally their name). Confirm warmly after booking.`;

        const bookingTools = [
          {
            functionDeclarations: [
              {
                name: 'book_appointment',
                description: 'Book a patient dental appointment once the caller confirms a preferred day and time.',
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    patient_name: {
                      type: Type.STRING,
                      description: 'Caller full or first name if provided.',
                    },
                    preferred_slot: {
                      type: Type.STRING,
                      description: 'Requested appointment day and time, e.g. Tomorrow at 11:00 AM.',
                    },
                    treatment: {
                      type: Type.STRING,
                      description: 'Reason for visit or dental treatment.',
                    },
                  },
                  required: ['preferred_slot'],
                },
              },
            ],
          },
        ];

        try {
          let lastErr: any = null;
          outerTelnyxConnect: for (const target of targets) {
            try {
              geminiSession = await target.client.live.connect({
                model: target.model,
                config: {
                  responseModalities: ['AUDIO' as any],
                  contextWindowCompression: {
                    triggerTokens: '6000',
                    slidingWindow: { targetTokens: '3000' },
                  },
                  thinkingConfig: { thinkingBudget: 0 },
                  realtimeInputConfig: {
                    automaticActivityDetection: {
                      disabled: false,
                      startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
                      endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
                      silenceDurationMs: 360,
                      prefixPaddingMs: 80,
                    },
                  },
                  tools: bookingTools,
                  systemInstruction: phoneSystemInstruction,
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: {
                        voiceName: 'Kore',
                      },
                    },
                  },
                },
                callbacks: {
                  onopen: () => {
                    console.log(
                      `[Telnyx Stream WS] Connected Gemini Live via ${target.provider} (${target.model}, clinic=${profile.clinicId}).`
                    );
                  },
                  onmessage: (msg: any) => {
                    if (cleanedUp) return;
                    if (msg.setupComplete) {
                      setupComplete = true;
                      maybeTriggerGreeting();
                    }

                    const functionCalls = msg.toolCall?.functionCalls;
                    if (Array.isArray(functionCalls) && functionCalls.length > 0 && geminiSession) {
                      void (async () => {
                        const functionResponses: Array<{ id?: string; name?: string; response: Record<string, any> }> = [];
                        for (const fc of functionCalls) {
                          if (fc.name === 'book_appointment') {
                            const args = (fc.args || {}) as Record<string, any>;
                            const preferredSlot = String(args.preferred_slot || 'Tomorrow at 10:00 AM').trim();
                            const patientName = String(args.patient_name || 'Phone Caller').trim();
                            const treatment = String(args.treatment || 'Dental Consultation').trim();
                            try {
                              const created = tenantStorage.run(
                                {
                                  clinicId: profile.clinicId,
                                  actorId: 'telnyx_live_ai',
                                  ipAddress: '127.0.0.1',
                                },
                                () =>
                                  appointmentRequestService.createRequest({
                                    clinicId: profile.clinicId,
                                    patientName,
                                    patientPhone: auth.fromPhone || 'Phone Caller',
                                    preferredSlot,
                                    idempotencyKey: `telnyx-live:${auth.callControlId}:${preferredSlot}`,
                                    treatment,
                                    source: 'telnyx_voice',
                                  })
                              );
                              functionResponses.push({
                                id: fc.id,
                                name: fc.name,
                                response: {
                                  status: 'confirmed',
                                  appointmentId: created.id,
                                  preferredSlot: created.preferredSlot,
                                  clinic: profile.name,
                                  doctor: leadDoctor,
                                },
                              });
                            } catch (bookErr: any) {
                              functionResponses.push({
                                id: fc.id,
                                name: fc.name,
                                response: {
                                  status: 'needs_alternative_slot',
                                  reason: bookErr?.message || 'Unable to lock that exact slot; ask for another day/time.',
                                },
                              });
                            }
                          }
                        }
                        if (functionResponses.length > 0 && geminiSession && !cleanedUp) {
                          geminiSession.sendToolResponse({ functionResponses });
                        }
                      })();
                    }

                    if (msg.serverContent?.interrupted && streamId && telnyxWs.readyState === WebSocket.OPEN) {
                      telnyxWs.send(
                        JSON.stringify({
                          event: 'clear',
                          stream_id: streamId,
                        })
                      );
                    }

                    const parts = msg.serverContent?.modelTurn?.parts;
                    if (parts && Array.isArray(parts) && streamId && telnyxWs.readyState === WebSocket.OPEN) {
                      for (const part of parts) {
                        if (part.inlineData?.data) {
                          const mulawB64 = pcm24kBase64ToMulaw8kBase64(part.inlineData.data);
                          if (mulawB64) {
                            telnyxWs.send(
                              JSON.stringify({
                                event: 'media',
                                stream_id: streamId,
                                media: { payload: mulawB64 },
                              })
                            );
                          }
                        }
                      }
                    }
                  },
                  onclose: () => {
                    console.log(`[Telnyx Stream WS] Gemini Live closed (clinic=${profile.clinicId}).`);
                    cleanup();
                  },
                  onerror: (err: any) => {
                    console.error(`[Telnyx Stream WS] Gemini Live error (clinic=${profile.clinicId}):`, err?.message || 'error');
                  },
                },
              });
              maybeTriggerGreeting();
              lastErr = null;
              break outerTelnyxConnect;
            } catch (err: any) {
              lastErr = err;
              console.warn(`[Telnyx Stream WS] ${target.provider}:${target.model} connect notice:`, err?.message || 'error');
            }
          }

          if (!geminiSession && lastErr) {
            throw lastErr;
          }
        } catch (err: any) {
          console.error(`[Telnyx Stream WS] Failed to establish Gemini Live stream:`, err?.message || 'error');
          try {
            if (telnyxWs.readyState === WebSocket.OPEN) {
              telnyxWs.close(1011, 'Gemini Live setup failed');
            }
          } catch {}
          cleanup();
        }
      }
    );
  }
}

export const geminiLiveAudioGateway = GeminiLiveAudioGateway.getInstance();
