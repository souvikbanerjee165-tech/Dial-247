import path from 'node:path';
import cluster from 'node:cluster';
import crypto, { KeyObject } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { JsonCollection } from '../storage/json-store.js';
import { sipTrunkService } from '../voice/sip-trunk.service.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  jsonFileNeedsPhiMigration,
  PhiStorePathConfig,
} from './phi-store-crypto.helper.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_SIG_BYTES = 64;
const DEFAULT_TOLERANCE_SECONDS = 300;
const DEFAULT_REPLAY_WINDOW_SECONDS = 900;

export interface TelnyxProcessedEventRecord {
  id: string;
  eventKey: string;
  route: string;
  statusCode: number;
  contentType: string;
  responseBody: string;
  clinicId?: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface SipCallContextRecord {
  id: string; // callControlId
  callControlId: string;
  clinicId: string;
  connectionId?: string;
  toSipUri?: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface TelnyxVerificationResult {
  ok: boolean;
  statusCode?: number;
  errorCode?: string;
  message?: string;
  matchedKeySlot?: 'primary' | 'previous';
  eventKey?: string;
  timestampSec?: number;
}

const WEBHOOK_EVENT_PHI_CONFIG: PhiStorePathConfig<TelnyxProcessedEventRecord> = {
  storeName: 'telnyx_webhook_events',
  getScope: (r) => r.id || r.eventKey || 'event',
  paths: ['responseBody'],
};

const SIP_CONTEXT_PHI_CONFIG: PhiStorePathConfig<SipCallContextRecord> = {
  storeName: 'telnyx_sip_call_sessions',
  getScope: (r) => `${r.clinicId || 'unscoped'}:${r.callControlId || r.id}`,
  paths: ['toSipUri'],
};

const processedWebhookStore = new JsonCollection<TelnyxProcessedEventRecord>('telnyx_webhook_events', {
  maxItems: 5000,
  beforePersist: (item) => encryptRecordPaths(item, WEBHOOK_EVENT_PHI_CONFIG),
  afterLoad: (item) => decryptRecordPaths(item, WEBHOOK_EVENT_PHI_CONFIG).value,
});

const sipCallContextStore = new JsonCollection<SipCallContextRecord>('telnyx_sip_call_sessions', {
  maxItems: 2000,
  beforePersist: (item) => encryptRecordPaths(item, SIP_CONTEXT_PHI_CONFIG),
  afterLoad: (item) => decryptRecordPaths(item, SIP_CONTEXT_PHI_CONFIG).value,
});

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (jsonFileNeedsPhiMigration(path.join(DATA_DIR, 'telnyx_webhook_events.json'), WEBHOOK_EVENT_PHI_CONFIG)) {
  processedWebhookStore.flushNow();
}
if (jsonFileNeedsPhiMigration(path.join(DATA_DIR, 'telnyx_sip_call_sessions.json'), SIP_CONTEXT_PHI_CONFIG)) {
  sipCallContextStore.flushNow();
}

const inFlightEventKeys = new Set<string>();

function parsePublicKey(rawKeyInput: string): KeyObject | null {
  if (typeof rawKeyInput !== 'string') return null;
  const trimmed = rawKeyInput.trim();
  if (!trimmed) return null;

  try {
    if (trimmed.includes('BEGIN PUBLIC KEY')) {
      const keyObj = crypto.createPublicKey(trimmed);
      return keyObj.asymmetricKeyType === 'ed25519' ? keyObj : null;
    }

    if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
      return null;
    }
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const keyBytes = Buffer.from(normalized, 'base64');

    if (keyBytes.length === 32) {
      const fullSpki = Buffer.concat([ED25519_SPKI_PREFIX, keyBytes]);
      const keyObj = crypto.createPublicKey({ key: fullSpki, format: 'der', type: 'spki' });
      return keyObj.asymmetricKeyType === 'ed25519' ? keyObj : null;
    }

    if (keyBytes.length === 44) {
      const keyObj = crypto.createPublicKey({ key: keyBytes, format: 'der', type: 'spki' });
      return keyObj.asymmetricKeyType === 'ed25519' ? keyObj : null;
    }

    return null;
  } catch {
    return null;
  }
}

function parsePreviousPublicKeys(raw: string | undefined): KeyObject[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  let items: string[] = [];

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        items = parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      return [];
    }
  } else {
    items = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  }

  return items
    .map((entry) => parsePublicKey(entry))
    .filter((k): k is KeyObject => k !== null);
}

