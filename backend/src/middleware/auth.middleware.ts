import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import { ADMIN_SECRET, STAFF_SECRET } from '../config/security-secrets.js';
import { clinicProfileService } from '../services/config/clinic-profile.service.js';
import { tenantStorage, getRequestClinicId } from './tenant.middleware.js';

export { ADMIN_SECRET, STAFF_SECRET };

// In-memory cache for webhook replay prevention (5-minute TTL)
const processedWebhookIds = new Map<string, number>();

// Clean up expired webhook IDs every 2 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, timestamp] of processedWebhookIds.entries()) {
    if (now - timestamp > 5 * 60 * 1000) {
      processedWebhookIds.delete(id);
    }
  }
}, 2 * 60 * 1000).unref();

export interface StaffSessionPayload {
  staffId: string;
  role: 'doctor' | 'staff' | 'admin' | 'dso_executive' | 'lead_dentist' | 'front_desk' | 'billing_coordinator';
  name: string;
  locationId?: string;
  allowedClinicIds?: string[];
  isDemoSandbox?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      staff?: StaffSessionPayload;
      isAdmin?: boolean;
    }
  }
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks on API secrets
 */
function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const STAFF_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h
export const STAFF_SESSION_VERSION = 2;
export const DEMO_SYNTHETIC_CLINIC_ID = 'clinic-demo-sandbox';
export const SYNTHETIC_DEMO_CLINIC_IDS = new Set<string>([
  'clinic-demo-sandbox',
  'demo-sandbox',
]);

export type StaffSessionKind = 'staff' | 'demo';
export type StaffSessionRole = StaffSessionPayload['role'] | 'demo';

const ROLE_RANK: Record<StaffSessionRole, number> = {
  demo: 0,
  front_desk: 1,
  billing_coordinator: 1,
  staff: 2,
  doctor: 3,
  lead_dentist: 3,
  dso_executive: 4,
  admin: 5,
};

interface ParsedStaffSessionToken {
  version: number;
  kind: StaffSessionKind;
  role: StaffSessionRole;
  name: string;
  clinicId?: string;
  allowedClinicIds?: string[];
  expiresAt: number;
}

function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

function isDemoSandboxAllowed(): boolean {
  return isProductionEnv()
    ? process.env.DEMO_SANDBOX_ENABLED === 'true'
    : process.env.DEMO_SANDBOX_ENABLED !== 'false';
}

function isKnownRole(role: unknown): role is StaffSessionRole {
  return typeof role === 'string' && Object.prototype.hasOwnProperty.call(ROLE_RANK, role);
}

function isAllowedSyntheticClinicId(candidate: string): boolean {
  const normalized = candidate.trim();
  if (!SYNTHETIC_DEMO_CLINIC_IDS.has(normalized)) return false;
  const registeredClinics = clinicProfileService.listClinics();
  return !registeredClinics.some((c) => c.id === normalized || c.slug === normalized);
}

/**
 * Creates a signed, versioned, expiring staff or demo-sandbox session token (HMAC-SHA256, keyed with STAFF_SECRET).
 * Version 2 tokens invalidate all pre-fix v1 session tokens and carry an explicit signed role claim.
 */
export function createStaffSessionToken(
  name: string = 'Clinic Staff',
  options?: {
    kind?: StaffSessionKind;
    role?: StaffSessionRole;
    clinicId?: string;
    allowedClinicIds?: string[];
    ttlMs?: number;
  }
): { token: string; expiresAt: number } {
  const kind: StaffSessionKind = options?.kind || 'staff';
  // Demo tokens can never hold staff/doctor/admin roles
  const role: StaffSessionRole = kind === 'demo' ? 'demo' : (options?.role && options.role !== 'demo' ? options.role : 'staff');
  const ttlMs = options?.ttlMs ?? STAFF_SESSION_TTL_MS;
  const expiresAt = Date.now() + ttlMs;
  const payloadObj: Record<string, any> = {
    v: STAFF_SESSION_VERSION,
    k: kind,
    r: role,
    n: name,
    e: expiresAt,
    j: crypto.randomBytes(8).toString('hex'),
  };
  if (options?.clinicId) {
    payloadObj.c = options.clinicId;
  }
  if (Array.isArray(options?.allowedClinicIds) && options!.allowedClinicIds!.length > 0) {
    payloadObj.cs = options!.allowedClinicIds;
  }
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', STAFF_SECRET).update(payload).digest('base64url');
  return { token: `sess.${payload}.${sig}`, expiresAt };
}

