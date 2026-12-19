import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JsonCollection } from '../storage/json-store.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { dentalCallTriageService } from './dental-call-triage.service.js';
import {
  SipCryptoError,
  SipCryptoService,
  SipDecryptionError,
  type SipKeyStatus,
} from '../security/sip-crypto.service.js';

export type SipTransport = 'udp' | 'tcp' | 'tls';
export type SipAuthType = 'credential' | 'ip_acl' | 'fqdn';
export type PbxProviderPreset =
  | 'ringcentral'
  | 'nextiva'
  | 'mangovoice'
  | 'freepbx'
  | 'telnyx'
  | 'exotel'
  | 'ozonetel'
  | 'myoperator'
  | 'plivo_in'
  | 'airtel_sip'
  | 'jio_sip'
  | 'custom';

export interface SipExtensionMapping {
  extension: string;
  label: string;
  department: 'reception' | 'billing' | 'treatment' | 'clinical_emergency' | 'doctor';
  staffName?: string;
  fallbackPstn?: string; // Fallback 10-digit number if SIP extension doesn't answer (encrypted at rest)
}

export interface SanitizedSipExtensionMapping {
  extension: string;
  label: string;
  department: 'reception' | 'billing' | 'treatment' | 'clinical_emergency' | 'doctor';
  staffName?: string;
  fallbackPstn?: string; // Masked only (e.g., "••••5678"), never plaintext
  hasFallbackPstn: boolean;
}

export interface ClinicSipTrunkConfig {
  id: string; // clinicId
  clinicId: string;
  clinicName: string;
  enabled: boolean;
  providerPreset: PbxProviderPreset;
  authType: SipAuthType;

  // SIP Endpoint Details
  pbxDomain: string; // e.g. "dentaloffice.ringcentral.com" or "192.168.1.50"
  sipPort: number; // 5060 (UDP/TCP) or 5061 (TLS)
  transport: SipTransport;

  // Credentials (if credential auth; encrypted at rest)
  sipUsername?: string;
  sipPassword?: string;

  // IP Access Control List (if IP auth; encrypted at rest)
  allowedIps?: string[];

  // Optional provider-specific credentials/tokens (encrypted at rest)
  providerSecrets?: Record<string, string>;

  // Platform Inbound SIP URI for this clinic
  assignedSipUri: string; // e.g. "sip:clinic_101@sip.enamelsoft.ai"

  // Internal PBX Extension Directory
  extensions: SipExtensionMapping[];

  // Call Routing & Transfer Policies
  defaultTransferExtension: string; // e.g. "101"
  emergencyTransferExtension: string; // e.g. "104"
  billingTransferExtension: string; // e.g. "103"
  ringTimeoutSeconds: number; // default 20s
  enableTlsSrtp: boolean; // HIPAA-compliant encrypted media
  recordCalls: boolean;

  createdAt: string;
  updatedAt: string;
}

export interface SanitizedClinicSipTrunkConfig
  extends Omit<
    ClinicSipTrunkConfig,
    'sipUsername' | 'sipPassword' | 'allowedIps' | 'providerSecrets' | 'extensions'
  > {
  sipUsername?: string; // Masked preview only (e.g., "en••••nk")
  hasSipUsername: boolean;
  hasSipPassword: boolean;
  sipPasswordMasked: string | null;
  allowedIps?: string[]; // Masked IPs only
  hasAllowedIps: boolean;
  configuredProviderSecrets: string[]; // Secret key names only, never values
  extensions: SanitizedSipExtensionMapping[];
  encryptionStatus: {
    encryptedAtRest: boolean;
    keyId: string | null;
  };
}

export interface SaveClinicSipConfigInput
  extends Partial<Omit<ClinicSipTrunkConfig, 'extensions'>> {
  clinicId: string;
  extensions?: Array<SipExtensionMapping & { clearFallbackPstn?: boolean }>;
  clearSipPassword?: boolean;
  clearSipUsername?: boolean;
  clearAllowedIps?: boolean;
  clearProviderSecretKeys?: string[];
}

export interface InboundSipCallDetails {
  callControlId: string;
  fromSipUri: string;
  toSipUri: string;
  callerPhone?: string;
  clinicId?: string;
  customHeaders?: Record<string, string>; // e.g. X-Clinic-ID, X-Patient-ID
}

export interface SipMigrationSummary {
  totalRecords: number;
  migratedRecords: number;
  alreadyEncryptedRecords: number;
  migratedFields: number;
  verifiedRecords: number;
  backupPath: string | null;
}

export interface SipKeyRotationSummary {
  totalRecords: number;
  rotatedRecords: number;
  alreadyActiveRecords: number;
  rotatedFields: number;
  verifiedRecords: number;
  activeKeyId: string;
  backupPath: string | null;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SIP_TRUNKS_FILE = path.join(DATA_DIR, 'clinic_sip_trunks.json');
const DEFAULT_BACKUP_DIR = path.join(DATA_DIR, 'backups');

function decryptStoredField(value?: string): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (SipCryptoService.isEncrypted(value)) {
    return SipCryptoService.decryptSecret(value);
  }
  if (value.startsWith('enc:')) {
    throw new SipDecryptionError('Unsupported encrypted SIP secret prefix.');
  }
  // Legacy unmigrated plaintext string on disk (before migration runs)
  return value;
}

function encryptIfPlaintext(value?: string): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  if (SipCryptoService.isEncrypted(value)) {
    return value;
  }
  if (value.startsWith('enc:')) {
    throw new SipDecryptionError('Refusing to store unrecognized encrypted SIP secret prefix.');
  }
  return SipCryptoService.encryptSecret(value.trim());
}

function assertRecordEncryptedForDisk(record: ClinicSipTrunkConfig): ClinicSipTrunkConfig {
  // Enforce dedicated key configuration before writing to disk
  SipCryptoService.validateConfiguration();

  if (record.sipUsername && !SipCryptoService.isEncrypted(record.sipUsername)) {
    throw new SipCryptoError('Refusing to persist unencrypted sipUsername.');
  }
  if (record.sipPassword && !SipCryptoService.isEncrypted(record.sipPassword)) {
    throw new SipCryptoError('Refusing to persist unencrypted sipPassword.');
  }
  if (Array.isArray(record.allowedIps)) {
    for (const ip of record.allowedIps) {
      if (ip && !SipCryptoService.isEncrypted(ip)) {
        throw new SipCryptoError('Refusing to persist unencrypted allowedIps entry.');
      }
    }
  }
  if (record.providerSecrets) {
    for (const val of Object.values(record.providerSecrets)) {
      if (val && !SipCryptoService.isEncrypted(val)) {
        throw new SipCryptoError('Refusing to persist unencrypted providerSecrets value.');
      }
    }
  }
  if (Array.isArray(record.extensions)) {
    for (const ext of record.extensions) {
      if (ext.fallbackPstn && !SipCryptoService.isEncrypted(ext.fallbackPstn)) {
        throw new SipCryptoError('Refusing to persist unencrypted extension fallbackPstn.');
      }
    }
  }
  return record;
}