function getToleranceSeconds(): number {
  const raw = Number(process.env.TELNYX_WEBHOOK_TOLERANCE_SECONDS || DEFAULT_TOLERANCE_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TOLERANCE_SECONDS;
  return Math.floor(raw);
}

function getReplayWindowSeconds(): number {
  const tolerance = getToleranceSeconds();
  const raw = Number(process.env.TELNYX_REPLAY_WINDOW_SECONDS || DEFAULT_REPLAY_WINDOW_SECONDS);
  if (!Number.isFinite(raw) || raw < tolerance) return Math.max(tolerance, DEFAULT_REPLAY_WINDOW_SECONDS);
  return Math.floor(raw);
}

export function getConnectionClinicMap(): Record<string, string> {
  const raw = process.env.TELNYX_CONNECTION_CLINIC_MAP;
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function pruneExpiredWebhookEvents(nowMs: number = Date.now()): void {
  for (const item of processedWebhookStore.all()) {
    if (item.expiresAtMs <= nowMs) {
      processedWebhookStore.delete(item.id);
    }
  }
  for (const session of sipCallContextStore.all()) {
    if (session.expiresAtMs <= nowMs) {
      sipCallContextStore.delete(session.id);
    }
  }
}

export function detectMultiInstanceRuntime(): { multiInstance: boolean; reason?: string } {
  // Note: Local JSON stores (JsonCollection) + in-memory Maps are single-instance only.
  // Until a shared atomic store (Redis SET NX PX or PostgreSQL ON CONFLICT DO NOTHING) is wired,
  // multi-worker/cluster/serverless scale-out must fail closed.
  if (cluster.isWorker) {
    return { multiInstance: true, reason: 'Node.js cluster worker mode is unsupported by local single-instance JSON replay store.' };
  }
  if (process.env.NODE_APP_INSTANCE !== undefined && Number(process.env.NODE_APP_INSTANCE) > 0) {
    return { multiInstance: true, reason: 'PM2 cluster worker (NODE_APP_INSTANCE > 0) is unsupported without shared Redis/DB replay store.' };
  }
  if (Number(process.env.PM2_INSTANCES || '1') > 1 || process.env.exec_mode === 'cluster_mode') {
    return { multiInstance: true, reason: 'Multi-instance PM2 cluster mode is unsupported without shared Redis/DB replay store.' };
  }
  if (Number(process.env.WEB_CONCURRENCY || '1') > 1 || Number(process.env.INSTANCES || '1') > 1) {
    return { multiInstance: true, reason: 'WEB_CONCURRENCY / INSTANCES > 1 is unsupported without shared Redis/DB replay store.' };
  }
  if (process.env.DEPLOYMENT_TOPOLOGY === 'multi-instance' || process.env.MULTI_INSTANCE === 'true') {
    return { multiInstance: true, reason: 'Multi-instance deployment topology requires a shared atomic replay store.' };
  }
  if (
    process.env.NODE_ENV === 'production' &&
    (process.env.VERCEL === '1' || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME) || Boolean(process.env.K_SERVICE))
  ) {
    return {
      multiInstance: true,
      reason: 'Serverless/auto-scaled container runtime detected without shared atomic webhook replay store.',
    };
  }
  return { multiInstance: false };
}

export function assertSingleInstanceWebhookRuntime(): void {
  const check = detectMultiInstanceRuntime();
  if (check.multiInstance) {
    const err = new Error(`SingleInstanceRequired: ${check.reason}`);
    err.name = 'MultiInstanceReplayUnsupported';
    throw err;
  }
}

export function deriveTelnyxEventKey(req: Request, rawBody: Buffer | undefined, signatureHeader: string | undefined, timestampHeader: string | undefined): string {
  const explicitEventId =
    (typeof req.headers['telnyx-event-id'] === 'string' && req.headers['telnyx-event-id'].trim()) ||
    (typeof req.headers['x-telnyx-event-id'] === 'string' && req.headers['x-telnyx-event-id'].trim()) ||
    (typeof req.headers['x-webhook-id'] === 'string' && req.headers['x-webhook-id'].trim()) ||
    (typeof req.headers['i-twilio-idempotency-token'] === 'string' && req.headers['i-twilio-idempotency-token'].trim()) ||
    (typeof req.body?.data?.id === 'string' && req.body.data.id.trim()) ||
    (typeof req.body?.id === 'string' && req.body.id.trim()) ||
    (typeof req.body?.MessageSid === 'string' && req.body.MessageSid.trim()) ||
    (typeof req.body?.SmsSid === 'string' && req.body.SmsSid.trim()) ||
    undefined;

  const routeKey = `${req.baseUrl || ''}${req.path || ''}`;
  if (explicitEventId) {
    return `evt:${routeKey}:${explicitEventId}`;
  }

  const twilioSig = typeof req.headers['x-twilio-signature'] === 'string' ? req.headers['x-twilio-signature'].trim() : '';
  const bodyDigest = crypto
    .createHash('sha256')
    .update(rawBody || Buffer.alloc(0))
    .digest('hex');
  return `sig:${routeKey}:${timestampHeader || ''}:${signatureHeader || twilioSig}:${bodyDigest}`;
}

export function verifyTelnyxRequestSignature(req: Request): TelnyxVerificationResult {
  const isProd = process.env.NODE_ENV === 'production';
  const rawPrimaryKey = process.env.TELNYX_PUBLIC_KEY;
  const hasPrimaryConfigured = Boolean(rawPrimaryKey && rawPrimaryKey.trim().length > 0);
  const signature = typeof req.headers['telnyx-signature-ed25519'] === 'string'
    ? req.headers['telnyx-signature-ed25519'].trim()
    : '';
  const timestamp = typeof req.headers['telnyx-timestamp'] === 'string'
    ? req.headers['telnyx-timestamp'].trim()
    : '';

  // Require verification in production OR whenever TELNYX_PUBLIC_KEY is configured
  const verificationEnforced = isProd || hasPrimaryConfigured;

  if (!verificationEnforced) {
    if (!signature && !timestamp) {
      return { ok: true };
    }
  }

  if (!hasPrimaryConfigured) {
    return {
      ok: false,
      statusCode: 500,
      errorCode: 'ServerMisconfigured',
      message: 'Carrier public key not configured.',
    };
  }

  const primaryKey = parsePublicKey(rawPrimaryKey!);
  if (!primaryKey) {
    return {
      ok: false,
      statusCode: 500,
      errorCode: 'ServerMisconfigured',
      message: 'Configured TELNYX_PUBLIC_KEY is malformed.',
    };
  }

  if (!signature || !timestamp) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: 'MissingSignature',
      message: 'Missing Telnyx webhook signature.',
    };
  }

  if (!/^\d{1,16}$/.test(timestamp)) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: 'StaleTimestamp',
      message: 'Malformed Telnyx webhook timestamp.',
    };
  }

  const tsSec = Number(timestamp);
  const toleranceSec = getToleranceSeconds();
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > toleranceSec) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: 'StaleTimestamp',
      message: `Telnyx webhook timestamp outside ${toleranceSec}s replay window.`,
    };
  }

  const rawBody: unknown = (req as any).rawBody;
  if (!Buffer.isBuffer(rawBody)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'SignatureError',
      message: 'Raw request body unavailable for cryptographic webhook verification.',
    };
  }

  if (!/^[A-Za-z0-9+/=_-]+$/.test(signature)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'InvalidSignature',
      message: 'Malformed Ed25519 signature header.',
    };
  }

  const normalizedSig = signature.replace(/-/g, '+').replace(/_/g, '/');
  const sigBytes = Buffer.from(normalizedSig, 'base64');
  if (sigBytes.length !== ED25519_SIG_BYTES) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'InvalidSignature',
      message: 'Invalid Ed25519 signature length.',
    };
  }

  const signedBytes = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), rawBody]);

  try {
    if (crypto.verify(null, signedBytes, primaryKey, sigBytes)) {
      return {
        ok: true,
        matchedKeySlot: 'primary',
        timestampSec: tsSec,
        eventKey: deriveTelnyxEventKey(req, rawBody, signature, timestamp),
      };
    }

    const previousKeys = parsePreviousPublicKeys(process.env.TELNYX_PREVIOUS_PUBLIC_KEYS);
    for (const prevKey of previousKeys) {
      if (crypto.verify(null, signedBytes, prevKey, sigBytes)) {
        return {
          ok: true,
          matchedKeySlot: 'previous',
          timestampSec: tsSec,
          eventKey: deriveTelnyxEventKey(req, rawBody, signature, timestamp),
        };
      }
    }

    return {
      ok: false,
      statusCode: 403,
      errorCode: 'InvalidSignature',
      message: 'Telnyx webhook signature mismatch.',
    };
  } catch {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'SignatureError',
      message: 'Failed to verify carrier signature.',
    };
  }
}

