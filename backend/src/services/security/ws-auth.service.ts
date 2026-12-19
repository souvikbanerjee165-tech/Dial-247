import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { config } from '../../config/env.js';
import { STAFF_SECRET } from '../../config/security-secrets.js';

export type WsPrincipalType = 'staff' | 'patient';
export type WsTicketPurpose = 'voice_live_sandbox' | 'voice_outbound_recall';

export interface WsTicketClaims {
  v: 1;
  jti: string;
  pt: WsPrincipalType;
  pid: string;
  r: string;
  c: string;
  cs?: string[];
  demo?: boolean;
  pur: WsTicketPurpose;
  iat: number;
  exp: number;
  sexp: number;
}

export interface WsAuthContext {
  principalType: WsPrincipalType;
  principalId: string;
  role: string;
  clinicId: string;
  allowedClinicIds?: string[];
  isDemoSandbox: boolean;
  purpose: WsTicketPurpose;
  ticketId: string;
  issuedAt: number;
  expiresAt: number;
  sessionExpiresAt: number;
  authMethod: 'ticket';
}

export interface IssueWsTicketInput {
  principalType: WsPrincipalType;
  principalId: string;
  role: string;
  clinicId: string;
  allowedClinicIds?: string[];
  isDemoSandbox?: boolean;
  purpose?: WsTicketPurpose;
  sessionExpiresAt?: number;
  ttlSeconds?: number;
}

export type WsUpgradeVerifyResult =
  | { ok: true; context: WsAuthContext }
  | { ok: false; statusCode: 401 | 403 | 429; error: string; message: string };

/**
 * NOTE ON SINGLE-INSTANCE DEPLOYMENT:
 * Single-use WS ticket consumption (`consumedTickets`), revocation lists, and
 * mint rate limiting are stored in process memory. Multi-instance horizontal
 * deployments must move ticket consumption and revocation to a shared store
 * (e.g., Redis SET NX EX) before running behind load balancers.
 */
class WsAuthService {
  private readonly consumedTickets = new Map<string, number>();
  private readonly revokedTickets = new Map<string, number>();
  private readonly revokedPrincipals = new Map<string, number>();
  private readonly mintWindow = new Map<string, number[]>();

  constructor() {
    setInterval(() => {
      const now = Date.now();
      for (const [jti, exp] of this.consumedTickets.entries()) {
        if (exp <= now) this.consumedTickets.delete(jti);
      }
      for (const [jti, exp] of this.revokedTickets.entries()) {
        if (exp <= now) this.revokedTickets.delete(jti);
      }
      for (const [pid, until] of this.revokedPrincipals.entries()) {
        if (until <= now) this.revokedPrincipals.delete(pid);
      }
      for (const [key, timestamps] of this.mintWindow.entries()) {
        const recent = timestamps.filter((t) => now - t < 60_000);
        if (recent.length === 0) {
          this.mintWindow.delete(key);
        } else {
          this.mintWindow.set(key, recent);
        }
      }
    }, 60_000).unref();
  }

  private getSigningKey(): Buffer {
    const configured = process.env.WS_TICKET_SECRET?.trim();
    if (configured && configured.length >= 16) {
      return crypto.createHash('sha256').update(configured).digest();
    }
    return crypto.createHmac('sha256', STAFF_SECRET).update('enamelsoft-ws-live-ticket-v1').digest();
  }

  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  public checkTicketMintRateLimit(key: string, maxPerMinute = 20): boolean {
    const now = Date.now();
    const existing = (this.mintWindow.get(key) || []).filter((t) => now - t < 60_000);
    if (existing.length >= maxPerMinute) {
      this.mintWindow.set(key, existing);
      return false;
    }
    existing.push(now);
    this.mintWindow.set(key, existing);
    return true;
  }