// Persistent JSON Collection for SIP Trunk configs (stored strictly encrypted at rest)
const sipTrunkStore = new JsonCollection<ClinicSipTrunkConfig>('clinic_sip_trunks', {
  maxItems: 500,
  beforePersist: assertRecordEncryptedForDisk,
});

export class SipTrunkService {
  private static instance: SipTrunkService;

  private constructor() {
    // Only seed clinic-default when missing on disk and key config is ready
    if (!sipTrunkStore.get('clinic-default') && (process.env.NODE_ENV !== 'production' || process.env.SIP_ENCRYPTION_KEY)) {
      this.seedDefaultConfigIfNeeded();
    }
  }

  public static getInstance(): SipTrunkService {
    if (!SipTrunkService.instance) {
      SipTrunkService.instance = new SipTrunkService();
    }
    return SipTrunkService.instance;
  }

  private escapeXml(unsafe: string): string {
    return unsafe.replace(/[<>&'"]/g, (c) => {
      switch (c) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '\'': return '&apos;';
        case '"': return '&quot;';
        default: return c;
      }
    });
  }

  private encryptRecordSecrets(record: ClinicSipTrunkConfig): ClinicSipTrunkConfig {
    SipCryptoService.validateConfiguration();

    const encryptedExtensions: SipExtensionMapping[] = (record.extensions || []).map((ext) => {
      const nextExt: SipExtensionMapping = {
        extension: ext.extension,
        label: ext.label,
        department: ext.department,
        ...(ext.staffName ? { staffName: ext.staffName } : {}),
      };
      const encPstn = encryptIfPlaintext(ext.fallbackPstn);
      if (encPstn) {
        nextExt.fallbackPstn = encPstn;
      }
      return nextExt;
    });

    const encryptedAllowedIps = Array.isArray(record.allowedIps)
      ? record.allowedIps
          .map((ip) => encryptIfPlaintext(ip))
          .filter((ip): ip is string => Boolean(ip))
      : undefined;

    let encryptedProviderSecrets: Record<string, string> | undefined;
    if (record.providerSecrets && Object.keys(record.providerSecrets).length > 0) {
      encryptedProviderSecrets = {};
      for (const [k, v] of Object.entries(record.providerSecrets)) {
        const encVal = encryptIfPlaintext(v);
        if (encVal) {
          encryptedProviderSecrets[k] = encVal;
        }
      }
      if (Object.keys(encryptedProviderSecrets).length === 0) {
        encryptedProviderSecrets = undefined;
      }
    }

    const encryptedRecord: ClinicSipTrunkConfig = {
      ...record,
      sipUsername: encryptIfPlaintext(record.sipUsername),
      sipPassword: encryptIfPlaintext(record.sipPassword),
      allowedIps: encryptedAllowedIps && encryptedAllowedIps.length > 0 ? encryptedAllowedIps : undefined,
      providerSecrets: encryptedProviderSecrets,
      extensions: encryptedExtensions,
    };

    if (!encryptedRecord.sipUsername) delete encryptedRecord.sipUsername;
    if (!encryptedRecord.sipPassword) delete encryptedRecord.sipPassword;
    if (!encryptedRecord.allowedIps) delete encryptedRecord.allowedIps;
    if (!encryptedRecord.providerSecrets) delete encryptedRecord.providerSecrets;

    return assertRecordEncryptedForDisk(encryptedRecord);
  }

  private decryptRecordSecrets(stored: ClinicSipTrunkConfig): ClinicSipTrunkConfig {
    SipCryptoService.validateConfiguration();

    const decryptedExtensions: SipExtensionMapping[] = (stored.extensions || []).map((ext) => {
      const nextExt: SipExtensionMapping = {
        extension: ext.extension,
        label: ext.label,
        department: ext.department,
        ...(ext.staffName ? { staffName: ext.staffName } : {}),
      };
      const decPstn = decryptStoredField(ext.fallbackPstn);
      if (decPstn) {
        nextExt.fallbackPstn = decPstn;
      }
      return nextExt;
    });

    const decryptedAllowedIps = Array.isArray(stored.allowedIps)
      ? stored.allowedIps
          .map((ip) => decryptStoredField(ip))
          .filter((ip): ip is string => Boolean(ip))
      : undefined;

    let decryptedProviderSecrets: Record<string, string> | undefined;
    if (stored.providerSecrets) {
      decryptedProviderSecrets = {};
      for (const [k, v] of Object.entries(stored.providerSecrets)) {
        const decVal = decryptStoredField(v);
        if (decVal !== undefined) {
          decryptedProviderSecrets[k] = decVal;
        }
      }
    }

    return {
      ...stored,
      sipUsername: decryptStoredField(stored.sipUsername),
      sipPassword: decryptStoredField(stored.sipPassword),
      allowedIps: decryptedAllowedIps,
      providerSecrets: decryptedProviderSecrets,
      extensions: decryptedExtensions,
    };
  }

  private sanitizeStoredRecord(stored: ClinicSipTrunkConfig): SanitizedClinicSipTrunkConfig {
    SipCryptoService.validateConfiguration();

    const decUsername = decryptStoredField(stored.sipUsername);
    const hasPassword = Boolean(stored.sipPassword && stored.sipPassword.length > 0);
    // Verify password ciphertext integrity if present, without retaining plaintext in return object
    if (stored.sipPassword && SipCryptoService.isEncrypted(stored.sipPassword)) {
      SipCryptoService.decryptSecret(stored.sipPassword);
    }

    const decAllowedIps = Array.isArray(stored.allowedIps)
      ? stored.allowedIps
          .map((ip) => decryptStoredField(ip))
          .filter((ip): ip is string => Boolean(ip))
      : [];

    const secretKeyNames: string[] = [];
    if (stored.providerSecrets) {
      for (const [k, v] of Object.entries(stored.providerSecrets)) {
        if (v) {
          if (SipCryptoService.isEncrypted(v)) {
            SipCryptoService.decryptSecret(v);
          }
          secretKeyNames.push(k);
        }
      }
    }

    const sanitizedExtensions: SanitizedSipExtensionMapping[] = (stored.extensions || []).map((ext) => {
      const decPstn = decryptStoredField(ext.fallbackPstn);
      return {
        extension: ext.extension,
        label: ext.label,
        department: ext.department,
        ...(ext.staffName ? { staffName: ext.staffName } : {}),
        ...(decPstn ? { fallbackPstn: SipCryptoService.maskPstn(decPstn) } : {}),
        hasFallbackPstn: Boolean(decPstn),
      };
    });

    const keyId =
      SipCryptoService.extractKeyId(stored.sipPassword) ||
      SipCryptoService.extractKeyId(stored.sipUsername) ||
      SipCryptoService.extractKeyId(stored.extensions?.find((e) => e.fallbackPstn)?.fallbackPstn) ||
      SipCryptoService.getKeyStatus().activeKeyId;

    const encryptedAtRest =
      (!stored.sipPassword || SipCryptoService.isEncrypted(stored.sipPassword)) &&
      (!stored.sipUsername || SipCryptoService.isEncrypted(stored.sipUsername)) &&
      (stored.extensions || []).every((e) => !e.fallbackPstn || SipCryptoService.isEncrypted(e.fallbackPstn)) &&
      (stored.allowedIps || []).every((ip) => !ip || SipCryptoService.isEncrypted(ip));

    const {
      sipUsername: _u,
      sipPassword: _p,
      allowedIps: _ips,
      providerSecrets: _ps,
      extensions: _exts,
      ...baseFields
    } = stored;

    return {
      ...baseFields,
      ...(decUsername ? { sipUsername: SipCryptoService.maskUsername(decUsername) } : {}),
      hasSipUsername: Boolean(decUsername),
      hasSipPassword: hasPassword,
      sipPasswordMasked: hasPassword ? SipCryptoService.maskPassword() : null,
      ...(decAllowedIps.length > 0
        ? { allowedIps: decAllowedIps.map((ip) => SipCryptoService.maskIp(ip) || '•••.•••.•••.•••') }
        : {}),
      hasAllowedIps: decAllowedIps.length > 0,
      configuredProviderSecrets: secretKeyNames,
      extensions: sanitizedExtensions,
      encryptionStatus: {
        encryptedAtRest,
        keyId,
      },
    };
  }

  private getOrCreateStoredRecord(clinicId: string = 'clinic-default'): ClinicSipTrunkConfig {
    SipCryptoService.validateConfiguration();

    const existing = sipTrunkStore.get(clinicId);
    if (existing) {
      return existing;
    }

    const profile = clinicProfileService.getProfile(clinicId);
    const now = new Date().toISOString();
    const newPlaintextConfig: ClinicSipTrunkConfig = {
      id: clinicId,
      clinicId,
      clinicName: profile.name || 'EnamelSoft Dental Clinic',
      enabled: true,
      providerPreset: 'custom',
      authType: 'credential',
      pbxDomain: 'sip.clinic-pbx.local',
      sipPort: 5061,
      transport: 'tls',
      sipUsername: `clinic_${clinicId.replace(/[^a-zA-Z0-9]/g, '')}`,
      assignedSipUri: `sip:${clinicId}@sip.enamelsoft.ai`,
      extensions: [
        { extension: '101', label: 'Front Desk Reception', department: 'reception', fallbackPstn: profile.contact.phone },
        { extension: '103', label: 'Insurance & Billing', department: 'billing' },
        { extension: '104', label: 'Emergency Operatory', department: 'clinical_emergency' },
      ],
      defaultTransferExtension: '101',
      emergencyTransferExtension: '104',
      billingTransferExtension: '103',
      ringTimeoutSeconds: 20,
      enableTlsSrtp: true,
      recordCalls: true,
      createdAt: now,
      updatedAt: now,
    };

    const encrypted = this.encryptRecordSecrets(newPlaintextConfig);
    sipTrunkStore.set(encrypted);
    this.flushStoreAtomicallyOrThrow();
    return encrypted;
  }

  private seedDefaultConfigIfNeeded(): void {
    const defaultClinicId = 'clinic-default';
    if (!sipTrunkStore.get(defaultClinicId)) {
      const now = new Date().toISOString();
      const defaultPlaintextConfig: ClinicSipTrunkConfig = {
        id: defaultClinicId,
        clinicId: defaultClinicId,
        clinicName: 'EnamelSoft Modern Dental Care',
        enabled: true,
        providerPreset: 'telnyx',
        authType: 'credential',
        pbxDomain: 'sip.enamelsoft.telnyx.com',
        sipPort: 5061,
        transport: 'tls',
        sipUsername: 'enamelsoft_dental_trunk',
        assignedSipUri: `sip:${defaultClinicId}@sip.enamelsoft.ai`,
        extensions: [
          { extension: '101', label: 'Front Desk Coordinator', department: 'reception', staffName: 'Jessica Miller', fallbackPstn: '+15552345678' },
          { extension: '102', label: 'Treatment Coordinator', department: 'treatment', staffName: 'David Chen', fallbackPstn: '+15552345679' },
          { extension: '103', label: 'Insurance & Billing Specialist', department: 'billing', staffName: 'Sarah Jenkins', fallbackPstn: '+15552345680' },
          { extension: '104', label: 'Emergency Doctor Operatory 1', department: 'clinical_emergency', staffName: 'Dr. Sarah Vance, DDS', fallbackPstn: '+15552345681' },
        ],
        defaultTransferExtension: '101',
        emergencyTransferExtension: '104',
        billingTransferExtension: '103',
        ringTimeoutSeconds: 20,
        enableTlsSrtp: true,
        recordCalls: true,
        createdAt: now,
        updatedAt: now,
      };
      const encrypted = this.encryptRecordSecrets(defaultPlaintextConfig);
      sipTrunkStore.set(encrypted);
      this.flushStoreAtomicallyOrThrow();
    }
  }

  private writeRecordsAtomically(
    filePath: string,
    records: ClinicSipTrunkConfig[],
    writeTempHook?: (tmpPath: string, payload: string) => void
  ): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const validated = records.map((r) => assertRecordEncryptedForDisk(r));
    const payload = JSON.stringify(validated, null, 2);
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      if (writeTempHook) {
        writeTempHook(tmpPath, payload);
      } else {
        fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      }
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Ignore cleanup failure on error path
      }
      throw err;
    }
  }

  private flushStoreAtomicallyOrThrow(): void {
    sipTrunkStore.cancelPendingFlush();
    const records = sipTrunkStore.all().map((r) => {
      const enc = this.encryptRecordSecrets(r);
      sipTrunkStore.set(enc);
      sipTrunkStore.cancelPendingFlush();
      return enc;
    });
    this.writeRecordsAtomically(SIP_TRUNKS_FILE, records);
  }

  public reloadFromDiskForRecoveryTest(): void {
    SipCryptoService.validateConfiguration();
    sipTrunkStore.reload();
  }

  /**
   * Returns true if a persisted SIP trunk configuration already exists for this clinicId.
   */
  public hasClinicSipConfig(clinicId: string): boolean {
    if (!clinicId || typeof clinicId !== 'string') return false;
    return Boolean(sipTrunkStore.get(clinicId.trim()));
  }

  /**
   * Retrieves sanitized SIP Trunk configuration safe for API responses and UI rendering.
   * Never exposes raw sipPassword, providerSecrets, or plaintext sipUsername / fallbackPstn.
   */
  public getClinicSipConfig(clinicId: string = 'clinic-default'): SanitizedClinicSipTrunkConfig {
    const stored = this.getOrCreateStoredRecord(clinicId);
    return this.sanitizeStoredRecord(stored);
  }

  /**
   * Alias clarifying sanitized external view.
   */
  public getSanitizedClinicSipConfig(clinicId: string = 'clinic-default'): SanitizedClinicSipTrunkConfig {
    return this.getClinicSipConfig(clinicId);
  }

  /**
   * Retrieves decrypted SIP Trunk configuration strictly for trusted internal telephony execution.
   * Do NOT return directly from HTTP routes or frontend endpoints.
   */
  public getTrustedSipConfig(clinicId: string = 'clinic-default'): ClinicSipTrunkConfig {
    const stored = this.getOrCreateStoredRecord(clinicId);
    return this.decryptRecordSecrets(stored);
  }

  /**
   * Updates or saves a clinic's SIP Trunk configuration while encrypting secrets at rest
   * and preserving existing encrypted secrets when fields are omitted, blank, or masked.
   */
  public saveClinicSipConfig(config: SaveClinicSipConfigInput): SanitizedClinicSipTrunkConfig {
    SipCryptoService.validateConfiguration();
    const existingStored = this.getOrCreateStoredRecord(config.clinicId);

    const {
      clearSipPassword,
      clearSipUsername,
      clearAllowedIps,
      clearProviderSecretKeys,
      extensions: incomingExtensions,
      sipUsername: incomingUsername,
      sipPassword: incomingPassword,
      allowedIps: incomingAllowedIps,
      providerSecrets: incomingProviderSecrets,
      ...safeUpdates
    } = config;

    // Resolve sipUsername (preserve existing encrypted value if omitted/blank/masked)
    let nextUsername: string | undefined;
    if (clearSipUsername) {
      nextUsername = undefined;
    } else if (
      incomingUsername === undefined ||
      incomingUsername.trim() === '' ||
      SipCryptoService.isMaskedValue(incomingUsername)
    ) {
      nextUsername = encryptIfPlaintext(existingStored.sipUsername);
    } else {
      nextUsername = encryptIfPlaintext(incomingUsername);
    }

    // Resolve sipPassword (preserve existing encrypted value if omitted/blank/masked)
    let nextPassword: string | undefined;
    if (clearSipPassword) {
      nextPassword = undefined;
    } else if (
      incomingPassword === undefined ||
      incomingPassword.trim() === '' ||
      SipCryptoService.isMaskedValue(incomingPassword)
    ) {
      nextPassword = encryptIfPlaintext(existingStored.sipPassword);
    } else {
      nextPassword = encryptIfPlaintext(incomingPassword);
    }

    // Resolve extensions (preserve existing encrypted fallbackPstn when omitted/blank/masked)
    let nextExtensions: SipExtensionMapping[];
    if (incomingExtensions === undefined) {
      nextExtensions = (existingStored.extensions || []).map((ext) => ({
        ...ext,
        fallbackPstn: encryptIfPlaintext(ext.fallbackPstn),
      }));
    } else {
      nextExtensions = incomingExtensions.map((ext) => {
        const existingExt = existingStored.extensions?.find((e) => e.extension === ext.extension);
        let nextPstn: string | undefined;
        if (ext.clearFallbackPstn) {
          nextPstn = undefined;
        } else if (
          ext.fallbackPstn === undefined ||
          ext.fallbackPstn.trim() === '' ||
          SipCryptoService.isMaskedValue(ext.fallbackPstn)
        ) {
          nextPstn = encryptIfPlaintext(existingExt?.fallbackPstn);
        } else {
          nextPstn = encryptIfPlaintext(ext.fallbackPstn);
        }
        return {
          extension: ext.extension,
          label: ext.label,
          department: ext.department,
          ...(ext.staffName ? { staffName: ext.staffName } : {}),
          ...(nextPstn ? { fallbackPstn: nextPstn } : {}),
        };
      });
    }

    // Resolve allowedIps
    let nextAllowedIps: string[] | undefined;
    if (clearAllowedIps) {
      nextAllowedIps = undefined;
    } else if (incomingAllowedIps === undefined) {
      nextAllowedIps = existingStored.allowedIps
        ?.map((ip) => encryptIfPlaintext(ip))
        .filter((ip): ip is string => Boolean(ip));
    } else if (
      incomingAllowedIps.length > 0 &&
      incomingAllowedIps.every((ip) => SipCryptoService.isMaskedValue(ip))
    ) {
      nextAllowedIps = existingStored.allowedIps
        ?.map((ip) => encryptIfPlaintext(ip))
        .filter((ip): ip is string => Boolean(ip));
    } else {
      nextAllowedIps = incomingAllowedIps
        .map((ip, idx) => {
          if (SipCryptoService.isMaskedValue(ip)) {
            return encryptIfPlaintext(existingStored.allowedIps?.[idx]);
          }
          return encryptIfPlaintext(ip);
        })
        .filter((ip): ip is string => Boolean(ip));
    }

    // Resolve providerSecrets
    const mergedSecrets: Record<string, string> = {};
    if (existingStored.providerSecrets) {
      for (const [k, v] of Object.entries(existingStored.providerSecrets)) {
        const enc = encryptIfPlaintext(v);
        if (enc) mergedSecrets[k] = enc;
      }
    }
    if (Array.isArray(clearProviderSecretKeys)) {
      for (const k of clearProviderSecretKeys) {
        delete mergedSecrets[k];
      }
    }
    if (incomingProviderSecrets) {
      for (const [k, v] of Object.entries(incomingProviderSecrets)) {
        if (!k || typeof v !== 'string') continue;
        if (v.trim() === '' || SipCryptoService.isMaskedValue(v)) {
          continue; // preserve existing value for this key
        }
        const enc = encryptIfPlaintext(v);
        if (enc) mergedSecrets[k] = enc;
      }
    }

    const updatedEncrypted: ClinicSipTrunkConfig = assertRecordEncryptedForDisk({
      ...existingStored,
      ...safeUpdates,
      id: config.clinicId,
      clinicId: config.clinicId,
      assignedSipUri: `sip:${config.clinicId}@sip.enamelsoft.ai`,
      ...(nextUsername ? { sipUsername: nextUsername } : {}),
      ...(nextPassword ? { sipPassword: nextPassword } : {}),
      ...(nextAllowedIps && nextAllowedIps.length > 0 ? { allowedIps: nextAllowedIps } : {}),
      ...(Object.keys(mergedSecrets).length > 0 ? { providerSecrets: mergedSecrets } : {}),
      extensions: nextExtensions,
      updatedAt: new Date().toISOString(),
    });

    if (!nextUsername) delete updatedEncrypted.sipUsername;
    if (!nextPassword) delete updatedEncrypted.sipPassword;
    if (!nextAllowedIps || nextAllowedIps.length === 0) delete updatedEncrypted.allowedIps;
    if (Object.keys(mergedSecrets).length === 0) delete updatedEncrypted.providerSecrets;

    const prevStored = sipTrunkStore.get(config.clinicId);
    sipTrunkStore.set(updatedEncrypted);
    try {
      this.flushStoreAtomicallyOrThrow();
    } catch (err) {
      sipTrunkStore.cancelPendingFlush();
      if (prevStored) {
        sipTrunkStore.set(prevStored);
        sipTrunkStore.cancelPendingFlush();
      } else {
        sipTrunkStore.delete(config.clinicId);
        sipTrunkStore.cancelPendingFlush();
      }
      throw err;
    }
    return this.sanitizeStoredRecord(updatedEncrypted);
  }

  /**
   * Generates preset configurations for popular dental PBX providers (RingCentral, Nextiva, Mango Voice, FreePBX)
   * while preserving existing encrypted SIP credentials and extension PSTN numbers.
   */
  public applyProviderPreset(clinicId: string, preset: PbxProviderPreset): SanitizedClinicSipTrunkConfig {
    let presetOverrides: Partial<ClinicSipTrunkConfig> = {};

    switch (preset) {
      case 'ringcentral':
        presetOverrides = {
          providerPreset: 'ringcentral',
          pbxDomain: 'sip.ringcentral.com',
          sipPort: 5061,
          transport: 'tls',
          enableTlsSrtp: true,
        };
        break;
      case 'nextiva':
        presetOverrides = {
          providerPreset: 'nextiva',
          pbxDomain: 'sbc.nextiva.com',
          sipPort: 5061,
          transport: 'tls',
          enableTlsSrtp: true,
        };
        break;
      case 'mangovoice':
        presetOverrides = {
          providerPreset: 'mangovoice',
          pbxDomain: 'sip.mangovoice.com',
          sipPort: 5060,
          transport: 'udp',
          enableTlsSrtp: false,
        };
        break;
      case 'freepbx':
        presetOverrides = {
          providerPreset: 'freepbx',
          pbxDomain: 'pbx.local',
          sipPort: 5060,
          transport: 'udp',
          authType: 'ip_acl',
        };
        break;
      case 'exotel':
        presetOverrides = {
          providerPreset: 'exotel',
          pbxDomain: 'pstn.in2.exotel.com',
          sipPort: 5060,
          transport: 'tcp',
          authType: 'ip_acl',
          enableTlsSrtp: false,
        };
        break;
      case 'ozonetel':
        presetOverrides = {
          providerPreset: 'ozonetel',
          pbxDomain: 'sip.ozonetel.com',
          sipPort: 5060,
          transport: 'udp',
          authType: 'ip_acl',
          enableTlsSrtp: false,
        };
        break;
      case 'myoperator':
        presetOverrides = {
          providerPreset: 'myoperator',
          pbxDomain: 'sip.myoperator.co',
          sipPort: 5060,
          transport: 'udp',
          authType: 'credential',
          enableTlsSrtp: false,
        };
        break;
      case 'plivo_in':
        presetOverrides = {
          providerPreset: 'plivo_in',
          pbxDomain: 'phone.plivo.com',
          sipPort: 5061,
          transport: 'tls',
          authType: 'credential',
          enableTlsSrtp: true,
        };
        break;
      case 'airtel_sip':
        presetOverrides = {
          providerPreset: 'airtel_sip',
          pbxDomain: 'sbc.airtelbusiness.in',
          sipPort: 5060,
          transport: 'tcp',
          authType: 'ip_acl',
          enableTlsSrtp: false,
        };
        break;
      case 'jio_sip':
        presetOverrides = {
          providerPreset: 'jio_sip',
          pbxDomain: 'ims.jio.com',
          sipPort: 5060,
          transport: 'tcp',
          authType: 'ip_acl',
          enableTlsSrtp: false,
        };
        break;
      case 'telnyx':
      default:
        presetOverrides = {
          providerPreset: 'telnyx',
          pbxDomain: 'sip.telnyx.com',
          sipPort: 5061,
          transport: 'tls',
          enableTlsSrtp: true,
        };
        break;
    }

    return this.saveClinicSipConfig({
      clinicId,
      ...presetOverrides,
    });
  }

  /**
   * Exports a sanitized configuration suitable for portability without exposing secrets.
   */
  public exportSanitizedConfig(clinicId: string): {
    exportedAt: string;
    formatVersion: number;
    config: SanitizedClinicSipTrunkConfig;
  } {
    return {
      exportedAt: new Date().toISOString(),
      formatVersion: 1,
      config: this.getClinicSipConfig(clinicId),
    };
  }

  /**
   * Imports configuration while keeping existing encrypted credentials intact if masked/omitted.
   */
  public importSanitizedConfig(
    clinicId: string,
    payload: Partial<SaveClinicSipConfigInput>
  ): SanitizedClinicSipTrunkConfig {
    const { clinicId: _ignored, id: _ignoredId, assignedSipUri: _ignoredUri, ...safePayload } = payload as any;
    return this.saveClinicSipConfig({
      ...safePayload,
      clinicId,
    });
  }

  /**
   * Controlled, idempotent migration for legacy plaintext SIP records on disk.
   * Creates an encrypted recoverable backup before atomic replacement and verifies decryption afterward.
   */
  public migrateLegacyPlaintextRecords(options?: {
    dryRun?: boolean;
    backupDir?: string;
    writeTempHook?: (tmpPath: string, payload: string) => void;
  }): SipMigrationSummary {
    SipCryptoService.validateConfiguration();

    if (!fs.existsSync(SIP_TRUNKS_FILE)) {
      return {
        totalRecords: 0,
        migratedRecords: 0,
        alreadyEncryptedRecords: 0,
        migratedFields: 0,
        verifiedRecords: 0,
        backupPath: null,
      };
    }

    const rawText = fs.readFileSync(SIP_TRUNKS_FILE, 'utf8');
    const records = JSON.parse(rawText) as ClinicSipTrunkConfig[];

    let migratedRecords = 0;
    let alreadyEncryptedRecords = 0;
    let migratedFields = 0;
    const expectedDigests: Array<{ clinicId: string; field: string; sha256: string }> = [];
    const nextRecords: ClinicSipTrunkConfig[] = [];

    for (const record of records) {
      let recordChanged = false;
      const trackField = (fieldName: string, plaintext: string) => {
        expectedDigests.push({
          clinicId: record.clinicId,
          field: fieldName,
          sha256: crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex'),
        });
      };

      const migrateVal = (val: string | undefined, fieldName: string): string | undefined => {
        if (!val) return undefined;
        if (SipCryptoService.isEncrypted(val)) {
          const dec = SipCryptoService.decryptSecret(val);
          trackField(fieldName, dec);
          return val;
        }
        if (val.startsWith('enc:')) {
          throw new SipDecryptionError(`Unsupported encrypted prefix on ${record.clinicId}.${fieldName}`);
        }
        recordChanged = true;
        migratedFields++;
        trackField(fieldName, val);
        return SipCryptoService.encryptSecret(val);
      };

      const nextUsername = migrateVal(record.sipUsername, 'sipUsername');
      const nextPassword = migrateVal(record.sipPassword, 'sipPassword');
      const nextAllowedIps = Array.isArray(record.allowedIps)
        ? record.allowedIps
            .map((ip, idx) => migrateVal(ip, `allowedIps[${idx}]`))
            .filter((ip): ip is string => Boolean(ip))
        : undefined;

      let nextProviderSecrets: Record<string, string> | undefined;
      if (record.providerSecrets) {
        nextProviderSecrets = {};
        for (const [k, v] of Object.entries(record.providerSecrets)) {
          const enc = migrateVal(v, `providerSecrets.${k}`);
          if (enc) nextProviderSecrets[k] = enc;
        }
      }

      const nextExtensions = (record.extensions || []).map((ext) => {
        const nextPstn = migrateVal(ext.fallbackPstn, `extensions[${ext.extension}].fallbackPstn`);
        return {
          ...ext,
          ...(nextPstn ? { fallbackPstn: nextPstn } : {}),
        };
      });

      if (recordChanged) {
        migratedRecords++;
      } else {
        alreadyEncryptedRecords++;
      }

      const updatedRecord: ClinicSipTrunkConfig = {
        ...record,
        ...(nextUsername ? { sipUsername: nextUsername } : {}),
        ...(nextPassword ? { sipPassword: nextPassword } : {}),
        ...(nextAllowedIps && nextAllowedIps.length > 0 ? { allowedIps: nextAllowedIps } : {}),
        ...(nextProviderSecrets && Object.keys(nextProviderSecrets).length > 0
          ? { providerSecrets: nextProviderSecrets }
          : {}),
        extensions: nextExtensions,
      };
      if (!nextUsername) delete updatedRecord.sipUsername;
      if (!nextPassword) delete updatedRecord.sipPassword;
      if (!nextAllowedIps || nextAllowedIps.length === 0) delete updatedRecord.allowedIps;
      if (!nextProviderSecrets || Object.keys(nextProviderSecrets).length === 0) delete updatedRecord.providerSecrets;

      nextRecords.push(updatedRecord);
    }

    if (migratedFields === 0 || options?.dryRun) {
      return {
        totalRecords: records.length,
        migratedRecords: options?.dryRun ? migratedRecords : 0,
        alreadyEncryptedRecords,
        migratedFields,
        verifiedRecords: options?.dryRun ? 0 : records.length,
        backupPath: null,
      };
    }

    // Create recoverable encrypted backup (zero plaintext backup on disk)
    const backupDir = options?.backupDir || DEFAULT_BACKUP_DIR;
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    }
    const backupPath = path.join(backupDir, `clinic_sip_trunks.migration-${Date.now()}.enc`);
    const encryptedBackup = SipCryptoService.encryptSecret(rawText);
    const backupTmp = `${backupPath}.tmp.${process.pid}`;
    fs.writeFileSync(backupTmp, encryptedBackup, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(backupTmp, backupPath);

    // Atomic replacement of clinic_sip_trunks.json
    this.writeRecordsAtomically(SIP_TRUNKS_FILE, nextRecords, options?.writeTempHook);

    // Post-migration verification from disk
    const diskAfter = JSON.parse(fs.readFileSync(SIP_TRUNKS_FILE, 'utf8')) as ClinicSipTrunkConfig[];
    for (const rec of diskAfter) {
      assertRecordEncryptedForDisk(rec);
      const dec = this.decryptRecordSecrets(rec);
      const checkField = (fieldName: string, actualVal?: string) => {
        const expected = expectedDigests.find((d) => d.clinicId === rec.clinicId && d.field === fieldName);
        if (expected && actualVal !== undefined) {
          const actualSha = crypto.createHash('sha256').update(actualVal, 'utf8').digest('hex');
          if (actualSha !== expected.sha256) {
            throw new SipCryptoError(`Post-migration verification mismatch on ${rec.clinicId}.${fieldName}`);
          }
        }
      };
      checkField('sipUsername', dec.sipUsername);
      checkField('sipPassword', dec.sipPassword);
      dec.allowedIps?.forEach((ip, idx) => checkField(`allowedIps[${idx}]`, ip));
      if (dec.providerSecrets) {
        for (const [k, v] of Object.entries(dec.providerSecrets)) {
          checkField(`providerSecrets.${k}`, v);
        }
      }
      for (const ext of dec.extensions) {
        checkField(`extensions[${ext.extension}].fallbackPstn`, ext.fallbackPstn);
      }
    }
    sipTrunkStore.reload();

    return {
      totalRecords: records.length,
      migratedRecords,
      alreadyEncryptedRecords,
      migratedFields,
      verifiedRecords: diskAfter.length,
      backupPath,
    };
  }

  /**
   * Re-encrypts all stored SIP ciphertexts under the current active key ID.
   * Requires prior key IDs to be present in SIP_ENCRYPTION_PREVIOUS_KEYS.
   */
  public rotateEncryptionKeys(options?: {
    dryRun?: boolean;
    backupDir?: string;
    writeTempHook?: (tmpPath: string, payload: string) => void;
  }): SipKeyRotationSummary {
    const keyStatus = SipCryptoService.validateConfiguration();
    const activeKeyId = keyStatus.activeKeyId!;

    if (!fs.existsSync(SIP_TRUNKS_FILE)) {
      return {
        totalRecords: 0,
        rotatedRecords: 0,
        alreadyActiveRecords: 0,
        rotatedFields: 0,
        verifiedRecords: 0,
        activeKeyId,
        backupPath: null,
      };
    }

    const rawText = fs.readFileSync(SIP_TRUNKS_FILE, 'utf8');
    const records = JSON.parse(rawText) as ClinicSipTrunkConfig[];

    let rotatedRecords = 0;
    let alreadyActiveRecords = 0;
    let rotatedFields = 0;
    const expectedDigests: Array<{ clinicId: string; field: string; sha256: string }> = [];
    const nextRecords: ClinicSipTrunkConfig[] = [];

    for (const record of records) {
      let recordRotated = false;
      const rotateField = (val: string | undefined, fieldName: string): string | undefined => {
        if (!val) return undefined;
        const { ciphertext, rotated } = SipCryptoService.rotateCiphertext(val);
        const dec = SipCryptoService.decryptSecret(ciphertext);
        expectedDigests.push({
          clinicId: record.clinicId,
          field: fieldName,
          sha256: crypto.createHash('sha256').update(dec, 'utf8').digest('hex'),
        });
        if (rotated) {
          recordRotated = true;
          rotatedFields++;
        }
        return ciphertext;
      };

      const nextUsername = rotateField(record.sipUsername, 'sipUsername');
      const nextPassword = rotateField(record.sipPassword, 'sipPassword');
      const nextAllowedIps = Array.isArray(record.allowedIps)
        ? record.allowedIps
            .map((ip, idx) => rotateField(ip, `allowedIps[${idx}]`))
            .filter((ip): ip is string => Boolean(ip))
        : undefined;

      let nextProviderSecrets: Record<string, string> | undefined;
      if (record.providerSecrets) {
        nextProviderSecrets = {};
        for (const [k, v] of Object.entries(record.providerSecrets)) {
          const rotatedVal = rotateField(v, `providerSecrets.${k}`);
          if (rotatedVal) nextProviderSecrets[k] = rotatedVal;
        }
      }

      const nextExtensions = (record.extensions || []).map((ext) => {
        const nextPstn = rotateField(ext.fallbackPstn, `extensions[${ext.extension}].fallbackPstn`);
        return {
          ...ext,
          ...(nextPstn ? { fallbackPstn: nextPstn } : {}),
        };
      });

      if (recordRotated) {
        rotatedRecords++;
      } else {
        alreadyActiveRecords++;
      }

      const nextRecord: ClinicSipTrunkConfig = {
        ...record,
        ...(nextUsername ? { sipUsername: nextUsername } : {}),
        ...(nextPassword ? { sipPassword: nextPassword } : {}),
        ...(nextAllowedIps && nextAllowedIps.length > 0 ? { allowedIps: nextAllowedIps } : {}),
        ...(nextProviderSecrets && Object.keys(nextProviderSecrets).length > 0
          ? { providerSecrets: nextProviderSecrets }
          : {}),
        extensions: nextExtensions,
      };
      if (!nextUsername) delete nextRecord.sipUsername;
      if (!nextPassword) delete nextRecord.sipPassword;
      if (!nextAllowedIps || nextAllowedIps.length === 0) delete nextRecord.allowedIps;
      if (!nextProviderSecrets || Object.keys(nextProviderSecrets).length === 0) delete nextRecord.providerSecrets;

      nextRecords.push(nextRecord);
    }

    if (rotatedFields === 0 || options?.dryRun) {
      return {
        totalRecords: records.length,
        rotatedRecords: options?.dryRun ? rotatedRecords : 0,
        alreadyActiveRecords,
        rotatedFields,
        verifiedRecords: options?.dryRun ? 0 : records.length,
        activeKeyId,
        backupPath: null,
      };
    }

    const backupDir = options?.backupDir || DEFAULT_BACKUP_DIR;
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    }
    const backupPath = path.join(backupDir, `clinic_sip_trunks.rotation-${Date.now()}.enc`);
    const encryptedBackup = SipCryptoService.encryptSecret(rawText);
    const backupTmp = `${backupPath}.tmp.${process.pid}`;
    fs.writeFileSync(backupTmp, encryptedBackup, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(backupTmp, backupPath);

    this.writeRecordsAtomically(SIP_TRUNKS_FILE, nextRecords, options?.writeTempHook);

    const diskAfter = JSON.parse(fs.readFileSync(SIP_TRUNKS_FILE, 'utf8')) as ClinicSipTrunkConfig[];
    for (const rec of diskAfter) {
      assertRecordEncryptedForDisk(rec);
      const dec = this.decryptRecordSecrets(rec);
      const verifyField = (fieldName: string, encVal?: string, actualPlain?: string) => {
        if (!encVal) return;
        if (SipCryptoService.extractKeyId(encVal) !== activeKeyId) {
          throw new SipCryptoError(`Key rotation verification failed: ${rec.clinicId}.${fieldName} not on ${activeKeyId}`);
        }
        const expected = expectedDigests.find((d) => d.clinicId === rec.clinicId && d.field === fieldName);
        if (expected && actualPlain !== undefined) {
          const actualSha = crypto.createHash('sha256').update(actualPlain, 'utf8').digest('hex');
          if (actualSha !== expected.sha256) {
            throw new SipCryptoError(`Post-rotation digest mismatch on ${rec.clinicId}.${fieldName}`);
          }
        }
      };
      verifyField('sipUsername', rec.sipUsername, dec.sipUsername);
      verifyField('sipPassword', rec.sipPassword, dec.sipPassword);
      rec.allowedIps?.forEach((encIp, idx) => verifyField(`allowedIps[${idx}]`, encIp, dec.allowedIps?.[idx]));
      if (rec.providerSecrets) {
        for (const [k, v] of Object.entries(rec.providerSecrets)) {
          verifyField(`providerSecrets.${k}`, v, dec.providerSecrets?.[k]);
        }
      }
      for (const ext of rec.extensions) {
        const decExt = dec.extensions.find((e) => e.extension === ext.extension);
        verifyField(`extensions[${ext.extension}].fallbackPstn`, ext.fallbackPstn, decExt?.fallbackPstn);
      }
    }
    sipTrunkStore.reload();

    return {
      totalRecords: records.length,
      rotatedRecords,
      alreadyActiveRecords,
      rotatedFields,
      verifiedRecords: diskAfter.length,
      activeKeyId,
      backupPath,
    };
  }

  /**
   * Restores an encrypted backup file atomically after decrypting and verifying its JSON payload.
   */
  public restoreEncryptedBackup(backupPath: string): { restoredRecords: number } {
    SipCryptoService.validateConfiguration();
    const encryptedPayload = fs.readFileSync(backupPath, 'utf8');
    const rawJson = SipCryptoService.decryptSecret(encryptedPayload);
    const parsed = JSON.parse(rawJson) as ClinicSipTrunkConfig[];
    if (!Array.isArray(parsed)) {
      throw new SipCryptoError('Encrypted backup payload is not a valid SIP configuration array.');
    }

    const tmpPath = `${SIP_TRUNKS_FILE}.restore.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, rawJson, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, SIP_TRUNKS_FILE);
    } catch (err) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      throw err;
    }

    this.reloadFromDiskForRecoveryTest();
    return { restoredRecords: parsed.length };
  }

  public getKeyStatus(): SipKeyStatus {
    return SipCryptoService.getKeyStatus();
  }

  /**
   * Resolves target SIP extension based on AI caller intent (trusted internal execution)
   */
  public resolveTargetExtension(
    clinicId: string,
    intentCategory: string
  ): { extension: string; label: string; department: SipExtensionMapping['department']; fallbackPstn?: string } {
    const config = this.getTrustedSipConfig(clinicId);

    // Emergency Toothache / Clinical Pain
    if (intentCategory === 'EMERGENCY_TOOTHACHE' || intentCategory === 'POST_OP_CLINICAL_QUESTION' || intentCategory === 'clinical_emergency') {
      const ext = config.extensions.find(e => e.extension === config.emergencyTransferExtension)
        || config.extensions.find(e => e.department === 'clinical_emergency')
        || { extension: config.defaultTransferExtension, label: 'Front Desk', department: 'reception' as const };
      return ext;
    }

    // Insurance / Billing Inquiries
    if (intentCategory === 'INSURANCE_COPAY_INQUIRY' || intentCategory === 'billing') {
      const ext = config.extensions.find(e => e.extension === config.billingTransferExtension)
        || config.extensions.find(e => e.department === 'billing')
        || { extension: config.defaultTransferExtension, label: 'Front Desk', department: 'reception' as const };
      return ext;
    }

    // Default to Front Desk / Receptionist
    const defaultExt = config.extensions.find(e => e.extension === config.defaultTransferExtension)
      || config.extensions[0]
      || { extension: '101', label: 'Front Desk', department: 'reception' as const };

    return defaultExt;
  }

  /**
   * Handles Inbound SIP Call and generates compliant TeXML greeting
   */
  public handleInboundSipCall(details: InboundSipCallDetails): string {
    const clinicId = details.clinicId || this.extractClinicIdFromSipUri(details.toSipUri) || 'clinic-default';
    const config = this.getTrustedSipConfig(clinicId);
    const profile = clinicProfileService.getProfile(clinicId);
    const doctor = clinicProfileService.getLeadDoctorName(profile.clinicId);
    const clinicName = config.clinicName || profile.name;

    const greetingText = `Thank you for calling ${clinicName}. I am ${doctor}'s AI receptionist connected via your office phone system. How can I assist you with scheduling or dental care today?`;

    // Return TeXML with Gather speech input and SIP metadata tracking
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Gather input="speech" timeout="5" speechTimeout="auto" action="/api/v1/voice/sip/respond?clinicId=${encodeURIComponent(clinicId)}&amp;callId=${encodeURIComponent(details.callControlId)}" method="POST">
        <Say voice="Polly.Joanna-Neural" language="en-US">${this.escapeXml(greetingText)}</Say>
    </Gather>
    <Say voice="Polly.Joanna-Neural" language="en-US">I did not hear your response. If this is a dental emergency, please hold while I transfer you.</Say>
    <Dial timeout="${config.ringTimeoutSeconds}">
        <Sip>sip:${config.defaultTransferExtension}@${config.pbxDomain};transport=${config.transport}</Sip>
    </Dial>
</Response>`;
  }

  /**
   * Generates TeXML for a native SIP extension transfer with optional PSTN fallback.
   * Masks PSTN numbers during non-telephony UI simulations.
   */
  public generateSipTransferTeXml(
    clinicId: string,
    targetExtension: string,
    spokenReason: string = 'Connecting you with the front desk now. Please hold.',
    options?: { maskPstnForSimulation?: boolean }
  ): string {
    const config = this.getTrustedSipConfig(clinicId);
    const extObj = config.extensions.find(e => e.extension === targetExtension);
    const label = extObj?.label || `Extension ${targetExtension}`;
    const pbxDomain = config.pbxDomain || 'sip.telnyx.com';
    const transport = config.transport || 'tls';
    const timeout = config.ringTimeoutSeconds || 20;

    const sipUri = `sip:${targetExtension}@${pbxDomain};transport=${transport}`;

    const rawFallbackPstn = extObj?.fallbackPstn;
    const displayFallbackPstn = options?.maskPstnForSimulation && rawFallbackPstn
      ? SipCryptoService.maskPstn(rawFallbackPstn)
      : rawFallbackPstn;

    const fallbackNumberTag = displayFallbackPstn
      ? `<Number timeout="${timeout}">${this.escapeXml(displayFallbackPstn)}</Number>`
      : '';

    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Say voice="Polly.Joanna-Neural" language="en-US">${this.escapeXml(spokenReason)} Transferring to ${this.escapeXml(label)}.</Say>
    <Dial timeout="${timeout}" record="${config.recordCalls ? 'record-from-answer' : 'do-not-record'}">
        <Sip>${sipUri}</Sip>
        ${fallbackNumberTag}
    </Dial>
</Response>`;
  }

  /**
   * Helper to parse clinicId from standard SIP URIs
   * e.g. "sip:clinic-101@sip.enamelsoft.ai" -> "clinic-101"
   */
  public extractClinicIdFromSipUri(sipUri: string): string | null {
    if (!sipUri) return null;
    const match = sipUri.match(/sip:([a-zA-Z0-9_\-]+)@/i);
    return match ? match[1] : null;
  }

  /**
   * Runs an end-to-end diagnostic simulation of the SIP trunk pipeline.
   * Masks PSTN fallback numbers in returned diagnostic TeXML to prevent API secret exposure.
   */
  public simulateSipHandshake(clinicId: string, callerQuery: string = 'I have a painful broken molar'): {
    success: boolean;
    clinicId: string;
    sipUri: string;
    pbxDomain: string;
    triageCategory: string;
    targetExtension: string;
    targetLabel: string;
    generatedTeXml: string;
    tlsSecured: boolean;
    latencyEstMs: number;
  } {
    const config = this.getClinicSipConfig(clinicId);
    const triage = dentalCallTriageService.classifyCall(callerQuery, clinicId);
    const targetExt = this.resolveTargetExtension(clinicId, triage.intent);

    const isEmergency = triage.priority === 'CRITICAL_URGENT' || triage.intent === 'EMERGENCY_TOOTHACHE';
    const spokenReason = isEmergency
      ? 'I am immediately escalating you to our emergency doctor.'
      : 'Transferring you to our front desk coordinator.';

    const transferTeXml = this.generateSipTransferTeXml(clinicId, targetExt.extension, spokenReason, {
      maskPstnForSimulation: true,
    });

    return {
      success: true,
      clinicId,
      sipUri: config.assignedSipUri,
      pbxDomain: config.pbxDomain,
      triageCategory: triage.intent,
      targetExtension: targetExt.extension,
      targetLabel: targetExt.label,
      generatedTeXml: transferTeXml,
      tlsSecured: config.transport === 'tls',
      latencyEstMs: config.transport === 'tls' ? 85 : 45,
    };
  }
}

export const sipTrunkService = SipTrunkService.getInstance();