export function validateTelnyxWebhookMiddleware(req: Request, res: Response, next: NextFunction): void {
  const verification = verifyTelnyxRequestSignature(req);
  if (!verification.ok) {
    if (verification.errorCode === 'ServerMisconfigured') {
      console.error(`❌ FATAL: ${verification.message}`);
    } else if (verification.errorCode === 'InvalidSignature') {
      console.warn('❌ Telnyx webhook signature verification failed.');
    }
    res.status(verification.statusCode || 403).json({
      error: verification.errorCode || 'SignatureError',
      message: verification.message || 'Failed to verify carrier signature.',
    });
    return;
  }

  (req as any).telnyxVerified = {
    verified: true,
    matchedKeySlot: verification.matchedKeySlot,
    eventKey: verification.eventKey,
    timestampSec: verification.timestampSec,
  };
  next();
}

export function registerSipCallSession(params: {
  callControlId: string;
  clinicId: string;
  connectionId?: string;
  toSipUri?: string;
}): void {
  if (!params.callControlId || !params.clinicId) return;
  const nowMs = Date.now();
  sipCallContextStore.set({
    id: params.callControlId,
    callControlId: params.callControlId,
    clinicId: params.clinicId,
    connectionId: params.connectionId,
    toSipUri: params.toSipUri,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + 6 * 3600 * 1000,
  });
  sipCallContextStore.flushNow();
}

