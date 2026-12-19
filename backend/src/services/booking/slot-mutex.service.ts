import crypto from 'node:crypto';
import {
  computeSlotBucket,
  normalizeProviderId,
  resolveCanonicalBookingClinicId,
} from './slot-normalization.js';

interface SlotHoldRecord {
  key: string;
  clinicId: string;
  providerId: string;
  bucketIso: string;
  holderId: string;
  lockToken: string;
  expiresAt: number;
  createdAt: number;
}

export type ExternalSlotConflictChecker = (
  clinicId: string,
  providerId: string,
  slotBucketKey: string,
  excludeRecordId?: string
) => boolean;

export type LockAcquireResult =
  | {
      acquired: true;
      key: string;
      lockToken: string;
      clinicId: string;
      providerId: string;
      slotBucketKey: string;
    }
  | {
      acquired: false;
      reason: 'InvalidSlotParameters' | 'SlotLocked' | 'SlotAlreadyBooked';
      key?: string;
    };

/**
 * Process-local atomic booking mutex keyed by (clinicId, providerId, slotBucketKey).
 *
 * SINGLE-INSTANCE DEPLOYMENT LIMITATION:
 * Because persistence is file-backed (`JsonCollection` on local disk) and this lock table
 * lives in process memory, atomic mutual exclusion is guaranteed only within a single
 * Node.js server process. Scaling horizontally across multiple instances requires migrating
 * booking persistence and locking to a transactional database (e.g., PostgreSQL UNIQUE/EXCLUDE
 * constraints) or distributed lock store (Redis SET NX PX + Lua release).
 */
class SlotMutexService {
  private readonly holds = new Map<string, SlotHoldRecord>();
  private readonly defaultTtlMs = 90_000;
  private readonly externalConflictCheckers = new Map<string, ExternalSlotConflictChecker>();

  constructor() {
    setInterval(() => {
      this.purgeExpired();
    }, 30_000).unref();
  }

  private purgeExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.holds.entries()) {
      if (v.expiresAt <= now) {
        this.holds.delete(k);
      }
    }
  }

  public registerConflictChecker(name: string, checker: ExternalSlotConflictChecker): void {
    this.externalConflictCheckers.set(name, checker);
  }

  public buildKey(clinicId: string, providerId: string | undefined, startIso?: string): string | null {
    const rawClinic = typeof clinicId === 'string' ? clinicId.trim() : '';
    if (!rawClinic || !startIso) return null;
    const cleanClinic = resolveCanonicalBookingClinicId(rawClinic);
    const dt = new Date(startIso);
    if (Number.isNaN(dt.getTime())) return null;
    try {
      const { slotBucketKey } = computeSlotBucket(dt);
      const normProvider = normalizeProviderId(cleanClinic, providerId);
      return `${cleanClinic}::${normProvider}::${slotBucketKey}`;
    } catch {
      return null;
    }
  }

  public hasExternalConflict(
    clinicId: string,
    providerId: string,
    slotBucketKey: string,
    excludeRecordId?: string
  ): boolean {
    const cleanClinic = resolveCanonicalBookingClinicId(clinicId);
    for (const checker of this.externalConflictCheckers.values()) {
      try {
        if (checker(cleanClinic, providerId, slotBucketKey, excludeRecordId)) {
          return true;
        }
      } catch {
        // Fail closed if a conflict checker throws unexpectedly
        return true;
      }
    }
    return false;
  }

  /**
   * Fail-closed exclusive slot lock acquisition bound to (clinicId, providerId, 30-min bucket).
   */
  public tryAcquireLock(params: {
    clinicId: string;
    providerId?: string;
    startIso?: string;
    holderId: string;
    excludeRecordId?: string;
    ttlMs?: number;
  }): LockAcquireResult {
    this.purgeExpired();

    const rawClinic = typeof params.clinicId === 'string' ? params.clinicId.trim() : '';
    if (!rawClinic || !params.startIso || !params.holderId) {
      return { acquired: false, reason: 'InvalidSlotParameters' };
    }
    const cleanClinic = resolveCanonicalBookingClinicId(rawClinic);

    const dt = new Date(params.startIso);
    if (Number.isNaN(dt.getTime())) {
      return { acquired: false, reason: 'InvalidSlotParameters' };
    }

    let slotBucketKey: string;
    let normProvider: string;
    try {
      slotBucketKey = computeSlotBucket(dt).slotBucketKey;
      normProvider = normalizeProviderId(cleanClinic, params.providerId);
    } catch {
      return { acquired: false, reason: 'InvalidSlotParameters' };
    }

    const key = `${cleanClinic}::${normProvider}::${slotBucketKey}`;
    const now = Date.now();
    const existingHold = this.holds.get(key);
    if (existingHold && existingHold.expiresAt > now) {
      return { acquired: false, reason: 'SlotLocked', key };
    }

    if (this.hasExternalConflict(cleanClinic, normProvider, slotBucketKey, params.excludeRecordId)) {
      return { acquired: false, reason: 'SlotAlreadyBooked', key };
    }

    const lockToken = crypto.randomBytes(12).toString('hex');
    const ttlMs = Math.max(1000, params.ttlMs ?? this.defaultTtlMs);
    this.holds.set(key, {
      key,
      clinicId: cleanClinic,
      providerId: normProvider,
      bucketIso: slotBucketKey,
      holderId: params.holderId,
      lockToken,
      createdAt: now,
      expiresAt: now + ttlMs,
    });

    return {
      acquired: true,
      key,
      lockToken,
      clinicId: cleanClinic,
      providerId: normProvider,
      slotBucketKey,
    };
  }

  public releaseLock(key: string, lockToken?: string): boolean {
    const existing = this.holds.get(key);
    if (!existing) return false;
    if (lockToken && existing.lockToken !== lockToken) {
      return false;
    }
    return this.holds.delete(key);
  }

  public releaseBySlot(clinicId: string, providerId: string | undefined, startIso?: string, lockToken?: string): boolean {
    const key = this.buildKey(clinicId, providerId, startIso);
    if (!key) return false;
    return this.releaseLock(key, lockToken);
  }

  public isHeld(clinicId: string, startIso?: string, providerId?: string): boolean {
    this.purgeExpired();
    const key = this.buildKey(clinicId, providerId, startIso);
    if (!key) return false;
    const existing = this.holds.get(key);
    if (!existing) return false;
    if (existing.expiresAt <= Date.now()) {
      this.holds.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Backwards-compatible wrapper (FAIL-CLOSED on missing/invalid startIso).
   */
  public tryAcquire(clinicId: string, startIso: string | undefined, holderId: string, providerId?: string): boolean {
    const result = this.tryAcquireLock({ clinicId, providerId, startIso, holderId });
    return result.acquired;
  }

  public release(clinicId: string, startIso?: string, providerId?: string): void {
    this.releaseBySlot(clinicId, providerId, startIso);
  }

  public clearAllForTesting(): void {
    this.holds.clear();
  }
}

export const slotMutexService = new SlotMutexService();
