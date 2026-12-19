import { Router, Request, Response } from 'express';
import crypto from 'node:crypto';
import {
  createStaffSessionToken,
  DEMO_SYNTHETIC_CLINIC_ID,
  requireAdminAuth,
  requireStaffOrDoctorAuth,
} from '../middleware/auth.middleware.js';
import { STAFF_SECRET } from '../config/security-secrets.js';
import { staffUserStore, ManagedStaffRole } from '../services/security/staff-user.store.js';

const router = Router();

// Brute-force protection: max 8 failed attempts per IP per 15 minutes
const failures = new Map<string, { count: number; first: number }>();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 8;

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function recordFailedAttempt(ip: string, now: number): void {
  const rec = failures.get(ip);
  const fresh = !rec || now - rec.first >= WINDOW_MS;
  failures.set(ip, { count: fresh ? 1 : rec!.count + 1, first: fresh ? now : rec!.first });
}

/**
 * POST /api/v1/auth/staff-login  { email?, password }
 * - Preferred multi-clinic mode: `{ email, password }` authenticates against per-clinic scrypt-hashed
 *   users in `staffUserStore` and issues a session token strictly bound to that user's `clinicId` & `role`.
 * - Single-tenant legacy mode: `{ password }` (when `email` is omitted and `REQUIRE_PER_CLINIC_STAFF_LOGIN !== 'true'`)
 *   validates against `STAFF_PASSWORD` (fallback `STAFF_SECRET`).
 */
router.post('/staff-login', (req: Request, res: Response) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const rec = failures.get(ip);
  if (rec && now - rec.first < WINDOW_MS && rec.count >= MAX_FAILS) {
    return res.status(429).json({ success: false, error: 'Too many attempts. Try again in 15 minutes.' });
  }

  const emailRaw =
    typeof req.body?.email === 'string'
      ? req.body.email.trim()
      : typeof req.body?.username === 'string'
      ? req.body.username.trim()
      : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const isProd = process.env.NODE_ENV === 'production';

  // 1. Per-Clinic Scrypt Staff Authentication (email + password)
  if (emailRaw) {
    const user = staffUserStore.authenticate(emailRaw, password);
    if (!user) {
      recordFailedAttempt(ip, now);
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }

    failures.delete(ip);
    const { token, expiresAt } = createStaffSessionToken(user.name, {
      kind: 'staff',
      role: user.role,
      clinicId: user.clinicId,
      allowedClinicIds: user.allowedClinicIds,
    });
    res.setHeader('Set-Cookie', [
      `enamelsoft_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
      `apex_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
    ]);
    return res.json({
      success: true,
      token,
      expiresAt,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        clinicId: user.clinicId,
        allowedClinicIds: user.allowedClinicIds,
      },
    });
  }

  // 2. Enforce per-clinic email login when explicitly required
  if (process.env.REQUIRE_PER_CLINIC_STAFF_LOGIN === 'true') {
    return res.status(400).json({
      success: false,
      error: 'EmailRequired',
      message: 'Clinic staff email and password are required.',
    });
  }

  // 3. Single-tenant fallback (password-only mode)
  const expected = (process.env.STAFF_PASSWORD || '').trim() || STAFF_SECRET;
  if (!password || !safeEqual(password, expected)) {
    recordFailedAttempt(ip, now);
    return res.status(401).json({ success: false, error: 'Incorrect password.' });
  }

  failures.delete(ip);
  const defaultClinicId = process.env.STAFF_DEFAULT_CLINIC_ID?.trim() || undefined;
  const { token, expiresAt } = createStaffSessionToken('Clinic Staff', {
    kind: 'staff',
    role: 'staff',
    ...(defaultClinicId ? { clinicId: defaultClinicId } : {}),
  });
  res.setHeader('Set-Cookie', [
    `enamelsoft_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
    `apex_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
  ]);
  res.json({ success: true, token, expiresAt });
});

/**
 * GET /api/v1/auth/staff-users (Super-Admin ONLY)
 * Lists per-clinic staff accounts (never exposes password hashes).
 */
router.get('/staff-users', requireAdminAuth, (req: Request, res: Response) => {
  const clinicId = typeof req.query.clinicId === 'string' ? req.query.clinicId.trim() : undefined;
  const users = staffUserStore.listUsers(clinicId);
  res.status(200).json({ success: true, count: users.length, users });
});

/**
 * POST /api/v1/auth/staff-users (Super-Admin ONLY)
 * Provisions or updates an isolated per-clinic staff user with scrypt-hashed password.
 */