export function getSipCallSession(callControlId?: string): SipCallContextRecord | undefined {
  if (!callControlId) return undefined;
  const record = sipCallContextStore.get(callControlId);
  if (!record) return undefined;
  if (record.expiresAtMs <= Date.now()) {
    sipCallContextStore.delete(record.id);
    return undefined;
  }
  return record;
}

function getTwilioWebhookRequestUrl(req: Request): string {
  const explicitBase = process.env.TWILIO_WEBHOOK_BASE_URL || process.env.PUBLIC_BASE_URL;
  if (explicitBase && explicitBase.trim()) {
    return `${explicitBase.trim().replace(/\/$/, '')}${req.originalUrl}`;
  }
  const forwardedProtoRaw = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'] : undefined;
  const proto = forwardedProtoRaw ? forwardedProtoRaw.split(',')[0].trim() : req.protocol || 'http';
  const forwardedHostRaw = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'] : undefined;
  const host = (forwardedHostRaw ? forwardedHostRaw.split(',')[0].trim() : req.get('host')) || '127.0.0.1';
  return `${proto}://${host}${req.originalUrl}`;
}

/**
 * Provider-specific Twilio X-Twilio-Signature HMAC-SHA1 verification.
 * Follows Twilio's exact webhook signing specification:
 *  - For application/x-www-form-urlencoded: HMAC-SHA1(authToken, fullUrl + sorted key/value pairs)
 *  - For JSON bodies with ?bodySHA256=<hex>: verify rawBody SHA-256 equals bodySHA256, and HMAC-SHA1(authToken, fullUrl)
 */