  public issueWsTicket(input: IssueWsTicketInput): {
    ticket: string;
    ticketId: string;
    expiresInSeconds: number;
    expiresAt: number;
    clinicId: string;
    purpose: WsTicketPurpose;
  } {
    const clinicId = typeof input.clinicId === 'string' ? input.clinicId.trim() : '';
    if (!clinicId) {
      throw new Error('Cannot issue a WebSocket ticket without an authoritative clinicId.');
    }

    const defaultTtl = parseInt(process.env.WS_TICKET_TTL_SECONDS || '45', 10);
    const requestedTtl = input.ttlSeconds ?? (Number.isFinite(defaultTtl) ? defaultTtl : 45);
    const expiresInSeconds = Math.max(5, Math.min(120, Math.floor(requestedTtl)));
    const now = Date.now();
    const expiresAt = now + expiresInSeconds * 1000;
    const sessionExpiresAt = Math.max(expiresAt, input.sessionExpiresAt ?? now + 60 * 60 * 1000);
    const purpose: WsTicketPurpose =
      input.purpose === 'voice_outbound_recall' ? 'voice_outbound_recall' : 'voice_live_sandbox';
    const jti = crypto.randomBytes(16).toString('hex');

    const claims: WsTicketClaims = {
      v: 1,
      jti,
      pt: input.principalType,
      pid: input.principalId,
      r: input.role,
      c: clinicId,
      ...(Array.isArray(input.allowedClinicIds) && input.allowedClinicIds.length > 0
        ? { cs: input.allowedClinicIds }
        : {}),
      ...(input.isDemoSandbox ? { demo: true } : {}),
      pur: purpose,
      iat: now,
      exp: expiresAt,
      sexp: sessionExpiresAt,
    };

    const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const sigB64 = crypto.createHmac('sha256', this.getSigningKey()).update(payloadB64).digest('base64url');
    return {
      ticket: `wst.${payloadB64}.${sigB64}`,
      ticketId: jti,
      expiresInSeconds,
      expiresAt,
      clinicId,
      purpose,
    };
  }

  public revokeTicket(jti: string, ttlMs = 120_000): void {
    if (jti) {
      this.revokedTickets.set(jti, Date.now() + ttlMs);
    }
  }

  public revokePrincipalSessions(principalId: string, ttlMs = 12 * 60 * 60 * 1000): void {
    if (principalId) {
      this.revokedPrincipals.set(principalId, Date.now() + ttlMs);
    }
  }

  public isRevoked(jti: string, principalId: string, issuedAt: number): boolean {
    const now = Date.now();
    const ticketExp = this.revokedTickets.get(jti);
    if (ticketExp && ticketExp > now) return true;

    const principalRevokedUntil = this.revokedPrincipals.get(principalId);
    if (principalRevokedUntil && principalRevokedUntil > now) {
      // Any ticket issued at or before revocation was recorded is considered revoked
      return issuedAt <= principalRevokedUntil;
    }
    return false;
  }