router.post('/staff-users', requireAdminAuth, (req: Request, res: Response) => {
  try {
    const { email, name, clinicId, allowedClinicIds, role, password, active } = req.body || {};
    const user = staffUserStore.upsertUser({
      email: String(email || ''),
      name: String(name || ''),
      clinicId: String(clinicId || ''),
      allowedClinicIds: Array.isArray(allowedClinicIds) ? allowedClinicIds : undefined,
      role: (role || 'front_desk') as ManagedStaffRole,
      password: String(password || ''),
      active,
    });
    res.status(201).json({ success: true, user });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Unable to save staff user.' });
  }
});

/**
 * DELETE /api/v1/auth/staff-users/:userId (Super-Admin ONLY)
 * Removes a clinic staff user account.
 */
router.delete('/staff-users/:userId', requireAdminAuth, (req: Request, res: Response) => {
  const userId = String(req.params.userId || '').trim();
  if (!userId) {
    return res.status(400).json({ success: false, error: 'userId is required.' });
  }
  const deleted = staffUserStore.deleteUser(userId);
  if (!deleted) {
    return res.status(404).json({ success: false, error: 'Staff user not found.' });
  }
  res.status(200).json({ success: true, deleted: true, userId });
});

/**
 * POST /api/v1/auth/register  { name, email, password, workspaceName? }
 * Self-serve workspace signup: provisions an isolated tenant and scrypt-hashed admin user.
 * Controlled by ALLOW_PUBLIC_SIGNUP (enabled by default in dev; set 'false' to lock down).
 */
router.post('/register', (req: Request, res: Response) => {
  if (process.env.ALLOW_PUBLIC_SIGNUP === 'false') {
    return res.status(403).json({
      success: false,
      error: 'SignupDisabled',
      message: 'Public workspace signup is disabled. Contact your administrator.',
    });
  }

  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const workspaceName =
    typeof req.body?.workspaceName === 'string' && req.body.workspaceName.trim()
      ? req.body.workspaceName.trim()
      : `${name || 'Dial247'} Workspace`;

  if (!name || !email || !email.includes('@') || password.length < 8) {
    return res.status(400).json({
      success: false,
      error: 'ValidationError',
      message: 'Name, valid email, and password (minimum 8 characters) are required.',
    });
  }

  const slug = workspaceName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'workspace';
  const tenantId = `${slug}-${crypto.randomBytes(3).toString('hex')}`;

  try {
    const user = staffUserStore.upsertUser({
      email,
      name,
      clinicId: tenantId,
      allowedClinicIds: [tenantId],
      role: 'admin',
      password,
      active: true,
    });

    const isProd = process.env.NODE_ENV === 'production';
    const { token, expiresAt } = createStaffSessionToken(user.name, {
      kind: 'staff',
      role: user.role,
      clinicId: tenantId,
      allowedClinicIds: [tenantId],
    });

    res.setHeader('Set-Cookie', [
      `dial247_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
      `enamelsoft_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
    ]);

    return res.status(201).json({
      success: true,
      token,
      expiresAt,
      workspaceName,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        clinicId: tenantId,
        allowedClinicIds: [tenantId],
      },
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: 'RegistrationFailed',
      message: err?.message || 'Unable to register workspace.',
    });
  }
});

/**
 * GET /api/v1/auth/me
 * Returns the authenticated staff user/session profile.
 */
router.get('/me', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  res.json({
    success: true,
    staff: req.staff || null,
  });
});

/**
 * POST /api/v1/auth/logout
 * Clears auth cookies.
 */
router.post('/logout', (_req: Request, res: Response) => {
  res.setHeader('Set-Cookie', [
    'dial247_staff_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    'enamelsoft_staff_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    'apex_staff_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  ]);
  res.json({ success: true });
});

/**
 * POST /api/v1/auth/demo-session
 * Issues a short-lived, cryptographically signed HMAC demo-sandbox session token.
 * Disabled by default in production (`NODE_ENV=production`) unless `DEMO_SANDBOX_ENABLED=true`.
 */
router.post('/demo-session', (_req: Request, res: Response) => {
  const isProd = process.env.NODE_ENV === 'production';
  const demoAllowed = isProd
    ? process.env.DEMO_SANDBOX_ENABLED === 'true'
    : process.env.DEMO_SANDBOX_ENABLED !== 'false';

  if (!demoAllowed) {
    return res.status(403).json({
      success: false,
      error: 'DemoSandboxDisabled',
      message: 'Demo sandbox session issuance is disabled. Please authenticate via /api/v1/auth/staff-login.',
    });
  }

  const { token, expiresAt } = createStaffSessionToken('Demo Practice Evaluator', {
    kind: 'demo',
    clinicId: DEMO_SYNTHETIC_CLINIC_ID,
  });
  res.setHeader('Set-Cookie', [
    `enamelsoft_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
    `apex_staff_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isProd ? '; Secure' : ''}`,
  ]);
  res.json({
    success: true,
    token,
    expiresAt,
    syntheticSandboxOnly: true,
    clinicId: DEMO_SYNTHETIC_CLINIC_ID,
  });
});

export default router;