function parseVerifiedStaffSessionToken(candidate: string): ParsedStaffSessionToken | null {
  if (!candidate.startsWith('sess.')) return null;
  const parts = candidate.split('.');
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac('sha256', STAFF_SECRET).update(parts[1]).digest('base64url');
  if (!safeCompare(parts[2], expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    // Reject all pre-fix v1 tokens (missing v: 2, kind, or signed role)
    if (parsed?.v !== STAFF_SESSION_VERSION) return null;
    if (parsed?.k !== 'staff' && parsed?.k !== 'demo') return null;
    if (!isKnownRole(parsed?.r)) return null;
    if (parsed.k === 'demo' && parsed.r !== 'demo') return null;
    if (parsed.k === 'staff' && parsed.r === 'demo') return null;
    if (typeof parsed?.e !== 'number' || parsed.e <= Date.now()) return null;

    // If demo sandbox is disabled (default in production), reject all demo tokens immediately
    if (parsed.k === 'demo' && !isDemoSandboxAllowed()) {
      return null;
    }

    return {
      version: parsed.v,
      kind: parsed.k,
      role: parsed.r,
      name: typeof parsed.n === 'string' && parsed.n ? parsed.n : 'Clinic Staff',
      clinicId: typeof parsed.c === 'string' ? parsed.c : undefined,
      allowedClinicIds: Array.isArray(parsed.cs)
        ? parsed.cs.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
        : undefined,
      expiresAt: parsed.e,
    };
  } catch {
    return null;
  }
}

function verifyStaffSessionToken(candidate: string): boolean {
  return parseVerifiedStaffSessionToken(candidate) !== null;
}

function extractSessionCookie(req: Request): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [k, v] = part.trim().split('=');
    if ((k === 'enamelsoft_staff_session' || k === 'apex_staff_session') && v) {
      return decodeURIComponent(v);
    }
  }
  return undefined;
}

export function isValidStaffOrAdminKey(candidate: string): boolean {
  // Dev bypass tokens are strictly prohibited in production mode
  if (!isProductionEnv() && (candidate === 'dev-bypass' || candidate === 'enamelsoft-demo-staff')) {
    return true;
  }
  return (
    safeCompare(candidate, STAFF_SECRET) ||
    safeCompare(candidate, ADMIN_SECRET) ||
    verifyStaffSessionToken(candidate)
  );
}

export function isValidAdminKey(candidate: string): boolean {
  if (safeCompare(candidate, ADMIN_SECRET)) return true;
  const parsed = parseVerifiedStaffSessionToken(candidate);
  // Only explicitly authorized administrator sessions (never normal staff or demo sessions) qualify
  return Boolean(parsed && parsed.kind === 'staff' && parsed.role === 'admin');
}

function extractCandidateCredential(req: Request): string | undefined {
  const headerKey =
    req.headers['x-staff-key'] ||
    req.headers['x-staff-api-key'] ||
    req.headers['x-admin-key'] ||
    extractSessionCookie(req);
  if (headerKey) return String(headerKey);
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.split(' ')[1];
  }
  return undefined;
}

function resolveAuthoritativeRole(credential: string): StaffSessionRole {
  if (safeCompare(credential, ADMIN_SECRET)) return 'admin';
  const parsed = parseVerifiedStaffSessionToken(credential);
  if (parsed) return parsed.role;
  return 'staff';
}

function checkClientRoleEscalation(req: Request, res: Response, authoritativeRole: StaffSessionRole): boolean {
  const rawHeader = req.headers['x-staff-role'];
  if (rawHeader === undefined) return true;
  const requestedRole = String(rawHeader).trim();
  if (!requestedRole) return true;

  const effectiveAuthRole: StaffSessionRole = authoritativeRole === 'demo' ? 'staff' : authoritativeRole;
  if (!isKnownRole(requestedRole) || requestedRole !== effectiveAuthRole) {
    res.status(403).json({
      success: false,
      error: 'RoleEscalationForbidden',
      message: 'Client-supplied role headers cannot alter or escalate authenticated privileges.',
    });
    return false;
  }
  return true;
}