export function verifyTwilioRequestSignature(req: Request): TelnyxVerificationResult {
  const rawSignature = typeof req.headers['x-twilio-signature'] === 'string' ? req.headers['x-twilio-signature'].trim() : '';
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || '';

  if (!authToken) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'ProviderNotEnabled',
      message: 'Twilio SMS webhook verification is not enabled on this server.',
    };
  }

  if (!rawSignature) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: 'MissingSignature',
      message: 'Missing X-Twilio-Signature header.',
    };
  }

  const rawBody: unknown = (req as any).rawBody;
  if (!Buffer.isBuffer(rawBody)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'SignatureError',
      message: 'Raw request body unavailable for Twilio webhook verification.',
    };
  }

  const fullUrl = getTwilioWebhookRequestUrl(req);
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  let signedPayload = fullUrl;

  if (contentType.includes('application/x-www-form-urlencoded') && req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    const keys = Object.keys(req.body).sort();
    for (const key of keys) {
      const val = (req.body as Record<string, unknown>)[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          signedPayload += `${key}${String(item ?? '')}`;
        }
      } else {
        signedPayload += `${key}${String(val ?? '')}`;
      }
    }
  } else {
    // JSON / non-form Twilio webhooks require bodySHA256 query parameter binding exact raw bytes
    try {
      const parsedUrl = new URL(fullUrl);
      const bodySha = parsedUrl.searchParams.get('bodySHA256') || '';
      const computedSha = crypto.createHash('sha256').update(rawBody).digest('hex');
      const a = Buffer.from(bodySha.toLowerCase(), 'utf8');
      const b = Buffer.from(computedSha.toLowerCase(), 'utf8');
      if (!bodySha || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return {
          ok: false,
          statusCode: 403,
          errorCode: 'InvalidSignature',
          message: 'Twilio JSON webhook bodySHA256 mismatch or missing.',
        };
      }
    } catch {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'SignatureError',
        message: 'Invalid webhook URL for Twilio verification.',
      };
    }
  }

  const expectedB64 = crypto.createHmac('sha1', authToken).update(signedPayload, 'utf8').digest('base64');
  const sigBuf = Buffer.from(rawSignature, 'utf8');
  const expBuf = Buffer.from(expectedB64, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'InvalidSignature',
      message: 'Twilio webhook signature mismatch.',
    };
  }

  return {
    ok: true,
    matchedKeySlot: 'primary',
    eventKey: deriveTelnyxEventKey(req, rawBody, rawSignature, undefined),
  };
}

/**
 * Strict fail-closed carrier webhook authentication for active 10DLC SMS/RCS ingress (/api/v1/sms/inbound).
 * Supports Telnyx Ed25519 (default carrier) or Twilio HMAC-SHA1 (only when TWILIO_AUTH_TOKEN is configured).
 * Never permits unsigned bypasses or ambiguous dual-provider headers.
 */
export function validateCarrierSmsWebhookMiddleware(req: Request, res: Response, next: NextFunction): void {
  const hasTelnyxHeaders =
    typeof req.headers['telnyx-signature-ed25519'] === 'string' ||
    typeof req.headers['telnyx-timestamp'] === 'string';
  const hasTwilioHeader = typeof req.headers['x-twilio-signature'] === 'string';

  if (hasTelnyxHeaders && hasTwilioHeader) {
    res.status(403).json({
      success: false,
      error: 'AmbiguousProviderSignature',
      message: 'Conflicting carrier signature headers supplied.',
    });
    return;
  }

  if (hasTwilioHeader) {
    const verification = verifyTwilioRequestSignature(req);
    if (!verification.ok) {
      if (verification.errorCode === 'InvalidSignature') {
        console.warn('❌ Twilio SMS webhook signature verification failed.');
      }
      res.status(verification.statusCode || 403).json({
        success: false,
        error: verification.errorCode || 'SignatureError',
        message: verification.message || 'Failed to verify Twilio webhook signature.',
      });
      return;
    }
    (req as any).telnyxVerified = {
      verified: true,
      provider: 'twilio',
      matchedKeySlot: verification.matchedKeySlot,
      eventKey: verification.eventKey,
    };
    next();
    return;
  }

  const hasAnyProviderKey = Boolean(
    (process.env.TELNYX_PUBLIC_KEY && process.env.TELNYX_PUBLIC_KEY.trim()) ||
    (process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_AUTH_TOKEN.trim())
  );

  if (!hasTelnyxHeaders) {
    if (!hasAnyProviderKey) {
      console.error('❌ FATAL: No carrier webhook verification key configured for /api/v1/sms/inbound.');
      res.status(500).json({
        success: false,
        error: 'ServerMisconfigured',
        message: 'Carrier webhook verification key not configured.',
      });
      return;
    }
    res.status(401).json({
      success: false,
      error: 'MissingSignature',
      message: 'Missing carrier webhook signature.',
    });
    return;
  }

  // Telnyx Ed25519 verification path (never falls back to unsigned or Twilio)
  validateTelnyxWebhookMiddleware(req, res, next);
}

