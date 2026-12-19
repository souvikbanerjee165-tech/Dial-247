import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { JsonCollection } from '../storage/json-store.js';
import { PhiCryptoService } from '../security/phi-crypto.service.js';
import { requireAuthorizedClinicId } from '../../middleware/tenant.middleware.js';
import { slotMutexService } from './slot-mutex.service.js';
import {
  BookingValidationError,
  SlotConflictError,
  computeSlotBucket,
  normalizeBookingSlotTime,
  normalizeProviderId,
  resolveCanonicalBookingClinicId,
} from './slot-normalization.js';

export const QUARANTINE_APPOINTMENT_CLINIC_ID = '__quarantine_unassigned__';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const REQUESTS_FILE = path.join(DATA_DIR, 'appointment_requests.json');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

export { BookingValidationError, SlotConflictError };

export interface AppointmentRequest {
  id: string;
  clinicId: string;
  providerId: string;
  patientName: string;
  patientPhone: string;
  patientEmail?: string;
  treatment: string;
  preferredSlot: string;
  startIso?: string;
  normalizedStartIso: string;
  normalizedEndIso: string;
  slotBucketKey: string;
  timezone: string;
  idempotencyKey?: string;
  source: 'web_booking' | 'telnyx_voice' | 'whatsapp' | 'manual' | 'sms' | 'ai_call';
  status: 'pending' | 'confirmed' | 'cancelled';
  notes?: string;
  aiSummary?: string;
  quarantined?: boolean;
  quarantineReason?: string;
  quarantinedAt?: string;
  originalClinicId?: string;
  provenance?: string;
  reconciliationStatus?: 'pending_review' | 'reconciled' | 'rejected';
  reconciledAt?: string;
  reconciledBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface QuarantinedAppointmentMetadata {
  id: string;
  clinicId: string;
  originalClinicId?: string;
  providerId: string;
  treatment: string;
  preferredSlot: string;
  source: AppointmentRequest['source'];
  status: AppointmentRequest['status'];
  createdAt: string;
  quarantinedAt?: string;
  quarantineReason?: string;
  provenance?: string;
  reconciliationStatus?: 'pending_review' | 'reconciled' | 'rejected';
  reconciledAt?: string;
  reconciledBy?: string;
  phiEncryption: {
    patientNameEncryptedV2: boolean;
    patientPhoneEncryptedV2: boolean;
    keyIds: string[];
  };
}

const REQUEST_PHI_FIELDS: (keyof AppointmentRequest)[] = [
  'patientName',
  'patientPhone',
  'patientEmail',
  'notes',
  'aiSummary',
];

const STRICT_REQUIRED_PHI_FIELDS = new Set<keyof AppointmentRequest>([
  'patientName',
  'patientPhone',
]);

function buildRequestPhiContext(
  item: Pick<AppointmentRequest, 'id' | 'clinicId'>,
  field: keyof AppointmentRequest
): string {
  return `appointment_request|${item.id}|${item.clinicId}|${String(field)}`;
}

function encryptRequestPhi(
  item: AppointmentRequest,
  options?: { forceReencrypt?: boolean; oldClinicId?: string }
): AppointmentRequest {
  const clone: Record<string, any> = { ...item };
  for (const field of REQUEST_PHI_FIELDS) {
    const raw = clone[field];
    if (raw !== undefined && raw !== null && raw !== '') {
      const strVal = String(raw);
      const newCtx = buildRequestPhiContext(item, field);
      if (!options?.forceReencrypt && PhiCryptoService.isCurrentFormat(strVal)) {
        clone[field] = strVal;
      } else if (PhiCryptoService.isEncrypted(strVal)) {
        const oldCtx = buildRequestPhiContext(
          { id: item.id, clinicId: options?.oldClinicId ?? item.clinicId },
          field
        );
        clone[field] = PhiCryptoService.rotateCiphertext(strVal, oldCtx, newCtx);
      } else {
        clone[field] = PhiCryptoService.encryptField(strVal, newCtx);
      }
    }
  }
  return clone as AppointmentRequest;
}

function decryptRequestPhi(
  item: AppointmentRequest,
  options?: { allowLegacyPlaintext?: boolean }
): AppointmentRequest {
  const clone: Record<string, any> = { ...item };
  for (const field of REQUEST_PHI_FIELDS) {
    const raw = clone[field];
    if (raw !== undefined && raw !== null && raw !== '') {
      const strVal = String(raw);
      const ctx = buildRequestPhiContext(item, field);
      if (!options?.allowLegacyPlaintext && STRICT_REQUIRED_PHI_FIELDS.has(field)) {
        clone[field] = PhiCryptoService.decryptStrict(strVal, ctx);
      } else {
        clone[field] = PhiCryptoService.decryptField(strVal, ctx);
      }
    }
  }
  return clone as AppointmentRequest;
}

function isProvisionedRealClinic(clinicId: string | undefined): boolean {
  if (!clinicId || !clinicId.trim()) return false;
  const trimmed = clinicId.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower === 'clinic_test' ||
    lower.startsWith('clinic_test_') ||
    lower.startsWith('clinic-test') ||
    trimmed === QUARANTINE_APPOINTMENT_CLINIC_ID
  ) {
    return false;
  }
  return Boolean(clinicProfileService.getClinicById(trimmed));
}