function enforceDemoSandboxIsolation(
  req: Request,
  res: Response,
  parsed: ParsedStaffSessionToken
): { ok: true; effectiveClinicId: string } | { ok: false } {
  // 1. Validate the signed token's own clinicId claim
  if (parsed.clinicId && !isAllowedSyntheticClinicId(parsed.clinicId)) {
    res.status(403).json({
      success: false,
      error: 'DemoSandboxIsolation',
      message: 'Demo sandbox token clinic claim is not a permitted synthetic sandbox.',
    });
    return { ok: false };
  }

  // 2. Collect and validate every tenant identifier across headers, query, body, and route params
  const candidateTenants: Array<unknown> = [
    req.headers['x-clinic-id'],
    req.headers['x-location-id'],
    req.headers['x-demo-clinic'],
    req.headers['x-business-id'],
    req.headers['x-tenant-id'],
    req.query?.clinic,
    req.query?.clinicId,
    req.query?.locationId,
    req.query?.businessId,
    req.query?.tenantId,
    req.body?.clinic,
    req.body?.clinicId,
    req.body?.locationId,
    req.body?.businessId,
    req.body?.tenantId,
    req.params?.clinicId,
    req.params?.locationId,
    req.params?.businessId,
    req.params?.tenantId,
  ];

  let requestedSyntheticClinic: string | undefined;
  for (const raw of candidateTenants) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!isAllowedSyntheticClinicId(trimmed)) {
      res.status(403).json({
        success: false,
        error: 'DemoSandboxIsolation',
        message: 'Demo sandbox sessions are restricted to synthetic sandbox data only and cannot access live clinic tenants.',
      });
      return { ok: false };
    }
    if (!requestedSyntheticClinic) {
      requestedSyntheticClinic = trimmed;
    }
  }

  const effectiveClinicId = requestedSyntheticClinic || parsed.clinicId || DEMO_SYNTHETIC_CLINIC_ID;
  if (!isAllowedSyntheticClinicId(effectiveClinicId)) {
    res.status(403).json({
      success: false,
      error: 'DemoSandboxIsolation',
      message: 'Effective demo sandbox tenant is not a permitted synthetic sandbox.',
    });
    return { ok: false };
  }

  const store = tenantStorage.getStore();
  if (store) {
    store.clinicId = effectiveClinicId;
    store.actorId = 'demo-evaluator';
  }
  return { ok: true, effectiveClinicId };
}

function extractRequestedClinicId(req: Request): string | undefined {
  const candidates: Array<unknown> = [
    req.headers['x-clinic-id'],
    req.headers['x-location-id'],
    req.headers['x-demo-clinic'],
    req.headers['x-business-id'],
    req.headers['x-tenant-id'],
    req.query?.clinicId,
    req.query?.clinic,
    req.body?.clinicId,
    req.body?.clinic,
    req.params?.clinicId,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim();
    }
  }
  return undefined;
}

function resolveAndEnforceStaffTenant(
  req: Request,
  res: Response,
  credential: string,
  parsed: ParsedStaffSessionToken | null,
  authoritativeRole: StaffSessionRole
): { ok: true; effectiveClinicId?: string; allowedClinicIds?: string[] } | { ok: false } {
  const requestedClinic = extractRequestedClinicId(req);
  const store = tenantStorage.getStore();

  // 1. Explicitly authorized multi-clinic roles: ADMIN_SECRET, admin, dso_executive
  if (safeCompare(credential, ADMIN_SECRET) || authoritativeRole === 'admin' || authoritativeRole === 'dso_executive') {
    if (
      authoritativeRole === 'dso_executive' &&
      requestedClinic &&
      parsed?.allowedClinicIds &&
      parsed.allowedClinicIds.length > 0 &&
      !parsed.allowedClinicIds.includes(requestedClinic)
    ) {
      res.status(403).json({
        success: false,
        error: 'CrossTenantForbidden',
        message: 'DSO executive session is not authorized for the requested clinic tenant.',
      });
      return { ok: false };
    }
    const effective = requestedClinic || parsed?.clinicId;
    if (store) {
      store.clinicId = effective;
      store.actorId = parsed ? `staff:${parsed.name}` : 'admin_secret';
    }
    return { ok: true, effectiveClinicId: effective, allowedClinicIds: parsed?.allowedClinicIds };
  }

  // 2. Clinic-scoped signed staff token
  const tokenClinics =
    parsed?.allowedClinicIds && parsed.allowedClinicIds.length > 0
      ? parsed.allowedClinicIds
      : parsed?.clinicId
      ? [parsed.clinicId]
      : undefined;

  if (tokenClinics) {
    if (requestedClinic && !tokenClinics.includes(requestedClinic)) {
      res.status(403).json({
        success: false,
        error: 'CrossTenantForbidden',
        message: 'Authenticated staff session is not authorized for the requested clinic tenant.',
      });
      return { ok: false };
    }
    const effective = requestedClinic || tokenClinics[0];
    if (store) {
      store.clinicId = effective;
      store.actorId = parsed?.name ? `staff:${parsed.name}` : 'staff_session';
    }
    return { ok: true, effectiveClinicId: effective, allowedClinicIds: tokenClinics };
  }

  // 3. Global STAFF_SECRET or unscoped staff session: cannot select/switch clinics or access tenant-protected stores
  if (requestedClinic) {
    res.status(403).json({
      success: false,
      error: 'CrossTenantForbidden',
      message: 'Unscoped static STAFF_SECRET or unscoped staff credentials cannot access or switch clinic tenants.',
    });
    return { ok: false };
  }

  // Fail closed on tenant-scoped services: leave store.clinicId undefined
  if (store) {
    store.clinicId = undefined;
  }
  return {
    ok: true,
    effectiveClinicId: undefined,
    allowedClinicIds: undefined,
  };
}

/**
 * Middleware: Enforces staff or doctor authorization (or admin)
 */