function isProvisionedClinic(clinicId: string, requireSipTrunkConfig: boolean): boolean {
  const hasSip = sipTrunkService.hasClinicSipConfig(clinicId);
  if (requireSipTrunkConfig) {
    return hasSip;
  }
  const hasProfile = clinicProfileService.listClinics().some((c) => c.id === clinicId);
  return hasSip || hasProfile;
}

function findUniqueClinicByDestinationPhone(rawToPhone?: string): { clinicId?: string; ambiguous: boolean } {
  if (!rawToPhone || typeof rawToPhone !== 'string') return { ambiguous: false };
  const trimmed = rawToPhone.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('sip:')) return { ambiguous: false };
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10) return { ambiguous: false };
  const suffix10 = digits.slice(-10);

  const matches: string[] = [];
  for (const item of clinicProfileService.listClinics()) {
    const prof = clinicProfileService.getClinicById(item.id);
    if (!prof) continue;
    const contactDigits = (prof.contact?.phone || '').replace(/\D/g, '');
    const fromDigits = (prof.telephony?.fromPhoneNumber || '').replace(/\D/g, '');
    if (
      (contactDigits.length >= 10 && contactDigits.slice(-10) === suffix10) ||
      (fromDigits.length >= 10 && fromDigits.slice(-10) === suffix10)
    ) {
      matches.push(prof.clinicId);
    }
  }
  if (matches.length === 1) return { clinicId: matches[0], ambiguous: false };
  if (matches.length > 1) return { ambiguous: true };
  return { ambiguous: false };
}

/**
 * Resolves clinic ownership for cryptographically verified carrier webhooks (voice, SIP, SMS).
 * Rejects any conflicting routing signal (connection_id, messaging_profile_id, SIP To URI, active call session,
 * or untrusted header/query/body parameters) and NEVER falls back to an arbitrary default/live clinic when
 * routing context is ambiguous or unprovisioned.
 */
