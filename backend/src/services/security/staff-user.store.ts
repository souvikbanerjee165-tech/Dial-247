import crypto from 'node:crypto';
import { JsonCollection } from '../storage/json-store.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from './phi-store-crypto.helper.js';
import type { StaffSessionPayload } from '../../middleware/auth.middleware.js';

export type ManagedStaffRole = StaffSessionPayload['role'];

export interface StaffUserRecord {
  id: string;
  email: string;
  name: string;
  clinicId: string;
  allowedClinicIds?: string[];
  role: ManagedStaffRole;
  passwordHash: string;
  active: boolean;
  createdAtIso: string;
  updatedAtIso: string;
  lastLoginAtIso?: string;
}

export type PublicStaffUser = Omit<StaffUserRecord, 'passwordHash'>;

const ALLOWED_ROLES = new Set<ManagedStaffRole>([
  'front_desk',
  'billing_coordinator',
  'staff',
  'doctor',
  'lead_dentist',
  'dso_executive',
  'admin',
]);

const STAFF_USER_PHI_CONFIG: PhiStorePathConfig<StaffUserRecord> = {
  storeName: 'staff_users',
  getScope: (u, fallbackKey) => u.id || fallbackKey || 'default',
  paths: ['email', 'name', 'passwordHash'],
};

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

export function hashStaffPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyStaffPasswordHash(password: string, storedHash: string): boolean {
  if (!password || !storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export class StaffUserStore {
  private collection: JsonCollection<StaffUserRecord>;

  constructor(storeName: string = 'staff_users') {
    this.collection = new JsonCollection<StaffUserRecord>(storeName, {
      maxItems: 5000,
      beforePersist: (item) => encryptRecordPaths(item, STAFF_USER_PHI_CONFIG, item.id),
      afterLoad: (item) => decryptRecordPaths(item, STAFF_USER_PHI_CONFIG, item.id).value,
    });
  }

  public normalizeEmail(raw: string): string {
    return raw.trim().toLowerCase();
  }

  public toPublicUser(user: StaffUserRecord): PublicStaffUser {
    const { passwordHash: _omitted, ...safe } = user;
    return safe;
  }

  public listUsers(clinicId?: string): PublicStaffUser[] {
    const all = this.collection.all();
    const filtered = clinicId
      ? all.filter(
          (u) => u.clinicId === clinicId || (Array.isArray(u.allowedClinicIds) && u.allowedClinicIds.includes(clinicId))
        )
      : all;
    return filtered.map((u) => this.toPublicUser(u));
  }

  public findByEmail(email: string): StaffUserRecord | undefined {
    const normalized = this.normalizeEmail(email);
    if (!normalized) return undefined;
    return this.collection.all().find((u) => this.normalizeEmail(u.email) === normalized);
  }

  public hasAnyUsers(): boolean {
    return this.collection.all().some((u) => u.active);
  }

  public upsertUser(input: {
    email: string;
    name: string;
    clinicId: string;
    allowedClinicIds?: string[];
    role: ManagedStaffRole;
    password: string;
    active?: boolean;
  }): PublicStaffUser {
    const email = this.normalizeEmail(input.email || '');
    const name = (input.name || '').trim();
    const clinicId = (input.clinicId || '').trim();
    const role = input.role;
    const password = typeof input.password === 'string' ? input.password : '';

    if (!email || !email.includes('@')) {
      throw new Error('A valid staff email address is required.');
    }
    if (!name) {
      throw new Error('Staff full name is required.');
    }
    if (!clinicId) {
      throw new Error('A clinicId is required for every staff user.');
    }
    if (!ALLOWED_ROLES.has(role)) {
      throw new Error(`Invalid staff role "${String(role)}".`);
    }
    if (password.length < 10) {
      throw new Error('Staff password must be at least 10 characters.');
    }

    const allowedSet = new Set<string>([clinicId]);
    if (Array.isArray(input.allowedClinicIds)) {
      for (const id of input.allowedClinicIds) {
        if (typeof id === 'string' && id.trim()) allowedSet.add(id.trim());
      }
    }

    const existing = this.findByEmail(email);
    const nowIso = new Date().toISOString();
    const record: StaffUserRecord = {
      id: existing?.id || `staff_${crypto.randomBytes(8).toString('hex')}`,
      email,
      name,
      clinicId,
      allowedClinicIds: Array.from(allowedSet),
      role,
      passwordHash: hashStaffPassword(password),
      active: input.active !== false,
      createdAtIso: existing?.createdAtIso || nowIso,
      updatedAtIso: nowIso,
      lastLoginAtIso: existing?.lastLoginAtIso,
    };

    this.collection.set(record);
    this.collection.flushNow();
    return this.toPublicUser(record);
  }

  public authenticate(email: string, password: string): PublicStaffUser | null {
    const user = this.findByEmail(email);
    if (!user || !user.active) return null;
    if (!verifyStaffPasswordHash(password, user.passwordHash)) return null;

    const updated: StaffUserRecord = {
      ...user,
      lastLoginAtIso: new Date().toISOString(),
    };
    this.collection.set(updated);
    this.collection.flushNow();
    return this.toPublicUser(updated);
  }

  public deleteUser(userId: string): boolean {
    const existed = Boolean(this.collection.get(userId));
    if (!existed) return false;
    this.collection.delete(userId);
    this.collection.flushNow();
    return true;
  }
}

export const staffUserStore = new StaffUserStore();