function writeJsonFileAtomically(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Single-instance file-backed appointment request repository + atomic booking engine.
 *
 * SINGLE-INSTANCE DEPLOYMENT LIMITATION:
 * Atomic reservation locking relies on in-process `slotMutexService` plus synchronous
 * temp-file-and-rename JSON persistence (`flushNowStrict`). Horizontal multi-instance
 * scaling requires backing bookings with a shared database UNIQUE constraint or Redis lock.
 */
class AppointmentRequestService {
  private store = new JsonCollection<AppointmentRequest>('appointment_requests', {
    maxItems: 5000,
    beforePersist: (item) => encryptRequestPhi(item),
  });

  constructor() {
    slotMutexService.registerConflictChecker(
      'appointment_requests',
      (clinicId, providerId, slotBucketKey, excludeId) =>
        this.hasPersistedConflict(clinicId, providerId, slotBucketKey, excludeId)
    );
  }

  private getRequestBucketKey(req: AppointmentRequest): string | null {
    if (req.slotBucketKey) return req.slotBucketKey;
    const rawTime = req.normalizedStartIso || req.startIso;
    if (rawTime) {
      const dt = new Date(rawTime);
      if (!Number.isNaN(dt.getTime())) {
        return computeSlotBucket(dt).slotBucketKey;
      }
    }
    if (req.preferredSlot) {
      try {
        return normalizeBookingSlotTime({
          clinicId: req.clinicId,
          preferredSlot: req.preferredSlot,
          providerId: req.providerId,
        }).slotBucketKey;
      } catch {
        return null;
      }
    }
    return null;
  }

  private getRequestProviderKey(req: AppointmentRequest): string {
    try {
      return normalizeProviderId(req.clinicId, req.providerId);
    } catch {
      return 'default-provider';
    }
  }

  private resolveAuthorizedClinic(explicitClinicId?: string): string {
    const preNormalized =
      typeof explicitClinicId === 'string' && explicitClinicId.trim()
        ? resolveCanonicalBookingClinicId(explicitClinicId)
        : undefined;
    const authorized = requireAuthorizedClinicId(preNormalized);
    const canonical = resolveCanonicalBookingClinicId(authorized);
    if (canonical === QUARANTINE_APPOINTMENT_CLINIC_ID) {
      throw new Error(
        'TenantContextForbidden: Quarantined appointment records require admin reconciliation.'
      );
    }
    return canonical;
  }

  public hasPersistedConflict(
    clinicId: string,
    providerId: string,
    slotBucketKey: string,
    excludeId?: string
  ): boolean {
    const cleanClinic = resolveCanonicalBookingClinicId(clinicId);
    if (cleanClinic === QUARANTINE_APPOINTMENT_CLINIC_ID) return false;
    const normProvider = normalizeProviderId(cleanClinic, providerId);
    const matches = this.store.filter((r) => {
      if (r.quarantined || r.clinicId === QUARANTINE_APPOINTMENT_CLINIC_ID) return false;
      if (resolveCanonicalBookingClinicId(r.clinicId) !== cleanClinic) return false;
      if (r.status === 'cancelled') return false;
      if (excludeId && r.id === excludeId) return false;
      if (this.getRequestProviderKey(r) !== normProvider) return false;
      return this.getRequestBucketKey(r) === slotBucketKey;
    });
    return matches.length > 0;
  }

  /**
   * Atomically validates, normalizes, locks, and persists a new appointment request.
   */
  public createRequest(data: {
    clinicId?: string;
    providerId?: string;
    patientName: string;
    patientPhone: string;
    patientEmail?: string;
    treatment: string;
    preferredSlot?: string;
    startIso?: string;
    idempotencyKey?: string;
    source: AppointmentRequest['source'];
    aiSummary?: string;
    notes?: string;
  }): AppointmentRequest {
    const clinicId = this.resolveAuthorizedClinic(data.clinicId);
    const idempotencyKey =
      typeof data.idempotencyKey === 'string' && data.idempotencyKey.trim()
        ? data.idempotencyKey.trim()
        : undefined;

    // 1. Canonicalize slot time and provider (throws BookingValidationError 400 on invalid/ambiguous/mismatch)
    const normalized = normalizeBookingSlotTime({
      clinicId,
      startIso: data.startIso,
      preferredSlot: data.preferredSlot,
      providerId: data.providerId,
    });

    // 2. Idempotent webhook/submission deduplication before lock acquisition
    if (idempotencyKey) {
      const existing = this.store.filter(
        (r) =>
          !r.quarantined &&
          r.clinicId === clinicId &&
          r.idempotencyKey === idempotencyKey
      )[0];
      if (existing) {
        if (
          existing.slotBucketKey === normalized.slotBucketKey &&
          this.getRequestProviderKey(existing) === normalized.providerId
        ) {
          return decryptRequestPhi(existing);
        }
        throw new SlotConflictError(
          'This idempotencyKey was already used for a different appointment slot.',
          'IdempotencyConflict'
        );
      }
    }

    // 3. Acquire exclusive lock on (clinicId, providerId, slotBucketKey)
    const holderId = (data.patientPhone || data.patientName || 'patient').trim();
    const lock = slotMutexService.tryAcquireLock({
      clinicId,
      providerId: normalized.providerId,
      startIso: normalized.startIso,
      holderId,
    });

    if (!lock.acquired) {
      throw new SlotConflictError(
        `SlotConflict: "${normalized.preferredSlotDisplay}" (${normalized.providerId}) is already reserved or pending booking.`
      );
    }

    const id = `REQ-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const plainRequest: AppointmentRequest = {
      id,
      clinicId,
      providerId: normalized.providerId,
      patientName: data.patientName,
      patientPhone: data.patientPhone,
      patientEmail: data.patientEmail,
      treatment: data.treatment,
      preferredSlot: normalized.preferredSlotDisplay,
      startIso: normalized.startIso,
      normalizedStartIso: normalized.startIso,
      normalizedEndIso: normalized.endIso,
      slotBucketKey: normalized.slotBucketKey,
      timezone: normalized.timezone,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      source: data.source,
      status: 'pending',
      aiSummary: data.aiSummary,
      notes: data.notes,
      createdAt: now,
      updatedAt: now,
    };
    // Explicitly encrypt new plaintext input immediately (never keep unencrypted input in store)
    const encryptedRequest = encryptRequestPhi(plainRequest, { forceReencrypt: true });

    try {
      // Double check persisted state under active lock
      if (
        slotMutexService.hasExternalConflict(
          clinicId,
          normalized.providerId,
          normalized.slotBucketKey
        )
      ) {
        throw new SlotConflictError(
          `SlotConflict: "${normalized.preferredSlotDisplay}" is already booked for this provider.`
        );
      }

      this.store.set(encryptedRequest);
      this.store.flushNowStrict();
    } catch (err) {
      // Atomic rollback on persistence failure or conflict
      this.store.delete(plainRequest.id);
      slotMutexService.releaseLock(lock.key, lock.lockToken);
      throw err;
    }

    console.log(
      `📅 [AppointmentRequest] Atomic booking persisted: id=${id} clinic=${clinicId} provider=${normalized.providerId} bucket=${normalized.slotBucketKey}`
    );
    return plainRequest;
  }

  /**
   * Lists appointment requests STRICTLY scoped to the authorized clinic (excludes quarantined records)
   * and decrypts PHI exclusively for the authorized clinic scope.
   */
  public listRequests(filter?: { status?: AppointmentRequest['status']; clinicId?: string }): AppointmentRequest[] {
    const clinicId = this.resolveAuthorizedClinic(filter?.clinicId);
    const items = this.store.filter(
      (r) =>
        !r.quarantined &&
        r.clinicId !== QUARANTINE_APPOINTMENT_CLINIC_ID &&
        r.clinicId === clinicId
    );
    const sorted = items.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const filtered = filter?.status ? sorted.filter((r) => r.status === filter.status) : sorted;
    return filtered.map((r) => decryptRequestPhi(r));
  }

  public getRequest(id: string, clinicId?: string): AppointmentRequest | undefined {
    const authClinicId = this.resolveAuthorizedClinic(clinicId);
    const req = this.store.get(id);
    if (
      !req ||
      req.quarantined ||
      req.clinicId === QUARANTINE_APPOINTMENT_CLINIC_ID ||
      req.clinicId !== authClinicId
    ) {
      return undefined;
    }
    return decryptRequestPhi(req);
  }

  /**
   * Safe atomic reschedule: acquires new slot lock FIRST and persists new slot BEFORE releasing old slot.
   * On failure, preserves the original booking intact and releases any new lock acquired.
   */
  public rescheduleRequest(
    id: string,
    input: {
      clinicId?: string;
      newStartIso?: string;
      newPreferredSlot?: string;
      providerId?: string;
      notes?: string;
    }
  ): AppointmentRequest | undefined {
    const authClinicId = this.resolveAuthorizedClinic(input.clinicId);
    const existing = this.store.get(id);
    if (
      !existing ||
      existing.quarantined ||
      existing.clinicId === QUARANTINE_APPOINTMENT_CLINIC_ID ||
      existing.clinicId !== authClinicId
    ) {
      return undefined;
    }

    if (existing.status === 'cancelled') {
      throw new BookingValidationError(
        'InvalidBookingTime',
        'Cannot reschedule a cancelled appointment request. Create a new booking instead.'
      );
    }

    const existingPlain = decryptRequestPhi(existing);
    const targetProviderInput = input.providerId !== undefined ? input.providerId : existing.providerId;
    const newNormalized = normalizeBookingSlotTime({
      clinicId: authClinicId,
      startIso: input.newStartIso,
      preferredSlot: input.newPreferredSlot,
      providerId: targetProviderInput,
    });

    const oldBucket = this.getRequestBucketKey(existing);
    const oldProvider = this.getRequestProviderKey(existing);
    const sameSlot =
      oldBucket === newNormalized.slotBucketKey && oldProvider === newNormalized.providerId;

    let newLock: ReturnType<typeof slotMutexService.tryAcquireLock> | null = null;
    if (!sameSlot) {
      newLock = slotMutexService.tryAcquireLock({
        clinicId: authClinicId,
        providerId: newNormalized.providerId,
        startIso: newNormalized.startIso,
        holderId: existingPlain.patientPhone || existingPlain.patientName,
        excludeRecordId: existing.id,
      });

      if (!newLock.acquired) {
        throw new SlotConflictError(
          `SlotConflict: Target reschedule slot "${newNormalized.preferredSlotDisplay}" is already occupied.`
        );
      }
    }

    const previousSnapshot: AppointmentRequest = { ...existing };
    const updatedPlain: AppointmentRequest = {
      ...existingPlain,
      providerId: newNormalized.providerId,
      preferredSlot: newNormalized.preferredSlotDisplay,
      startIso: newNormalized.startIso,
      normalizedStartIso: newNormalized.startIso,
      normalizedEndIso: newNormalized.endIso,
      slotBucketKey: newNormalized.slotBucketKey,
      timezone: newNormalized.timezone,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      updatedAt: new Date().toISOString(),
    };
    const encryptedUpdated = encryptRequestPhi(updatedPlain, {
      forceReencrypt: input.notes !== undefined,
    });

    try {
      this.store.set(encryptedUpdated);
      this.store.flushNowStrict();
    } catch (err) {
      this.store.set(previousSnapshot);
      if (newLock?.acquired) {
        slotMutexService.releaseLock(newLock.key, newLock.lockToken);
      }
      throw err;
    }

    if (!sameSlot && oldBucket) {
      slotMutexService.releaseBySlot(authClinicId, oldProvider, oldBucket);
    }

    return updatedPlain;
  }

  public updateStatus(
    id: string,
    status: AppointmentRequest['status'],
    notes?: string,
    clinicId?: string
  ): AppointmentRequest | undefined {
    const authClinicId = this.resolveAuthorizedClinic(clinicId);
    const existing = this.store.get(id);
    if (
      !existing ||
      existing.quarantined ||
      existing.clinicId === QUARANTINE_APPOINTMENT_CLINIC_ID ||
      existing.clinicId !== authClinicId
    ) {
      return undefined;
    }

    const existingPlain = decryptRequestPhi(existing);
    const bucket = this.getRequestBucketKey(existing);
    const providerKey = this.getRequestProviderKey(existing);
    let reactivateLock: ReturnType<typeof slotMutexService.tryAcquireLock> | null = null;

    // Re-activating a previously cancelled booking must acquire lock & check conflicts first
    if (existing.status === 'cancelled' && status !== 'cancelled' && bucket) {
      reactivateLock = slotMutexService.tryAcquireLock({
        clinicId: authClinicId,
        providerId: providerKey,
        startIso: existing.normalizedStartIso || existing.startIso || bucket,
        holderId: existingPlain.patientPhone || existingPlain.patientName,
        excludeRecordId: existing.id,
      });
      if (!reactivateLock.acquired) {
        throw new SlotConflictError(
          `SlotConflict: Original slot "${existing.preferredSlot}" has since been booked by another patient.`
        );
      }
    }

    const previousSnapshot: AppointmentRequest = { ...existing };
    const nextPlain: AppointmentRequest = {
      ...existingPlain,
      status,
      notes: notes !== undefined ? notes : existingPlain.notes,
      updatedAt: new Date().toISOString(),
    };
    const encryptedNext = encryptRequestPhi(nextPlain, {
      forceReencrypt: notes !== undefined,
    });

    try {
      this.store.set(encryptedNext);
      this.store.flushNowStrict();
    } catch (err) {
      this.store.set(previousSnapshot);
      if (reactivateLock?.acquired) {
        slotMutexService.releaseLock(reactivateLock.key, reactivateLock.lockToken);
      }
      throw err;
    }

    if (status === 'cancelled' && bucket) {
      slotMutexService.releaseBySlot(authClinicId, providerKey, bucket);
    }

    return nextPlain;
  }

  /**
   * Checks whether a given ISO slot is currently reserved or booked in the clinic (optionally per provider).
   */
  public isSlotOccupied(startIso: string, clinicId?: string, providerId?: string): boolean {
    const authClinicId = this.resolveAuthorizedClinic(clinicId);
    const dt = new Date(startIso);
    if (Number.isNaN(dt.getTime())) {
      return true; // Fail closed on invalid timestamps
    }
    const normProvider = normalizeProviderId(authClinicId, providerId);
    const { slotBucketKey } = computeSlotBucket(dt);
    return (
      slotMutexService.isHeld(authClinicId, startIso, normProvider) ||
      slotMutexService.hasExternalConflict(authClinicId, normProvider, slotBucketKey)
    );
  }

  /**
   * Migrates any legacy unencrypted or enc:v1: appointment PHI records to authenticated
   * enc:phi:v2:<kid>:... encryption and quarantines uncertain/synthetic test records without
   * deleting originals, creating an encrypted recoverable backup before mutating disk.
   */
  public migrateAndQuarantineLegacyRecords(options?: {
    quarantineUncertain?: boolean;
    dryRun?: boolean;
  }): {
    totalRecords: number;
    migratedEncryptionCount: number;
    quarantinedCount: number;
    alreadyCompliantCount: number;
    backupPath?: string;
    activeKeyId: string | null;
  } {
    PhiCryptoService.validateConfiguration();
    const dryRun = Boolean(options?.dryRun);
    const quarantineUncertain = options?.quarantineUncertain !== false;

    const rawRecords: AppointmentRequest[] = fs.existsSync(REQUESTS_FILE)
      ? JSON.parse(fs.readFileSync(REQUESTS_FILE, 'utf8') || '[]')
      : [];

    if (!Array.isArray(rawRecords)) {
      throw new Error('appointment_requests.json is malformed: expected array.');
    }

    const nowIso = new Date().toISOString();
    let migratedEncryptionCount = 0;
    let quarantinedCount = 0;
    let alreadyCompliantCount = 0;

    const nextRecords = rawRecords.map((rec) => {
      const hadUnmigratedPhi = REQUEST_PHI_FIELDS.some((field) => {
        const val = rec[field];
        return (
          typeof val === 'string' &&
          val.length > 0 &&
          !PhiCryptoService.isV2Encrypted(val)
        );
      });

      const needsQuarantine =
        quarantineUncertain &&
        !rec.quarantined &&
        !isProvisionedRealClinic(rec.clinicId);

      if (!hadUnmigratedPhi && !needsQuarantine) {
        alreadyCompliantCount++;
        return rec;
      }

      if (hadUnmigratedPhi) migratedEncryptionCount++;

      // Decrypt legacy plaintext or enc:v1: using original clinicId context before any clinic reassignment
      const plain = decryptRequestPhi(rec, { allowLegacyPlaintext: true });
      let nextRec: AppointmentRequest = { ...plain };

      if (needsQuarantine) {
        quarantinedCount++;
        const origClinic = rec.originalClinicId || rec.clinicId;
        const lowerOrig = (origClinic || '').toLowerCase();
        const provenance = lowerOrig.startsWith('clinic_test_')
          ? 'synthetic_smoke_test_fixture'
          : lowerOrig === 'clinic_test'
            ? 'uncertain_legacy_synthetic_fixture'
            : 'unprovisioned_clinic_origin';
        nextRec = {
          ...nextRec,
          originalClinicId: origClinic,
          clinicId: QUARANTINE_APPOINTMENT_CLINIC_ID,
          quarantined: true,
          quarantinedAt: rec.quarantinedAt || nowIso,
          provenance,
          reconciliationStatus: 'pending_review',
          quarantineReason:
            'Quarantined during P0 PHI migration: legacy unencrypted/enc:v1 record from non-provisioned synthetic/uncertain clinic origin.',
          updatedAt: nowIso,
        };
      }

      return encryptRequestPhi(nextRec, { forceReencrypt: true });
    });

    const changed = migratedEncryptionCount > 0 || quarantinedCount > 0;
    let backupPath: string | undefined;

    if (changed && !dryRun) {
      const envelope = PhiCryptoService.encryptBackup(rawRecords, {
        recordCount: rawRecords.length,
      });
      const stamp = Date.now();
      backupPath = path.join(BACKUPS_DIR, `appointment_requests.migration-${stamp}.enc`);
      writeJsonFileAtomically(backupPath, envelope);
      writeJsonFileAtomically(REQUESTS_FILE, nextRecords);
      this.store.reload();
    }

    return {
      totalRecords: rawRecords.length,
      migratedEncryptionCount,
      quarantinedCount,
      alreadyCompliantCount,
      backupPath,
      activeKeyId: PhiCryptoService.getKeyStatus().activeKeyId,
    };
  }

  /**
   * Lists non-PHI metadata for quarantined records awaiting operator reconciliation.
   */
  public listQuarantinedRequestsMetadata(): QuarantinedAppointmentMetadata[] {
    const items = this.store.filter(
      (r) => Boolean(r.quarantined) || r.clinicId === QUARANTINE_APPOINTMENT_CLINIC_ID
    );
    return items.map((r) => {
      const keyIds = Array.from(
        new Set(
          REQUEST_PHI_FIELDS.map((f) => PhiCryptoService.getCiphertextKeyId(r[f])).filter(
            (k): k is string => Boolean(k)
          )
        )
      );
      return {
        id: r.id,
        clinicId: r.clinicId,
        originalClinicId: r.originalClinicId,
        providerId: r.providerId,
        treatment: r.treatment,
        preferredSlot: r.preferredSlot,
        source: r.source,
        status: r.status,
        createdAt: r.createdAt,
        quarantinedAt: r.quarantinedAt,
        quarantineReason: r.quarantineReason,
        provenance: r.provenance,
        reconciliationStatus: r.reconciliationStatus,
        reconciledAt: r.reconciledAt,
        reconciledBy: r.reconciledBy,
        phiEncryption: {
          patientNameEncryptedV2: PhiCryptoService.isV2Encrypted(r.patientName),
          patientPhoneEncryptedV2: PhiCryptoService.isV2Encrypted(r.patientPhone),
          keyIds,
        },
      };
    });
  }

  /**
   * Admin reconciliation workflow for quarantined records: assigns to a verified provisioned
   * clinic and re-encrypts PHI under that clinic's AAD context, or marks rejected in quarantine.
   */
  public reconcileQuarantinedRequest(
    id: string,
    input: {
      action: 'assign' | 'reject';
      targetClinicId?: string;
      reconciledBy: string;
      notes?: string;
    }
  ): QuarantinedAppointmentMetadata {
    const existing = this.store.get(id);
    if (!existing || (!existing.quarantined && existing.clinicId !== QUARANTINE_APPOINTMENT_CLINIC_ID)) {
      throw new Error(`Quarantined record "${id}" not found.`);
    }

    const nowIso = new Date().toISOString();
    const plain = decryptRequestPhi(existing, { allowLegacyPlaintext: true });
    let nextPlain: AppointmentRequest;

    if (input.action === 'assign') {
      const targetClinic = input.targetClinicId
        ? resolveCanonicalBookingClinicId(input.targetClinicId)
        : '';
      if (!isProvisionedRealClinic(targetClinic)) {
        throw new Error(
          `Cannot assign quarantined record "${id}": targetClinicId "${input.targetClinicId || ''}" is not a provisioned clinic.`
        );
      }
      nextPlain = {
        ...plain,
        clinicId: targetClinic,
        quarantined: false,
        reconciliationStatus: 'reconciled',
        reconciledAt: nowIso,
        reconciledBy: input.reconciledBy,
        ...(input.notes ? { notes: input.notes } : {}),
        updatedAt: nowIso,
      };
    } else {
      nextPlain = {
        ...plain,
        clinicId: QUARANTINE_APPOINTMENT_CLINIC_ID,
        quarantined: true,
        reconciliationStatus: 'rejected',
        reconciledAt: nowIso,
        reconciledBy: input.reconciledBy,
        updatedAt: nowIso,
      };
    }

    const reencrypted = encryptRequestPhi(nextPlain, { forceReencrypt: true });
    this.store.set(reencrypted);
    this.store.flushNowStrict();

    return {
      id: reencrypted.id,
      clinicId: reencrypted.clinicId,
      originalClinicId: reencrypted.originalClinicId,
      providerId: reencrypted.providerId,
      treatment: reencrypted.treatment,
      preferredSlot: reencrypted.preferredSlot,
      source: reencrypted.source,
      status: reencrypted.status,
      createdAt: reencrypted.createdAt,
      quarantinedAt: reencrypted.quarantinedAt,
      quarantineReason: reencrypted.quarantineReason,
      provenance: reencrypted.provenance,
      reconciliationStatus: reencrypted.reconciliationStatus,
      reconciledAt: reencrypted.reconciledAt,
      reconciledBy: reencrypted.reconciledBy,
      phiEncryption: {
        patientNameEncryptedV2: PhiCryptoService.isV2Encrypted(reencrypted.patientName),
        patientPhoneEncryptedV2: PhiCryptoService.isV2Encrypted(reencrypted.patientPhone),
        keyIds: Array.from(
          new Set(
            REQUEST_PHI_FIELDS.map((f) => PhiCryptoService.getCiphertextKeyId(reencrypted[f])).filter(
              (k): k is string => Boolean(k)
            )
          )
        ),
      },
    };
  }

  public rotateEncryptionKeys(options?: { dryRun?: boolean }): {
    totalRecords: number;
    rotatedRecords: number;
    alreadyCurrentCount: number;
    backupPath?: string;
    activeKeyId: string | null;
  } {
    const status = PhiCryptoService.validateConfiguration();
    const dryRun = Boolean(options?.dryRun);
    const rawRecords = this.store.filter(() => true);
    let rotatedRecords = 0;
    let alreadyCurrentCount = 0;

    const updated = rawRecords.map((rec) => {
      const needsRotation = REQUEST_PHI_FIELDS.some((f) => {
        const val = rec[f];
        return typeof val === 'string' && val.length > 0 && !PhiCryptoService.isCurrentFormat(val);
      });
      if (!needsRotation) {
        alreadyCurrentCount++;
        return rec;
      }
      rotatedRecords++;
      return encryptRequestPhi(decryptRequestPhi(rec, { allowLegacyPlaintext: true }), {
        forceReencrypt: true,
      });
    });

    let backupPath: string | undefined;
    if (rotatedRecords > 0 && !dryRun) {
      const envelope = PhiCryptoService.encryptBackup(rawRecords, {
        recordCount: rawRecords.length,
      });
      backupPath = path.join(BACKUPS_DIR, `appointment_requests.rotation-${Date.now()}.enc`);
      writeJsonFileAtomically(backupPath, envelope);
      writeJsonFileAtomically(REQUESTS_FILE, updated);
      this.store.reload();
    }

    return {
      totalRecords: rawRecords.length,
      rotatedRecords,
      alreadyCurrentCount,
      backupPath,
      activeKeyId: status.activeKeyId,
    };
  }

  public restoreEncryptedBackup(backupPath: string): {
    restoredCount: number;
    backupKeyId: string;
    backupCreatedAt: string;
  } {
    const resolved = path.resolve(process.cwd(), backupPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`PHI backup file not found: ${resolved}`);
    }
    const serialized = fs.readFileSync(resolved, 'utf8');
    const { envelope, payload } = PhiCryptoService.decryptBackup<AppointmentRequest[]>(serialized);
    if (!Array.isArray(payload)) {
      throw new Error('Decrypted PHI backup payload is not an array.');
    }
    const encryptedPayload = payload.map((rec) =>
      encryptRequestPhi(decryptRequestPhi(rec, { allowLegacyPlaintext: true }), {
        forceReencrypt: true,
      })
    );
    writeJsonFileAtomically(REQUESTS_FILE, encryptedPayload);
    this.store.reload();
    return {
      restoredCount: encryptedPayload.length,
      backupKeyId: envelope.keyId,
      backupCreatedAt: envelope.createdAt,
    };
  }

  public flushNow(): void {
    this.store.flushNow();
  }

  public reloadFromDisk(): void {
    this.store.reload();
  }
}

export const appointmentRequestService = new AppointmentRequestService();