export function resolveTrustedWebhookClinicContext(
  req: Request,
  options?: {
    requireSipTrunkConfig?: boolean;
    toUri?: string;
    callControlId?: string;
  }
): { ok: true; clinicId: string } | { ok: false; statusCode: number; error: string; message: string } {
  const requireSipTrunkConfig = Boolean(options?.requireSipTrunkConfig);

  const headerClinicRaw =
    (typeof req.headers['x-clinic-id'] === 'string' && req.headers['x-clinic-id'].trim()) ||
    (typeof req.headers['x-demo-clinic'] === 'string' && req.headers['x-demo-clinic'].trim()) ||
    undefined;

  const queryClinicRaw =
    (typeof req.query?.clinicId === 'string' && req.query.clinicId.trim()) ||
    (typeof req.query?.clinic === 'string' && req.query.clinic.trim()) ||
    undefined;

  const bodyClinicRaw =
    (typeof req.body?.clinicId === 'string' && req.body.clinicId.trim()) ||
    (typeof req.body?.clinic === 'string' && req.body.clinic.trim()) ||
    (typeof req.body?.data?.payload?.clinic_id === 'string' && req.body.data.payload.clinic_id.trim()) ||
    undefined;

  const connectionId =
    (typeof req.body?.data?.payload?.connection_id === 'string' && req.body.data.payload.connection_id.trim()) ||
    (typeof req.body?.connection_id === 'string' && req.body.connection_id.trim()) ||
    (typeof req.body?.ConnectionId === 'string' && req.body.ConnectionId.trim()) ||
    undefined;

  const messagingProfileId =
    (typeof req.body?.data?.payload?.messaging_profile_id === 'string' && req.body.data.payload.messaging_profile_id.trim()) ||
    (typeof req.body?.messaging_profile_id === 'string' && req.body.messaging_profile_id.trim()) ||
    (typeof req.body?.MessagingServiceSid === 'string' && req.body.MessagingServiceSid.trim()) ||
    undefined;

  const callControlId =
    options?.callControlId ||
    (typeof req.body?.data?.payload?.call_control_id === 'string' && req.body.data.payload.call_control_id.trim()) ||
    (typeof req.body?.CallControlId === 'string' && req.body.CallControlId.trim()) ||
    (typeof req.body?.CallSid === 'string' && req.body.CallSid.trim()) ||
    (typeof req.query?.callId === 'string' && req.query.callId.trim()) ||
    undefined;

  const bodyToRaw =
    options?.toUri ||
    (typeof req.body?.To === 'string' && req.body.To.trim()) ||
    (typeof req.body?.to === 'string' && req.body.to.trim()) ||
    (typeof req.body?.data?.payload?.to === 'string' && req.body.data.payload.to.trim()) ||
    (Array.isArray(req.body?.data?.payload?.to) &&
      typeof req.body.data.payload.to[0]?.phone_number === 'string' &&
      req.body.data.payload.to[0].phone_number.trim()) ||
    undefined;

  const headerToSip =
    typeof req.headers['x-to-sip'] === 'string' && req.headers['x-to-sip'].trim()
      ? req.headers['x-to-sip'].trim()
      : undefined;

  if (bodyToRaw && headerToSip) {
    const bodySipClinic = sipTrunkService.extractClinicIdFromSipUri(bodyToRaw);
    const headerSipClinic = sipTrunkService.extractClinicIdFromSipUri(headerToSip);
    if (bodySipClinic && headerSipClinic && bodySipClinic !== headerSipClinic) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: 'Conflicting destination SIP URIs in carrier webhook.',
      };
    }
  }

  const toDestination = bodyToRaw || headerToSip;
  const existingSession = getSipCallSession(callControlId);
  const sessionClinic = existingSession?.clinicId;

  const connMap = getConnectionClinicMap();
  let mappedConnClinic: string | undefined;
  if (connectionId) {
    mappedConnClinic = connMap[connectionId];
    if (existingSession?.connectionId && existingSession.connectionId !== connectionId) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: 'Carrier connection_id conflicts with established call session.',
      };
    }
    if (!mappedConnClinic && existingSession?.connectionId !== connectionId) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: 'Unrecognized or unmapped carrier connection_id.',
      };
    }
  }

  let mappedMsgClinic: string | undefined;
  if (messagingProfileId) {
    mappedMsgClinic = connMap[messagingProfileId];
    if (!mappedMsgClinic) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: 'Unrecognized or unmapped carrier messaging profile identifier.',
      };
    }
  }

  if (mappedConnClinic && mappedMsgClinic && mappedConnClinic !== mappedMsgClinic) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CrossTenantForbidden',
      message: 'Carrier connection_id and messaging_profile_id resolve to conflicting clinics.',
    };
  }

  const mappedClinic = mappedConnClinic || mappedMsgClinic;
  const sipUriClinic = toDestination ? sipTrunkService.extractClinicIdFromSipUri(toDestination) || undefined : undefined;
  const mappedToPhoneClinic = toDestination && !sipUriClinic ? connMap[toDestination] : undefined;
  const phoneLookup = !sipUriClinic && !mappedToPhoneClinic ? findUniqueClinicByDestinationPhone(toDestination) : { ambiguous: false };

  if (phoneLookup.ambiguous && !mappedClinic && !sessionClinic) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CrossTenantForbidden',
      message: 'Destination phone number matches multiple clinics; explicit carrier connection mapping is required.',
    };
  }

  const destinationPhoneClinic = mappedToPhoneClinic || phoneLookup.clinicId;

  if (existingSession?.toSipUri && sipUriClinic) {
    const sessionSipClinic = sipTrunkService.extractClinicIdFromSipUri(existingSession.toSipUri);
    if (sessionSipClinic && sessionSipClinic !== sipUriClinic) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: 'Destination SIP URI conflicts with established call session.',
      };
    }
  }

  // Authoritative resolution order: provider connection/profile mapping -> server-bound call session -> SIP To URI -> unique DID match
  const authoritativeClinic = mappedClinic || sessionClinic || sipUriClinic || destinationPhoneClinic;

  if (!authoritativeClinic) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CrossTenantForbidden',
      message: 'Missing or ambiguous carrier clinic routing context; refusing default clinic fallback.',
    };
  }

  const assertNoConflict = (candidate: string | undefined, sourceLabel: string) => {
    if (candidate && candidate !== authoritativeClinic) {
      return {
        ok: false as const,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: `Webhook ${sourceLabel} conflicts with authoritative carrier clinic ownership.`,
      };
    }
    return null;
  };

  const conflict =
    assertNoConflict(mappedClinic, 'carrier mapping') ||
    assertNoConflict(sessionClinic, 'call session') ||
    assertNoConflict(sipUriClinic, 'destination SIP URI') ||
    assertNoConflict(destinationPhoneClinic, 'destination number') ||
    assertNoConflict(headerClinicRaw, 'x-clinic-id header') ||
    assertNoConflict(queryClinicRaw, 'query parameter') ||
    assertNoConflict(bodyClinicRaw, 'payload body');

  if (conflict) return conflict;

  if (!isProvisionedClinic(authoritativeClinic, requireSipTrunkConfig)) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CrossTenantForbidden',
      message: requireSipTrunkConfig
        ? 'Unrecognized or unprovisioned SIP clinic tenant.'
        : 'Unrecognized or unprovisioned clinic tenant.',
    };
  }

  return { ok: true, clinicId: authoritativeClinic };
}

