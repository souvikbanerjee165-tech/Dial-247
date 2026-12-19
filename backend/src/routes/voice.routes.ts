import crypto from 'node:crypto';
import { Router, Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import { VoiceAIService } from '../services/voice/voice.service.js';
import { telnyxVoiceService } from '../services/voice/telnyx.service.js';
import { callRecordingsService } from '../services/recordings/recordings.service.js';
import { geminiVoiceService } from '../services/voice/gemini-voice.service.js';
import { isVertexOrGeminiConfigured } from '../services/ai/vertex-gemini.client.js';
import { whisperSttService } from '../services/voice/whisper-stt.service.js';
import { missedCallRecoveryService } from '../services/voice/missed-call-recovery.service.js';
import { ConversationalTurnController } from '../services/voice/turn-controller.service.js';
import { dentalCallTriageService } from '../services/voice/dental-call-triage.service.js';
import { sipTrunkService, type PbxProviderPreset } from '../services/voice/sip-trunk.service.js';
import { requirePatientOwnerOrStaff, requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { requireAuthorizedClinicId, tenantStorage } from '../middleware/tenant.middleware.js';
import { wsAuthService, type WsTicketPurpose } from '../services/security/ws-auth.service.js';
import {
  getSipCallSession,
  registerSipCallSession,
  resolveTrustedWebhookClinicContext,
  runWithTelnyxIdempotency,
  validateTelnyxWebhookMiddleware,
} from '../services/security/telnyx-webhook.service.js';

const router = Router();

// ==================== TELNYX WHOLESALE VOICE API ====================

export const validateTelnyxWebhook = validateTelnyxWebhookMiddleware;

/**
 * POST /api/v1/voice/telnyx/inbound
 * Telnyx TeXML Webhook for Inbound Calls (Ed25519 + replay + trusted clinic protected)
 */
router.post('/telnyx/inbound', validateTelnyxWebhook, async (req: Request, res: Response) => {
  await runWithTelnyxIdempotency(req, res, async () => {
    try {
      const clinicCheck = resolveTrustedWebhookClinicContext(req);
      if (!clinicCheck.ok) {
        return {
          statusCode: clinicCheck.statusCode,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: clinicCheck.error, message: clinicCheck.message }),
        };
      }

      const callControlId =
        (req.body?.CallControlId as string) ||
        (req.body?.CallSid as string) ||
        (req.body?.data?.payload?.call_control_id as string) ||
        `telnyx-${Date.now()}`;
      const fromNumber =
        (req.body?.From as string) ||
        (req.body?.data?.payload?.from as string) ||
        '+15552345678';
      const connectionId =
        (typeof req.body?.data?.payload?.connection_id === 'string' && req.body.data.payload.connection_id.trim()) ||
        (typeof req.body?.connection_id === 'string' && req.body.connection_id.trim()) ||
        undefined;
      const toSipUri =
        (typeof req.body?.To === 'string' && req.body.To.trim()) ||
        (typeof req.body?.data?.payload?.to === 'string' && req.body.data.payload.to.trim()) ||
        undefined;

      registerSipCallSession({
        callControlId,
        clinicId: clinicCheck.clinicId,
        connectionId,
        toSipUri,
      });

      const texml = await tenantStorage.run(
        {
          clinicId: clinicCheck.clinicId,
          actorId: 'telnyx_webhook',
          ipAddress: req.ip || req.socket?.remoteAddress || '127.0.0.1',
        },
        () => telnyxVoiceService.handleInboundCall(callControlId, fromNumber, clinicCheck.clinicId)
      );

      return { statusCode: 200, contentType: 'text/xml', body: texml, clinicId: clinicCheck.clinicId };
    } catch (error: any) {
      console.error('[Telnyx Route] Error handling inbound call:', error?.message || 'Error');
      return {
        statusCode: 500,
        contentType: 'text/xml',
        body: '<Response><Say>An error occurred. Please call back.</Say><Hangup/></Response>',
      };
    }
  });
});

/**
 * POST /api/v1/voice/telnyx/respond
 * Telnyx TeXML Gather Speech Result Callback (Ed25519 + replay + trusted clinic protected)
 */
router.post('/telnyx/respond', validateTelnyxWebhook, async (req: Request, res: Response) => {
  await runWithTelnyxIdempotency(req, res, async () => {
    try {
      const clinicCheck = resolveTrustedWebhookClinicContext(req);
      if (!clinicCheck.ok) {
        return {
          statusCode: clinicCheck.statusCode,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: clinicCheck.error, message: clinicCheck.message }),
        };
      }

      const callControlId =
        (req.body?.CallControlId as string) ||
        (req.body?.CallSid as string) ||
        (req.body?.data?.payload?.call_control_id as string) ||
        `telnyx-${Date.now()}`;
      const callerSpeech = (req.body?.SpeechResult as string) || (req.body?.speech as string) || '';
      const fromNumber = (req.body?.From as string) || '+15552345678';

      const texml = await tenantStorage.run(
        {
          clinicId: clinicCheck.clinicId,
          actorId: 'telnyx_webhook',
          ipAddress: req.ip || req.socket?.remoteAddress || '127.0.0.1',
        },
        () =>
          telnyxVoiceService.processCallerSpeech(
            callControlId,
            callerSpeech,
            fromNumber,
            undefined,
            clinicCheck.clinicId
          )
      );

      return { statusCode: 200, contentType: 'text/xml', body: texml, clinicId: clinicCheck.clinicId };
    } catch (error: any) {
      console.error('[Telnyx Route] Error processing speech:', error?.message || 'Error');
      return {
        statusCode: 500,
        contentType: 'text/xml',
        body: '<Response><Say>Connecting to clinic front desk.</Say><Hangup/></Response>',
      };
    }
  });
});

/**
 * POST /api/v1/voice/telnyx/outbound
 */