export function requireStaffOrDoctorAuth(req: Request, res: Response, next: NextFunction) {
  const credential = extractCandidateCredential(req);

  if (credential && isValidStaffOrAdminKey(credential)) {
    const parsed = parseVerifiedStaffSessionToken(credential);
    const authoritativeRole = resolveAuthoritativeRole(credential);
    if (!checkClientRoleEscalation(req, res, authoritativeRole)) return;

    if (parsed?.kind === 'demo') {
      const iso = enforceDemoSandboxIsolation(req, res, parsed);
      if (!iso.ok) return;
      req.staff = {
        staffId: 'demo-evaluator',
        role: 'staff',
        name: parsed.name,
        locationId: iso.effectiveClinicId,
        allowedClinicIds: [iso.effectiveClinicId],
        isDemoSandbox: true,
      };
      return next();
    }

    const tenantAuth = resolveAndEnforceStaffTenant(req, res, credential, parsed, authoritativeRole);
    if (!tenantAuth.ok) return;

    const leadDoctor = tenantAuth.effectiveClinicId
      ? clinicProfileService.getLeadDoctorName(tenantAuth.effectiveClinicId)
      : 'Authorized Clinic Staff';

    req.staff = {
      staffId: 'staff-sys-01',
      role: authoritativeRole === 'demo' ? 'staff' : authoritativeRole,
      name: leadDoctor,
      locationId: tenantAuth.effectiveClinicId,
      allowedClinicIds: tenantAuth.allowedClinicIds,
    };
    return next();
  }

  return res.status(403).json({
    success: false,
    error: 'Forbidden',
    message: 'Clinical staff or doctor authorization required to access this endpoint.',
  });
}

/**
 * Middleware: Enforces clinic administrator privileges
 */
export function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  const adminKey =
    req.headers['x-admin-key'] ||
    req.headers['x-staff-key'] ||
    extractSessionCookie(req) ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : undefined);

  if (!adminKey || !isValidAdminKey(String(adminKey))) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden',
      message: 'Super-admin privileges required to modify clinic configurations.',
    });
  }

  req.isAdmin = true;
  next();
}

/**
 * Middleware: Enforces that the caller is either the patient themselves OR an authorized staff member
 */
export function requirePatientOwnerOrStaff(req: Request, res: Response, next: NextFunction) {
  const targetPatientId = req.params.patientId || req.params.id || req.body?.patientId;
  const leadDoctor = clinicProfileService.getLeadDoctorName();

  // 1. Check if authenticated staff or demo sandbox session
  const credential = extractCandidateCredential(req);
  if (credential && isValidStaffOrAdminKey(credential)) {
    const parsed = parseVerifiedStaffSessionToken(credential);
    const authoritativeRole = resolveAuthoritativeRole(credential);
    if (!checkClientRoleEscalation(req, res, authoritativeRole)) return;

    if (parsed?.kind === 'demo') {
      const iso = enforceDemoSandboxIsolation(req, res, parsed);
      if (!iso.ok) return;
      req.staff = {
        staffId: 'demo-evaluator',
        role: 'staff',
        name: parsed.name,
        locationId: iso.effectiveClinicId,
        isDemoSandbox: true,
      };
      return next();
    }
    const tenantAuth = resolveAndEnforceStaffTenant(req, res, credential, parsed, authoritativeRole);
    if (!tenantAuth.ok) return;
    const scopedLeadDoctor = tenantAuth.effectiveClinicId
      ? clinicProfileService.getLeadDoctorName(tenantAuth.effectiveClinicId)
      : leadDoctor;

    req.staff = {
      staffId: 'staff-sys-01',
      role: authoritativeRole === 'demo' ? 'staff' : authoritativeRole,
      name: scopedLeadDoctor,
      locationId: tenantAuth.effectiveClinicId,
      allowedClinicIds: tenantAuth.allowedClinicIds,
    };
    return next();
  }

  return res.status(401).json({
    success: false,
    error: 'Unauthorized',
    message: 'Staff authentication required.',
  });
}

/**
 * Middleware: Prevents webhook replay attacks by checking unique event/message ID
 */
export function preventWebhookReplay(req: Request, res: Response, next: NextFunction) {
  const eventId =
    (req.headers['x-webhook-id'] as string) ||
    req.body?.id ||
    req.body?.data?.id ||
    req.body?.entry?.[0]?.id ||
    req.body?.messageId;

  if (eventId) {
    if (processedWebhookIds.has(eventId)) {
      console.warn(`[ReplayPrevention] Ignored duplicate webhook event ID: ${eventId}`);
      // Return 200 OK immediately so carrier stops retrying
      return res.status(200).json({ status: 'duplicate_ignored', eventId });
    }
    processedWebhookIds.set(eventId, Date.now());
  }

  next();
}