export async function runWithTelnyxIdempotency(
  req: Request,
  res: Response,
  handler: () => Promise<{ statusCode: number; contentType: string; body: string; clinicId?: string }>
): Promise<void> {
  const topology = detectMultiInstanceRuntime();
  if (topology.multiInstance) {
    res.status(503).json({
      success: false,
      error: 'MultiInstanceReplayUnsupported',
      message: topology.reason || 'Webhook idempotency requires single-instance deployment or a shared atomic replay store.',
    });
    return;
  }

  const nowMs = Date.now();
  pruneExpiredWebhookEvents(nowMs);

  const verifiedMeta = (req as any).telnyxVerified as { eventKey?: string } | undefined;
  const rawBody = Buffer.isBuffer((req as any).rawBody) ? ((req as any).rawBody as Buffer) : undefined;
  const sigHeader = typeof req.headers['telnyx-signature-ed25519'] === 'string'
    ? req.headers['telnyx-signature-ed25519'].trim()
    : undefined;
  const tsHeader = typeof req.headers['telnyx-timestamp'] === 'string'
    ? req.headers['telnyx-timestamp'].trim()
    : undefined;

  const eventKey = verifiedMeta?.eventKey || deriveTelnyxEventKey(req, rawBody, sigHeader, tsHeader);

  const existing = processedWebhookStore.get(eventKey);
  if (existing && existing.expiresAtMs > nowMs) {
    res.set('X-Telnyx-Idempotent-Replay', 'true');
    res.status(existing.statusCode).type(existing.contentType).send(existing.responseBody);
    return;
  }

  if (inFlightEventKeys.has(eventKey)) {
    // Concurrent duplicate delivery while first request is processing
    res.set('X-Telnyx-Idempotent-Replay', 'true');
    res.status(200).json({ received: true, duplicate: true, status: 'in_flight' });
    return;
  }

  inFlightEventKeys.add(eventKey);
  try {
    const result = await handler();

    // Persist replay record only on non-5xx outcomes so legitimate provider retries after 5xx recover cleanly
    if (result.statusCode < 500) {
      const ttlMs = getReplayWindowSeconds() * 1000;
      processedWebhookStore.set({
        id: eventKey,
        eventKey,
        route: `${req.baseUrl || ''}${req.path || ''}`,
        statusCode: result.statusCode,
        contentType: result.contentType,
        responseBody: result.body,
        clinicId: result.clinicId,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + ttlMs,
      });
      processedWebhookStore.flushNow();
    }

    res.status(result.statusCode).type(result.contentType).send(result.body);
  } finally {
    inFlightEventKeys.delete(eventKey);
  }
}

export function clearTelnyxReplayStateForTesting(): void {
  for (const item of processedWebhookStore.all()) {
    processedWebhookStore.delete(item.id);
  }
  processedWebhookStore.flushNow();
  for (const s of sipCallContextStore.all()) {
    sipCallContextStore.delete(s.id);
  }
  sipCallContextStore.flushNow();
  inFlightEventKeys.clear();
}