  public getAllowedOrigins(req?: IncomingMessage): Set<string> {
    const allowlist = new Set<string>();
    const rawList =
      process.env.WS_ALLOWED_ORIGINS ||
      process.env.ALLOWED_ORIGINS ||
      config.cors.allowedOrigins.join(',');

    for (const entry of rawList.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed || trimmed === '*') continue; // Never allow wildcard origins
      try {
        const parsed = new URL(trimmed);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
          allowlist.add(parsed.origin);
        }
      } catch {
        // Ignore malformed configured origin entries rather than failing open
      }
    }

    const isProd = process.env.NODE_ENV === 'production';
    const strictOnly = process.env.WS_STRICT_ORIGIN_ONLY === 'true';
    if (!isProd && !strictOnly) {
      const localPort = req?.socket?.localPort;
      if (localPort) {
        allowlist.add(`http://localhost:${localPort}`);
        allowlist.add(`http://127.0.0.1:${localPort}`);
      }
      for (const devOrigin of [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        'http://localhost:4000',
        'http://127.0.0.1:4000',
        'http://localhost:5173',
        'http://127.0.0.1:5173',
      ]) {
        allowlist.add(devOrigin);
      }
    }

    // Permit same-host tunnel / local reverse-proxy origins (strictly CSWSH-safe since Origin must match request Host)
    if (!strictOnly && req) {
      const rawHost =
        (typeof req.headers['x-forwarded-host'] === 'string' && req.headers['x-forwarded-host'].split(',')[0].trim()) ||
        (typeof req.headers.host === 'string' && req.headers.host.trim()) ||
        '';
      if (rawHost && !/\s/.test(rawHost) && !rawHost.includes('/')) {
        const hostOnly = rawHost.split(':')[0].toLowerCase();
        const isTunnelHost = hostOnly.endsWith('.trycloudflare.com') || hostOnly.endsWith('.ngrok-free.app');
        if (isTunnelHost || !isProd) {
          allowlist.add(`https://${rawHost}`);
          if (!isProd) {
            allowlist.add(`http://${rawHost}`);
          }
        }
      }
    }

    return allowlist;
  }

  public validateOrigin(rawOrigin: unknown, req?: IncomingMessage): { ok: true; origin: string } | { ok: false; reason: string } {
    if (typeof rawOrigin !== 'string') {
      return { ok: false, reason: 'Missing Origin header on WebSocket upgrade request.' };
    }
    const trimmed = rawOrigin.trim();
    if (!trimmed || trimmed.toLowerCase() === 'null') {
      return { ok: false, reason: 'Empty or "null" Origin header is not permitted.' };
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: 'Malformed Origin header.' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'Unsupported Origin protocol.' };
    }

    // Strict RFC 6454 origin normalization check (blocks trailing path, query, credentials, fragment)
    if (parsed.origin !== trimmed || parsed.origin === 'null') {
      return { ok: false, reason: 'Origin header must match strict scheme://host[:port] format.' };
    }

    const allowed = this.getAllowedOrigins(req);
    if (!allowed.has(parsed.origin)) {
      return { ok: false, reason: 'Origin is not in the configured WebSocket allowlist.' };
    }

    return { ok: true, origin: parsed.origin };
  }

  public consumeWsTicket(ticket: string): { ok: true; claims: WsTicketClaims } | { ok: false; statusCode: 401 | 403; error: string; message: string } {
    if (!ticket || typeof ticket !== 'string' || !ticket.startsWith('wst.')) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Unauthorized',
        message: 'A valid short-lived WebSocket ticket is required.',
      };
    }

    const parts = ticket.split('.');
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidTicket',
        message: 'Malformed WebSocket authentication ticket.',
      };
    }

    const expectedSig = crypto
      .createHmac('sha256', this.getSigningKey())
      .update(parts[1])
      .digest('base64url');
    if (!this.safeEqual(parts[2], expectedSig)) {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidTicketSignature',
        message: 'WebSocket ticket signature verification failed.',
      };
    }

    let claims: WsTicketClaims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidTicketPayload',
        message: 'Unable to parse WebSocket authentication ticket.',
      };
    }

    if (
      claims?.v !== 1 ||
      typeof claims.jti !== 'string' ||
      !claims.jti ||
      (claims.pt !== 'staff' && claims.pt !== 'patient') ||
      typeof claims.pid !== 'string' ||
      !claims.pid ||
      typeof claims.c !== 'string' ||
      !claims.c.trim() ||
      typeof claims.exp !== 'number' ||
      typeof claims.sexp !== 'number'
    ) {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidTicketClaims',
        message: 'WebSocket ticket claims are incomplete or invalid.',
      };
    }

    const now = Date.now();
    if (claims.exp <= now || claims.sexp <= now) {
      return {
        ok: false,
        statusCode: 401,
        error: 'TicketExpired',
        message: 'WebSocket authentication ticket has expired.',
      };
    }

    if (this.isRevoked(claims.jti, claims.pid, claims.iat)) {
      return {
        ok: false,
        statusCode: 401,
        error: 'TicketRevoked',
        message: 'WebSocket authentication ticket or session has been revoked.',
      };
    }

    const existingConsume = this.consumedTickets.get(claims.jti);
    if (existingConsume && existingConsume > now) {
      return {
        ok: false,
        statusCode: 401,
        error: 'TicketReplayed',
        message: 'Single-use WebSocket ticket has already been redeemed.',
      };
    }

    // Consume atomically in-process before returning verified claims
    this.consumedTickets.set(claims.jti, claims.exp);
    return { ok: true, claims };
  }

  public verifyWsUpgradeRequest(req: IncomingMessage): WsUpgradeVerifyResult {
    // 1. Validate strict Origin allowlist before inspecting credentials
    const originCheck = this.validateOrigin(req.headers.origin, req);
    if (!originCheck.ok) {
      return {
        ok: false,
        statusCode: 403,
        error: 'ForbiddenOrigin',
        message: originCheck.reason,
      };
    }

    // 2. Parse URL query parameters safely
    let searchParams = new URLSearchParams();
    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      searchParams = parsedUrl.searchParams;
    } catch {
      return {
        ok: false,
        statusCode: 401,
        error: 'MalformedRequestUrl',
        message: 'Malformed WebSocket upgrade URL.',
      };
    }

    // Never permit long-lived bearer/API keys in URL query parameters
    for (const forbiddenQueryKey of ['token', 'apiKey', 'api_key', 'staffKey', 'staff_key', 'secret', 'password']) {
      if (searchParams.has(forbiddenQueryKey)) {
        return {
          ok: false,
          statusCode: 401,
          error: 'CredentialInUrlForbidden',
          message: 'Bearer credentials and API keys must not be sent in WebSocket URLs. Use a single-use ticket.',
        };
      }
    }

    const headerTicket = typeof req.headers['x-ws-ticket'] === 'string' ? req.headers['x-ws-ticket'].trim() : '';
    const queryTicket = searchParams.get('ticket')?.trim() || '';
    const ticket = queryTicket || headerTicket;

    if (!ticket) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Authenticated single-use WebSocket ticket required for /api/v1/voice/live-ws.',
      };
    }

    // 3. Verify and consume single-use ticket
    const ticketCheck = this.consumeWsTicket(ticket);
    if (!ticketCheck.ok) {
      return ticketCheck;
    }

    const claims = ticketCheck.claims;
    const boundClinicId = claims.c.trim();

    // 4. Reject any query parameter attempting to spoof or switch clinicId
    const queryClinics = [
      searchParams.get('clinic'),
      searchParams.get('clinicId'),
      searchParams.get('tenantId'),
      searchParams.get('locationId'),
      searchParams.get('businessId'),
    ];
    for (const candidate of queryClinics) {
      if (candidate && candidate.trim() && candidate.trim() !== boundClinicId) {
        return {
          ok: false,
          statusCode: 403,
          error: 'CrossTenantForbidden',
          message: 'Query clinic parameter does not match the ticket-bound clinic tenant.',
        };
      }
    }

    if (claims.cs && claims.cs.length > 0 && !claims.cs.includes(boundClinicId)) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CrossTenantForbidden',
        message: 'Ticket clinic claim is outside authorized clinics for this principal.',
      };
    }

    return {
      ok: true,
      context: {
        principalType: claims.pt,
        principalId: claims.pid,
        role: claims.r,
        clinicId: boundClinicId,
        allowedClinicIds: claims.cs,
        isDemoSandbox: Boolean(claims.demo),
      purpose: claims.pur,
      ticketId: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      sessionExpiresAt: claims.sexp,
      authMethod: 'ticket',
    },
  };
}

  /**
   * Issues a short-lived, single-use HMAC-signed token embedded in TeXML <Stream url="...">.
   */
  public issueTelnyxStreamToken(input: {
    callControlId: string;
    clinicId: string;
    fromPhone?: string;
    ttlSeconds?: number;
  }): string {
    const ttl = Math.max(10, Math.min(180, Math.floor(input.ttlSeconds ?? 60)));
    const now = Date.now();
    const payload = {
      v: 2,
      jti: crypto.randomBytes(16).toString('hex'),
      ccid: input.callControlId,
      c: input.clinicId,
      ...(input.fromPhone ? { fp: input.fromPhone } : {}),
      iat: now,
      exp: now + ttl * 1000,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = crypto
      .createHmac('sha256', this.getSigningKey())
      .update(`telnyx:${payloadB64}`)
      .digest('base64url');
    return `tst.${payloadB64}.${sigB64}`;
  }

  /**
   * Verifies and consumes a single-use Telnyx Media Stream WebSocket token.
   */
  public consumeTelnyxStreamToken(
    token: string
  ):
    | { ok: true; callControlId: string; clinicId: string; fromPhone?: string }
    | { ok: false; statusCode: 401; error: string; message: string } {
    if (!token || typeof token !== 'string' || !token.startsWith('tst.')) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Missing or invalid Telnyx media stream token.',
      };
    }

    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidStreamToken',
        message: 'Malformed Telnyx media stream token.',
      };
    }

    const expectedSig = crypto
      .createHmac('sha256', this.getSigningKey())
      .update(`telnyx:${parts[1]}`)
      .digest('base64url');
    if (!this.safeEqual(parts[2], expectedSig)) {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidStreamTokenSignature',
        message: 'Telnyx media stream token signature mismatch.',
      };
    }

    let claims: any;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidStreamTokenPayload',
        message: 'Unable to decode Telnyx stream token payload.',
      };
    }

    if (
      claims?.v !== 2 ||
      typeof claims.jti !== 'string' ||
      !claims.jti ||
      typeof claims.ccid !== 'string' ||
      !claims.ccid ||
      typeof claims.c !== 'string' ||
      !claims.c.trim() ||
      typeof claims.exp !== 'number'
    ) {
      return {
        ok: false,
        statusCode: 401,
        error: 'InvalidStreamTokenClaims',
        message: 'Telnyx stream token claims are incomplete.',
      };
    }

    const now = Date.now();
    if (claims.exp <= now) {
      return {
        ok: false,
        statusCode: 401,
        error: 'StreamTokenExpired',
        message: 'Telnyx media stream token has expired.',
      };
    }

    const replayKey = `tst:${claims.jti}`;
    const existing = this.consumedTickets.get(replayKey);
    if (existing && existing > now) {
      return {
        ok: false,
        statusCode: 401,
        error: 'StreamTokenReplayed',
        message: 'Telnyx media stream token has already been used.',
      };
    }
    this.consumedTickets.set(replayKey, claims.exp);

    return {
      ok: true,
      callControlId: claims.ccid,
      clinicId: claims.c.trim(),
      fromPhone: typeof claims.fp === 'string' ? claims.fp : undefined,
    };
  }
}

export const wsAuthService = new WsAuthService();