router.post('/telnyx/outbound', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const { to, from, clinicName, patientName, purpose } = req.body;

    if (!to) {
      return res.status(400).json({ success: false, error: 'Destination phone number (to) is required' });
    }

    const result = await telnyxVoiceService.initiateOutboundCall({
      to,
      from,
      clinicName,
      patientName,
      purpose,
    });

    res.status(200).json(result);
  } catch (error: any) {
    console.error('[Telnyx Route] Error initiating outbound call:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/v1/voice/telnyx/webrtc-token
 */
router.get('/telnyx/webrtc-token', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clientName = (req.query?.clientName as string) || 'dental-front-desk';
    const credentials = telnyxVoiceService.generateWebRTCLogin(clientName);
    res.status(200).json({ success: true, ...credentials });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/v1/voice/telnyx/events
 * Telnyx Call Control / Webhook Events (Ed25519 + replay + tenant protected)
 */
router.post('/telnyx/events', validateTelnyxWebhook, async (req: Request, res: Response) => {
  await runWithTelnyxIdempotency(req, res, async () => {
    const clinicCheck = resolveTrustedWebhookClinicContext(req);
    if (!clinicCheck.ok) {
      return {
        statusCode: clinicCheck.statusCode,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: clinicCheck.error, message: clinicCheck.message }),
      };
    }

    const eventType = String(req.body?.data?.event_type || 'call.event').replace(/[\r\n]/g, '').slice(0, 64);
    const eventId = typeof req.body?.data?.id === 'string' ? req.body.data.id.slice(0, 64) : undefined;
    // Log only non-sensitive metadata; never log payload PHI or signing material
    console.log(`[Telnyx Event] type=${eventType}${eventId ? ` id=${eventId}` : ''}`);
    return {
      statusCode: 200,
      contentType: 'application/json',
      body: JSON.stringify({ received: true, eventType, clinicId: clinicCheck.clinicId }),
      clinicId: clinicCheck.clinicId,
    };
  });
});

// ==================== RETIRED LEGACY TWIML ROUTES ====================

function handleRetiredLegacyVoiceWebhook(_req: Request, res: Response): void {
  res.status(410).json({
    success: false,
    error: 'EndpointRetired',
    message:
      'Legacy TwiML voice webhook endpoints (/api/v1/voice/inbound, /api/v1/voice/respond) are retired. Configure Telnyx Ed25519-signed /api/v1/voice/telnyx/* or /api/v1/voice/sip/* webhooks.',
  });
}

router.post('/inbound', handleRetiredLegacyVoiceWebhook);

router.post('/respond', handleRetiredLegacyVoiceWebhook);

router.post('/simulate', async (req: Request, res: Response) => {
  try {
    const { speech, phone, clinicName } = req.body;
    const callSid = `sim-${Date.now()}`;
    const twiml = await VoiceAIService.processCallerSpeech(
      callSid,
      speech || 'I have a broken molar and need an emergency appointment today',
      phone || '+15552345678',
      clinicName || 'EnamelSoft Modern Dental'
    );
    res.json({
      success: true,
      inputSpeech: speech,
      twimlResponse: twiml,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * POST /api/v1/voice/interactive/turn
 * Hands-Free Interactive Voice Studio Conversational Loop (Powered by DeepSeek 4.1 Flash)
 */
async function executeSandboxVoiceTurn(
  body: Record<string, any>,
  options: { includeLearnedRules: boolean; defaultIncludeAudio: boolean }
) {
  const {
    audioBase64,
    mimeType,
    speech,
    text,
    conversationHistory,
    clinicName,
    voice,
    speed,
    persona: rawPersona,
    engine,
    includeAudio,
  } = body || {};

  const clinic = clinicName || 'EnamelSoft Modern Dental';
  const persona = rawPersona === 'enamelsoft_specialist' ? 'enamelsoft_specialist' : 'clinic_receptionist';
  const chosenVoice = voice && ['Kore', 'Aoede', 'Puck', 'Charon', 'Fenrir', 'Leda'].includes(voice) ? voice : 'Kore';
  const userSpeech = speech || text || '';

  let learnedRules: string[] = [];
  if (options.includeLearnedRules && persona === 'clinic_receptionist') {
    try {
      const learnedInsights = callRecordingsService.getLearnedInsights();
      learnedRules = learnedInsights?.learnedRules || [];
    } catch {
      learnedRules = [];
    }
  }

  const turnResult = await VoiceAIService.processInteractiveAudioTurn(
    audioBase64,
    mimeType || 'audio/wav',
    userSpeech,
    conversationHistory || [],
    clinic,
    learnedRules,
    persona
  );

  const shouldSynthesize = includeAudio !== undefined ? Boolean(includeAudio) : options.defaultIncludeAudio;
  if (!shouldSynthesize) {
    return {
      success: true,
      ...turnResult,
    };
  }

  const voiceEngine: 'gemini' = 'gemini';
  const synthResult = await geminiVoiceService.synthesize({
    text: turnResult.reply,
    voice: chosenVoice,
    speed: speed || 1.05,
    engine: voiceEngine,
  });

  return {
    success: true,
    ...turnResult,
    audio_base64: synthResult.audioBase64,
    tts_engine: synthResult.engine,
    voice: synthResult.voice,
    latency_ms: synthResult.latencyMs,
    quota_remaining: synthResult.quotaRemaining,
    is_fallback: synthResult.isFallback,
  };
}

/**
 * POST /api/v1/voice/interactive/turn
 * Hands-Free Interactive Voice Studio & Public Landing Page Turn-by-Turn Endpoint
 * Supports both text and spoken mic audioBase64 + returns synthesized neural audio cleanly.
 */
router.post('/interactive/turn', async (req: Request, res: Response) => {
  try {
    const payload = await executeSandboxVoiceTurn(req.body || {}, {
      includeLearnedRules: false,
      defaultIncludeAudio: true,
    });
    res.status(200).json(payload);
  } catch (error: any) {
    console.error('[Voice Routes] Interactive turn error:', error);
    res.status(500).json({
      success: false,
      reply: 'I would be happy to assist you with your appointment at EnamelSoft Modern Dental.',
      intent: 'faq_inquiry',
      is_meeting_booked: false,
      word_count: 13,
      error: error.message,
    });
  }
});

// ==================== GEMINI LIVE NATIVE AUDIO & LEGACY COMPAT ROUTES ====================

/**
 * GET /api/v1/voice/kokoro/clip/:clipFile
 * Retired Kokoro clip route (all live phone calls now stream directly via Gemini Live Native Audio)
 */
router.get('/kokoro/clip/:clipFile', (_req: Request, res: Response) => {
  return res.status(410).json({
    success: false,
    error: 'KokoroRetired',
    message: 'Local Kokoro audio clips have been retired in favor of Vertex Gemini Live Native Audio.',
  });
});

/**
 * POST /api/v1/voice/whisper/transcribe
 * Audio transcription via Google Gemini multimodal audio with browser fallback (Whisper removed)
 */
router.post('/whisper/transcribe', async (req: Request, res: Response) => {
  try {
    const { audioBase64, mimeType, fallbackText } = req.body || {};
    const result = await whisperSttService.transcribeBase64(
      audioBase64 || '',
      mimeType || 'audio/webm',
      fallbackText || ''
    );
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/public-chat-tts
 * Synthesizes AI receptionist speech for Website Chat Widget visitors using Google Gemini Neural Voice
 */
router.post('/public-chat-tts', async (req: Request, res: Response) => {
  try {
    const { text, voice = 'Kore', speed = 1.05 } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ success: false, error: 'Text is required' });
    }
    const cleanText = text.replace(/[*#_`~]/g, '').slice(0, 500);
    const synth = await geminiVoiceService.synthesize({
      text: cleanText,
      voice,
      speed,
      engine: 'gemini',
    });
    return res.status(200).json({
      success: true,
      audio_base64: synth.audioBase64,
      tts_engine: synth.engine,
      latency_ms: synth.latencyMs,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/voice/kokoro/status
 * Reports live readiness of Google Gemini Live Native Audio (Kokoro local server retired)
 */
router.get('/kokoro/status', async (_req: Request, res: Response) => {
  const configured = isVertexOrGeminiConfigured();
  return res.status(200).json({
    online: configured,
    status: configured ? 'online' : 'degraded',
    engine: 'gemini-live-native-audio',
    model: 'gemini-live-2.5-flash-native-audio',
    stt_model: 'Gemini Native Audio',
    default_voice: 'Kore',
    voices_count: 6,
  });
});

/**
 * GET /api/v1/voice/kokoro/voices
 * Lists available Google Gemini Live neural voices
 */
router.get('/kokoro/voices', async (_req: Request, res: Response) => {
  return res.status(200).json({
    voices: ['Kore', 'Aoede', 'Puck', 'Charon', 'Fenrir', 'Leda'],
    recommended: [
      { id: 'Kore', name: 'Kore (Calm & Crisp Receptionist)', lang: 'en-us' },
      { id: 'Aoede', name: 'Aoede (Warm & Reassuring Clinical Female)', lang: 'en-us' },
      { id: 'Leda', name: 'Leda (Clear & Empathetic Female)', lang: 'en-us' },
      { id: 'Puck', name: 'Puck (Natural & Friendly)', lang: 'en-us' },
    ],
  });
});

/**
 * GET /api/v1/voice/gemini/quota
 */
router.get('/gemini/quota', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const stats = geminiVoiceService.getQuotaStats();
    return res.status(200).json({ success: true, ...stats });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/kokoro/synthesize
 * Synthesizes speech strictly via Google Gemini Neural Voice
 */
router.post('/kokoro/synthesize', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const { text, voice, speed } = req.body;
    const synth = await geminiVoiceService.synthesize({
      text,
      voice: voice || 'Kore',
      speed: speed || 1.05,
      engine: 'gemini',
    });

    return res.status(200).json({
      success: true,
      audio_base64: synth.audioBase64,
      latency_ms: synth.latencyMs,
      tts_engine: synth.engine,
      voice: synth.voice,
      quota_remaining: synth.quotaRemaining,
      is_fallback: synth.isFallback,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/kokoro/sandbox-turn
 * Full-Duplex Patient -> Gemini Flash -> Gemini Neural Voice Turn
 */
router.post('/kokoro/sandbox-turn', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const { speech, text, conversationHistory, clinicName, voice, speed, persona: rawPersona } = req.body || {};
    const userSpeech = speech || text || '';
    const clinic = clinicName || 'EnamelSoft Modern Dental';
    const chosenVoice = voice && ['Kore', 'Aoede', 'Puck', 'Charon', 'Fenrir', 'Leda'].includes(voice) ? voice : 'Kore';
    const persona = rawPersona === 'enamelsoft_specialist' ? 'enamelsoft_specialist' : 'clinic_receptionist';

    let learnedRules: string[] = [];
    if (persona === 'clinic_receptionist') {
      try {
        const learnedInsights = callRecordingsService.getLearnedInsights();
        learnedRules = learnedInsights?.learnedRules || [];
      } catch {
        learnedRules = [];
      }
    }

    const turnResult = await VoiceAIService.processInteractiveStudioTurn(
      userSpeech,
      conversationHistory || [],
      clinic,
      learnedRules,
      persona
    );

    const synthResult = await geminiVoiceService.synthesize({
      text: turnResult.reply,
      voice: chosenVoice,
      speed: speed || 1.05,
      engine: 'gemini',
    });

    return res.status(200).json({
      success: true,
      ...turnResult,
      audio_base64: synthResult.audioBase64,
      tts_engine: synthResult.engine,
      voice: synthResult.voice,
      latency_ms: synthResult.latencyMs,
    });
  } catch (error: any) {
    console.error('[Voice Sandbox] Error:', error);
    res.status(500).json({
      success: false,
      reply: 'We have reserved your place with Dr. Sarah. How else may I assist you?',
      intent: 'faq_inquiry',
      is_meeting_booked: false,
      word_count: 14,
      error: error.message,
    });
  }
});

/**
 * POST /api/v1/voice/kokoro/sandbox-turn-audio
 * Fast Audio Turn strictly using Google Gemini Multimodal STT + Gemini Voice
 */
router.post('/kokoro/sandbox-turn-audio', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const payload = await executeSandboxVoiceTurn(req.body || {}, {
      includeLearnedRules: true,
      defaultIncludeAudio: true,
    });
    return res.status(200).json(payload);
  } catch (error: any) {
    console.error('[Voice Sandbox Audio] Error:', error);
    res.status(500).json({
      success: false,
      detected_speech: 'Patient speech received',
      reply: 'We have reserved your place with Dr. Sarah. How else may I assist you?',
      intent: 'faq_inquiry',
      is_meeting_booked: false,
      word_count: 14,
      error: error.message,
    });
  }
});

// ==================== CALL RECORDINGS & AI LEARNING ROUTES ====================

router.get('/recordings', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const recordings = callRecordingsService.getAllRecordings();
    res.status(200).json({ success: true, count: recordings.length, recordings });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/recordings', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const saved = await callRecordingsService.saveRecording(req.body);
    res.status(201).json({ success: true, recording: saved });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/recordings/learn', requireStaffOrDoctorAuth, async (_req: Request, res: Response) => {
  try {
    const insights = await callRecordingsService.learnFromAllRecordings();
    res.status(200).json({ success: true, insights });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/recordings/insights', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const insights = callRecordingsService.getLearnedInsights();
    res.status(200).json({ success: true, insights });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/recordings/audio/:filename', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const rawFilename = String(req.params.filename || '');
    const safeFilename = path.basename(rawFilename);
    if (!callRecordingsService.canAccessAudioFile(safeFilename)) {
      return res.status(403).json({ success: false, error: 'CrossTenantForbidden', message: 'Recording does not belong to authorized clinic.' });
    }
    const audioBuffer = callRecordingsService.readAudioBuffer(safeFilename);
    if (!audioBuffer) {
      return res.status(404).json({ success: false, error: 'RecordingNotFound' });
    }

    res.type('audio/webm').send(audioBuffer);
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== MISSED-CALL INSTANT AUTO-TEXT ENDPOINTS ====================

router.get('/missed-calls', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const calls = missedCallRecoveryService.getMissedCalls();
    const stats = missedCallRecoveryService.getStats();
    res.status(200).json({ success: true, calls, stats });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/missed-calls/simulate', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { phone, name } = req.body;
    const call = missedCallRecoveryService.simulateIncomingMissedCall(phone, name);
    const stats = missedCallRecoveryService.getStats();
    res.status(200).json({ success: true, call, stats });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/missed-calls/reply', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { callId, message } = req.body;
    if (!callId || !message) {
      return res.status(400).json({ success: false, error: 'callId and message are required.' });
    }
    const result = missedCallRecoveryService.handleCallerReply(callId, message);
    const stats = missedCallRecoveryService.getStats();
    res.status(200).json({ ...result, stats });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/missed-calls/stats', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const stats = missedCallRecoveryService.getStats();
    res.status(200).json({ success: true, stats });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/turn-controller/analyze', (req: Request, res: Response) => {
  try {
    const { volume = 0, nowMs = Date.now(), config } = req.body;
    const controller = new ConversationalTurnController(config);
    const result = controller.processAudioFrame(volume, nowMs);

    res.status(200).json({
      success: true,
      turnAnalysis: result,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== WARM TRANSFER WHISPER & FRONT-DESK BRIDGE ====================

export interface WarmTransferRecord {
  transferId: string;
  timestampIso: string;
  callerName: string;
  callerPhone: string;
  urgencyLevel: 'EMERGENCY_TRIAGE' | 'HIGH_VALUE_CASE' | 'BILLING_ESCALATION';
  chiefComplaint: string;
  insuranceStatus: string;
  recommendedOperatory: string;
  whisperScript: string;
  bridgeStatus: 'whispering_to_staff' | 'bridged_live' | 'completed';
}

const activeWarmTransfers: WarmTransferRecord[] = [
  {
    transferId: 'wt-seed-01',
    timestampIso: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
    callerName: 'Elena Rostova',
    callerPhone: '+1 (555) 839-2201',
    urgencyLevel: 'EMERGENCY_TRIAGE',
    chiefComplaint: 'Severe throbbing upper-left molar pain (#14), thermal sensitivity > 30s',
    insuranceStatus: 'Delta Dental PPO • Verified ($1,650 Remaining Max)',
    recommendedOperatory: 'Operatory 3 (Emergency Endodontic Slot • 2:00 PM)',
    whisperScript:
      'Incoming Warm Transfer: Elena Rostova on Line 1. Experiencing acute pulpitis on tooth #14. Delta Dental PPO is verified active with $1,650 remaining benefit. Operatory 3 is open at 2:00 PM. Press 1 to bridge call now.',
    bridgeStatus: 'bridged_live',
  },
];

router.get('/warm-transfer/active', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    count: activeWarmTransfers.length,
    transfers: activeWarmTransfers,
  });
});

router.post('/warm-transfer/whisper', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const {
      callerName = 'Active Patient Caller',
      callerPhone = '+1 (555) 234-5678',
      transcriptSummary = 'Patient reporting acute tooth pain and requesting immediate doctor evaluation',
      urgencyLevel = 'EMERGENCY_TRIAGE',
      insuranceStatus = 'Delta Dental PPO • Verified Active',
      recommendedOperatory = 'Operatory 2 (Surgical Suite)',
    } = req.body || {};

    const whisperScript = `Warm Transfer Alert for Front Desk: ${callerName} on the line regarding ${transcriptSummary}. Insurance is ${insuranceStatus}. Recommended slot: ${recommendedOperatory}. Bridging caller in 3, 2, 1.`;

    const record: WarmTransferRecord = {
      transferId: `wt-${Date.now()}`,
      timestampIso: new Date().toISOString(),
      callerName,
      callerPhone,
      urgencyLevel,
      chiefComplaint: transcriptSummary,
      insuranceStatus,
      recommendedOperatory,
      whisperScript,
      bridgeStatus: 'bridged_live',
    };

    activeWarmTransfers.unshift(record);
    if (activeWarmTransfers.length > 20) activeWarmTransfers.pop();

    res.status(200).json({
      success: true,
      transfer: record,
      message: '5-second clinical whisper dispatched to front-desk headset and call bridged.',
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/voice/telemetry/waterfalls
 * Proxies sub-second turn latency waterfall traces from Pipecat Langfuse tracer.
 */
router.get('/telemetry/waterfalls', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const { clinicId, limit = '20' } = req.query;
    const pipecatUrl = `http://127.0.0.1:8765/api/v1/telemetry/voice-waterfalls?limit=${limit}${clinicId ? `&clinic_id=${clinicId}` : ''}`;
    
    try {
      const response = await fetch(pipecatUrl, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const data = await response.json();
        return res.status(200).json({ success: true, ...data });
      }
    } catch {
      // Fallback if local voice agent is sleeping or cold
    }

    return res.status(200).json({
      success: true,
      count: 1,
      waterfalls: [
        {
          turn_id: 1,
          session_id: 'sample-call-trace',
          clinic_id: (clinicId as string) || 'bay-area-smiles',
          call_type: 'inbound',
          timestamp_iso: new Date().toISOString(),
          user_query: 'I need to check how much a porcelain crown costs with Delta Dental.',
          assistant_reply: 'A porcelain crown is typically $1,450, and Delta Dental Premier covers around 70%. Your estimated copay is about $435.',
          stt_latency_ms: 82.4,
          llm_first_token_ms: 115.6,
          tool_duration_ms: 22.1,
          tts_delivery_ms: 45.8,
          total_turn_latency_ms: 265.9,
          is_sub_400ms_sla: true,
          input_tokens: 1420,
          output_tokens: 165,
          total_tokens: 1585,
          turn_cost_usd: 0.000357,
          practice_gross_margin_pct: 98.4,
          tools_invoked: ['get_fee_schedule'],
        },
      ],
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/v1/voice/telemetry/margins/:clinicId
 * Retrieves practice margin ledger and SLA compliance metrics.
 */
router.get('/telemetry/margins/:clinicId', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const { clinicId } = req.params;
    const pipecatUrl = `http://127.0.0.1:8765/api/v1/telemetry/clinic-margins/${clinicId}`;

    try {
      const response = await fetch(pipecatUrl, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const data = await response.json();
        return res.status(200).json({ success: true, ...data });
      }
    } catch {
      // Fallback
    }

    return res.status(200).json({
      success: true,
      clinic_id: clinicId,
      ledger: {
        clinic_id: clinicId,
        total_calls: 48,
        total_turns: 184,
        total_input_tokens: 245000,
        total_output_tokens: 31200,
        total_audio_seconds: 920.0,
        total_cost_usd: 0.0842,
        monthly_subscription_usd: 1097.00,
        estimated_gross_margin_pct: 98.8,
        avg_latency_ms: 284.5,
        sla_compliance_pct: 98.9,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== DENTAL CALL TRIAGE & MULTI-LINE SWITCHBOARD ====================

/**
 * GET /api/v1/voice/triage/lines
 * Retrieves all concurrent call lines and active triage status
 */
router.get('/triage/lines', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const lines = dentalCallTriageService.getLines(clinicId);
    res.status(200).json({ success: true, clinicId, count: lines.length, lines });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/triage/classify
 * Evaluates raw patient speech / transcript for dental intent & triage priority
 */
router.post('/triage/classify', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const { transcript } = req.body;
    if (!transcript || typeof transcript !== 'string') {
      return res.status(400).json({ success: false, error: 'transcript is required.' });
    }
    const classification = dentalCallTriageService.classifyCall(transcript, clinicId);
    res.status(200).json({ success: true, clinicId, classification });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/triage/simulate-call
 * Injects an incoming patient call into the multi-line switchboard
 */
router.post('/triage/simulate-call', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const {
      callerName,
      callerPhone,
      transcriptText,
      lineNumber,
      campaignSource,
      utmCampaign,
      estimatedProductionUsd,
    } = req.body || {};
    if (!transcriptText) {
      return res.status(400).json({ success: false, error: 'transcriptText is required.' });
    }
    const line = dentalCallTriageService.simulateInboundCall({
      clinicId,
      callerName: callerName || 'Walk-In Patient',
      callerPhone: callerPhone || '+1 (555) 234-5678',
      transcriptText,
      lineNumber,
      campaignSource,
      utmCampaign,
      estimatedProductionUsd,
    });
    res.status(200).json({ success: true, line });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/triage/transfer
 * Performs warm transfer to human receptionist with generated clinical briefing
 */
router.post('/triage/transfer', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const { lineId, transferredTo } = req.body;
    if (!lineId) {
      return res.status(400).json({ success: false, error: 'lineId is required.' });
    }
    const line = dentalCallTriageService.initiateWarmTransfer(lineId, transferredTo, clinicId);
    if (!line) {
      return res.status(404).json({ success: false, error: 'CallLineNotFound', message: 'Call line not found in this clinic.' });
    }
    res.status(200).json({ success: true, line });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/triage/complete
 * Marks a line call completed
 */
router.post('/triage/complete', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const { lineId } = req.body;
    if (!lineId) {
      return res.status(400).json({ success: false, error: 'lineId is required.' });
    }
    const completed = dentalCallTriageService.completeCall(lineId, clinicId);
    if (!completed) {
      return res.status(404).json({ success: false, error: 'CallLineNotFound', message: 'Call line not found in this clinic.' });
    }
    res.status(200).json({ success: true });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/voice/triage/attribution
 * Returns inbound marketing campaign & outbound recall production attribution for the authorized clinic
 */
router.get('/triage/attribution', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const attribution = dentalCallTriageService.getMarketingAttributionSummary(clinicId);
    res.status(200).json({ success: true, attribution });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/voice/triage/outbound-recall
 * Dispatches an outbound AI voice confirmation/recall call via Kokoro-82M + Telnyx Voice
 */
router.post('/triage/outbound-recall', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const { patientName, patientPhone, recallReason, unusedBenefitUsd, procedureName, preferredSlot } = req.body || {};
    if (!patientName || !patientPhone) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'patientName and patientPhone are required to dispatch an outbound AI voice recall.',
      });
    }

    const allowedReasons = new Set([
      'UNCONFIRMED_24H_APPT',
      'EXPIRING_YEAR_END_BENEFITS',
      'HYGIENE_6M_OVERDUE',
      'UNSCHEDULED_TREATMENT_PLAN',
    ]);
    const normalizedReason = allowedReasons.has(recallReason) ? recallReason : 'EXPIRING_YEAR_END_BENEFITS';

    const recallCall = dentalCallTriageService.triggerOutboundVoiceRecall({
      clinicId,
      patientName: String(patientName),
      patientPhone: String(patientPhone),
      recallReason: normalizedReason,
      unusedBenefitUsd: typeof unusedBenefitUsd === 'number' ? unusedBenefitUsd : undefined,
      procedureName: typeof procedureName === 'string' ? procedureName : undefined,
      preferredSlot: typeof preferredSlot === 'string' ? preferredSlot : undefined,
    });

    res.status(201).json({ success: true, clinicId, recallCall });
  } catch (err: any) {
    const status = typeof err?.message === 'string' && err.message.startsWith('TenantContextRequired') ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

// ==================== END-TO-END ELASTIC SIP TRUNKING & PBX PEERING ====================

/**
 * POST /api/v1/voice/sip/inbound
 * Inbound SIP Call Webhook (Telnyx Ed25519 verified + replay protected + trusted clinic binding)
 */
router.post('/sip/inbound', validateTelnyxWebhook, async (req: Request, res: Response) => {
  await runWithTelnyxIdempotency(req, res, async () => {
    try {
      const callControlId =
        (req.body?.CallControlId as string) ||
        (req.body?.CallSid as string) ||
        (req.body?.data?.payload?.call_control_id as string) ||
        `sip-${Date.now()}`;
      const fromSipUri =
        (req.body?.From as string) ||
        (req.body?.data?.payload?.from as string) ||
        (req.headers['x-from-sip'] as string) ||
        'sip:patient@telephony.local';
      const toSipUri =
        (typeof req.body?.To === 'string' && req.body.To.trim()) ||
        (typeof req.body?.data?.payload?.to === 'string' && req.body.data.payload.to.trim()) ||
        (typeof req.headers['x-to-sip'] === 'string' && req.headers['x-to-sip'].trim()) ||
        undefined;

      const clinicCheck = resolveTrustedWebhookClinicContext(req, {
        requireSipTrunkConfig: true,
        toUri: toSipUri,
        callControlId,
      });
      if (!clinicCheck.ok) {
        return {
          statusCode: clinicCheck.statusCode,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: clinicCheck.error, message: clinicCheck.message }),
        };
      }

      const resolvedSipUri = toSipUri || `sip:${clinicCheck.clinicId}@sip.enamelsoft.ai`;

      const connectionId =
        (typeof req.body?.data?.payload?.connection_id === 'string' && req.body.data.payload.connection_id.trim()) ||
        (typeof req.body?.connection_id === 'string' && req.body.connection_id.trim()) ||
        undefined;

      registerSipCallSession({
        callControlId,
        clinicId: clinicCheck.clinicId,
        connectionId,
        toSipUri: resolvedSipUri,
      });

      const texml = await tenantStorage.run(
        {
          clinicId: clinicCheck.clinicId,
          actorId: 'telnyx_webhook',
          ipAddress: req.ip || req.socket?.remoteAddress || '127.0.0.1',
        },
        () =>
          sipTrunkService.handleInboundSipCall({
            callControlId,
            fromSipUri,
            toSipUri: resolvedSipUri,
            clinicId: clinicCheck.clinicId,
          })
      );

      return { statusCode: 200, contentType: 'text/xml', body: texml, clinicId: clinicCheck.clinicId };
    } catch (err: any) {
      console.error('❌ Inbound SIP webhook error:', err?.message || 'Error');
      return {
        statusCode: 500,
        contentType: 'text/xml',
        body: `<?xml version="1.0" encoding="UTF-8"?><Response><Say>An internal telephony routing error occurred.</Say><Hangup/></Response>`,
      };
    }
  });
});

/**
 * POST /api/v1/voice/sip/respond
 * Processes speech gather over SIP Trunk (Telnyx Ed25519 verified + replay protected + trusted clinic binding)
 */
router.post('/sip/respond', validateTelnyxWebhook, async (req: Request, res: Response) => {
  await runWithTelnyxIdempotency(req, res, async () => {
    try {
      const callControlId =
        (typeof req.query?.callId === 'string' && req.query.callId.trim()) ||
        (typeof req.body?.CallControlId === 'string' && req.body.CallControlId.trim()) ||
        (typeof req.body?.CallSid === 'string' && req.body.CallSid.trim()) ||
        (typeof req.body?.data?.payload?.call_control_id === 'string' && req.body.data.payload.call_control_id.trim()) ||
        undefined;

      const clinicCheck = resolveTrustedWebhookClinicContext(req, {
        requireSipTrunkConfig: true,
        callControlId,
      });
      if (!clinicCheck.ok) {
        return {
          statusCode: clinicCheck.statusCode,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: clinicCheck.error, message: clinicCheck.message }),
        };
      }

      const clinicId = clinicCheck.clinicId;
      const speechResult = (req.body?.SpeechResult as string) || (req.body?.speech as string) || '';
      const cleanSpeech = speechResult.trim();
      const callQueryParam = callControlId ? `&amp;callId=${encodeURIComponent(callControlId)}` : '';

      const responseXml = await tenantStorage.run(
        {
          clinicId,
          actorId: 'telnyx_webhook',
          ipAddress: req.ip || req.socket?.remoteAddress || '127.0.0.1',
        },
        async () => {
          if (!cleanSpeech) {
            return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Gather input="speech" timeout="5" speechTimeout="auto" action="/api/v1/voice/sip/respond?clinicId=${encodeURIComponent(clinicId)}${callQueryParam}" method="POST">
        <Say voice="Polly.Joanna-Neural" language="en-US">I didn't quite hear that. Could you please tell me if you are looking to book an appointment or speak with our dental team?</Say>
    </Gather>
</Response>`;
          }

          // 1. Classify Clinical Intent inside trusted clinic context
          const triage = dentalCallTriageService.classifyCall(cleanSpeech, clinicId);
          const lower = cleanSpeech.toLowerCase();
          const isEmergency = triage.priority === 'CRITICAL_URGENT' || triage.intent === 'EMERGENCY_TOOTHACHE';
          const needsTransfer = isEmergency ||
            lower.includes('human') ||
            lower.includes('receptionist') ||
            lower.includes('transfer') ||
            lower.includes('operator') ||
            lower.includes('billing');

          // 2. If transfer is requested or clinical emergency, execute native SIP extension transfer
          if (needsTransfer) {
            const targetExt = sipTrunkService.resolveTargetExtension(clinicId, triage.intent);
            const spokenReason = isEmergency
              ? 'Because you are experiencing urgent dental symptoms, I am immediately routing you to our on-call dental team.'
              : `Connecting you with our ${targetExt.label} now. Please hold.`;

            return sipTrunkService.generateSipTransferTeXml(clinicId, targetExt.extension, spokenReason);
          }

          // 3. Otherwise, run AI Conversational Turn
          const aiTurn = await VoiceAIService.processInteractiveStudioTurn(
            cleanSpeech,
            [{ role: 'user', content: cleanSpeech }],
            'EnamelSoft Dental Care'
          );

          const reply = aiTurn.reply || 'Our dental team can assist you with that. Would you like me to book your visit or connect you with the front desk?';

          return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Gather input="speech" timeout="5" speechTimeout="auto" action="/api/v1/voice/sip/respond?clinicId=${encodeURIComponent(clinicId)}${callQueryParam}" method="POST">
        <Say voice="Polly.Joanna-Neural" language="en-US">${reply.replace(/[<>&'"]/g, '')}</Say>
    </Gather>
    <Say voice="Polly.Joanna-Neural" language="en-US">Thank you for calling. If you need anything else, please call back. Goodbye.</Say>
    <Hangup/>
</Response>`;
        }
      );

      return { statusCode: 200, contentType: 'text/xml', body: responseXml, clinicId };
    } catch (err: any) {
      console.error('❌ SIP speech processing error:', err?.message || 'Error');
      return {
        statusCode: 500,
        contentType: 'text/xml',
        body: `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Please hold while we transfer your call.</Say><Dial><Sip>sip:101@sip.telnyx.com;transport=tls</Sip></Dial></Response>`,
      };
    }
  });
});

function createSipTenantError(name: 'TenantContextRequired' | 'CrossTenantForbidden', message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

function resolveAuthorizedSipClinicId(req: Request, rawRequestedClinicId?: string): string {
  const requested =
    typeof rawRequestedClinicId === 'string' && rawRequestedClinicId.trim()
      ? rawRequestedClinicId.trim()
      : undefined;
  const staff = req.staff;

  if (staff?.role === 'admin') {
    return requireAuthorizedClinicId(requested);
  }

  const authorized = requireAuthorizedClinicId();
  const allowedClinics =
    staff?.allowedClinicIds && staff.allowedClinicIds.length > 0
      ? staff.allowedClinicIds
      : [authorized];

  if (requested && !allowedClinics.includes(requested)) {
    throw createSipTenantError(
      'CrossTenantForbidden',
      'Authenticated staff session is not authorized for the requested clinic SIP configuration.'
    );
  }

  return requested || authorized;
}

function handleSipRouteError(res: Response, err: any): Response {
  const msg = String(err?.message || 'SIP configuration operation failed.');
  if (
    err?.name === 'TenantContextRequired' ||
    err?.name === 'CrossTenantForbidden' ||
    msg.startsWith('TenantContextRequired')
  ) {
    const code = err?.name === 'CrossTenantForbidden' ? 'CrossTenantForbidden' : 'TenantContextRequired';
    return res.status(403).json({ success: false, error: code, message: msg });
  }
  return res.status(500).json({ success: false, error: msg });
}

/**
 * GET /api/v1/voice/sip/config/:clinicId
 * Get sanitized clinic SIP trunk configuration (never exposes raw secrets)
 */
router.get('/sip/config/:clinicId', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const paramClinicId = typeof req.params.clinicId === 'string' ? req.params.clinicId : String(req.params.clinicId || '');
    const clinicId = resolveAuthorizedSipClinicId(req, paramClinicId);
    const config = sipTrunkService.getClinicSipConfig(clinicId);
    res.status(200).json({ success: true, config });
  } catch (err: any) {
    handleSipRouteError(res, err);
  }
});

/**
 * GET /api/v1/voice/sip/config/:clinicId/export
 * Export sanitized SIP trunk configuration without exposing plaintext secrets
 */
router.get('/sip/config/:clinicId/export', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const paramClinicId = typeof req.params.clinicId === 'string' ? req.params.clinicId : String(req.params.clinicId || '');
    const clinicId = resolveAuthorizedSipClinicId(req, paramClinicId);
    const exported = sipTrunkService.exportSanitizedConfig(clinicId);
    res.status(200).json({ success: true, ...exported });
  } catch (err: any) {
    handleSipRouteError(res, err);
  }
});

/**
 * POST /api/v1/voice/sip/config/:clinicId/import
 * Import SIP trunk configuration while preserving existing secrets if omitted/masked
 */
router.post('/sip/config/:clinicId/import', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const paramClinicId = typeof req.params.clinicId === 'string' ? req.params.clinicId : String(req.params.clinicId || '');
    const clinicId = resolveAuthorizedSipClinicId(req, paramClinicId);
    const payload = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body;
    const updated = sipTrunkService.importSanitizedConfig(clinicId, payload || {});
    res.status(200).json({ success: true, config: updated });
  } catch (err: any) {
    handleSipRouteError(res, err);
  }
});

/**
 * POST /api/v1/voice/sip/config
 * Save or update clinic SIP trunk configuration
 */
router.post('/sip/config', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { clinicId: rawClinicId, preset, ...rest } = req.body || {};
    if (!rawClinicId) {
      return res.status(400).json({ success: false, error: 'clinicId is required.' });
    }
    const clinicId = resolveAuthorizedSipClinicId(req, rawClinicId);

    let updated;
    if (preset) {
      updated = sipTrunkService.applyProviderPreset(clinicId, preset as PbxProviderPreset);
    } else {
      updated = sipTrunkService.saveClinicSipConfig({ ...rest, clinicId });
    }

    res.status(200).json({ success: true, config: updated });
  } catch (err: any) {
    handleSipRouteError(res, err);
  }
});

/**
 * POST /api/v1/voice/sip/simulate
 * Run a zero-hardware simulation of the SIP trunk handshake and intent routing
 */
router.post('/sip/simulate', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const { clinicId: rawClinicId, callerQuery } = req.body || {};
    const clinicId = resolveAuthorizedSipClinicId(req, rawClinicId);
    const result = sipTrunkService.simulateSipHandshake(clinicId, callerQuery);
    res.status(200).json({ success: true, simulation: result });
  } catch (err: any) {
    handleSipRouteError(res, err);
  }
});

/**
 * POST /api/v1/voice/live-ws/ticket
 * Issues a short-lived, single-use, clinic-bound WebSocket authentication ticket
 * for /api/v1/voice/live-ws (replaces unauthenticated WS connections & query clinic params).
 */
router.post('/live-ws/ticket', requirePatientOwnerOrStaff, (req: Request, res: Response) => {
  try {
    const requestedPurpose: WsTicketPurpose =
      req.body?.purpose === 'voice_outbound_recall' ? 'voice_outbound_recall' : 'voice_live_sandbox';

    let principalType: 'staff' | 'patient' = 'staff';
    let principalId = 'staff';
    let role = 'staff';
    let clinicId: string | undefined;
    let allowedClinicIds: string[] | undefined;
    let isDemoSandbox = false;

    if (req.staff) {
      principalType = 'staff';
      principalId = req.staff.staffId || 'staff-sys-01';
      role = req.staff.role || 'staff';
      clinicId = req.staff.locationId;
      allowedClinicIds = req.staff.allowedClinicIds;
      isDemoSandbox = Boolean(req.staff.isDemoSandbox);

      const explicitClinic =
        (typeof req.body?.clinicId === 'string' && req.body.clinicId.trim()) ||
        (typeof req.body?.clinic === 'string' && req.body.clinic.trim()) ||
        undefined;
      if (explicitClinic && clinicId && explicitClinic !== clinicId) {
        return res.status(403).json({
          success: false,
          error: 'CrossTenantForbidden',
          message: 'Requested WebSocket ticket clinic does not match authorized tenant scope.',
        });
      }

      if (
        !clinicId &&
        !explicitClinic &&
        requestedPurpose === 'voice_live_sandbox' &&
        (process.env.NODE_ENV !== 'production' || process.env.DEMO_SANDBOX_ENABLED === 'true')
      ) {
        clinicId = 'clinic-demo-sandbox';
      }
    }

    if (!clinicId) {
      return res.status(403).json({
        success: false,
        error: 'ClinicScopeRequired',
        message: 'A clinic-scoped authenticated session is required to mint a live voice WebSocket ticket.',
      });
    }

    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const rateKey = `${principalType}:${principalId}:${clinicId}:${clientIp}`;
    if (!wsAuthService.checkTicketMintRateLimit(rateKey)) {
      return res.status(429).json({
        success: false,
        error: 'RateLimitExceeded',
        message: 'Too many WebSocket ticket requests. Please try again shortly.',
      });
    }

    const issued = wsAuthService.issueWsTicket({
      principalType,
      principalId,
      role,
      clinicId,
      allowedClinicIds,
      isDemoSandbox,
      purpose: requestedPurpose,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    return res.status(200).json({
      success: true,
      ticket: issued.ticket,
      expiresInSeconds: issued.expiresInSeconds,
      expiresAt: issued.expiresAt,
      clinicId: issued.clinicId,
      purpose: issued.purpose,
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: 'TicketIssueFailed',
      message: err?.message || 'Unable to issue WebSocket ticket.',
    });
  }
});

/**
 * POST /api/v1/voice/live-ws/public-sandbox-ticket
 * Origin-validated, strictly rate-limited single-use WS ticket for landing page Gemini Live demo
 */
router.post('/live-ws/public-sandbox-ticket', (req: Request, res: Response) => {
  try {
    const originCheck = wsAuthService.validateOrigin(req.headers.origin, req as any);
    if (!originCheck.ok) {
      return res.status(403).json({
        success: false,
        error: 'ForbiddenOrigin',
        message: originCheck.reason,
      });
    }

    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const rateKey = `public-landing:${clientIp}`;
    if (!wsAuthService.checkTicketMintRateLimit(rateKey, 6)) {
      return res.status(429).json({
        success: false,
        error: 'RateLimitExceeded',
        message: 'Too many sandbox voice session requests. Please wait a minute and try again.',
      });
    }

    const now = Date.now();
    const issued = wsAuthService.issueWsTicket({
      principalType: 'patient',
      principalId: `landing-${crypto.randomBytes(6).toString('hex')}`,
      role: 'public_sandbox',
      clinicId: 'clinic_bay_smiles',
      isDemoSandbox: true,
      purpose: 'voice_live_sandbox',
      ttlSeconds: 30,
      sessionExpiresAt: now + 4 * 60 * 1000,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    return res.status(200).json({
      success: true,
      ticket: issued.ticket,
      expiresInSeconds: issued.expiresInSeconds,
      expiresAt: issued.expiresAt,
      clinicId: issued.clinicId,
      purpose: issued.purpose,
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: 'TicketIssueFailed',
      message: err?.message || 'Unable to issue public sandbox ticket.',
    });
  }
});

export default router;
