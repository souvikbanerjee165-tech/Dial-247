import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADMIN_SECRET,
  PATIENT_JWT_SECRET,
  PHI_MASTER_SECRET,
  STAFF_SECRET,
} from '../../config/security-secrets.js';

export const PHI_CIPHER_V2_PREFIX = 'enc:phi:v2:';
export const PHI_LEGACY_V1_PREFIX = 'enc:v1:';
const PHI_BACKUP_FORMAT = 'enamelsoft.phi-backup.v1';

const IV_LENGTH = 12; // 96-bit GCM IV
const KEY_ID_REGEX = /^[A-Za-z0-9._-]{1,32}$/;
const HKDF_SALT = Buffer.from('enamelsoft.phi.crypto.v2', 'utf8');

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DEV_PHI_KEY_FILE = path.join(DATA_DIR, '.phi_dev_key.json');

const WEAK_PLACEHOLDER_PATTERNS = [
  'change-me',
  'changeme',
  'default',
  'enamelsoft',
  'example',
  'password',
  'placeholder',
  'secret',
  'testing',
  '123456',
  '000000',
];

export class PhiKeyConfigurationError extends Error {
  public readonly code = 'PhiKeyConfigurationError';
  constructor(message: string) {
    super(message);
    this.name = 'PhiKeyConfigurationError';
  }
}

export class PhiDecryptionError extends Error {
  public readonly code = 'PhiDecryptionError';
  constructor(message: string) {
    super(message);
    this.name = 'PhiDecryptionError';
  }
}

export interface PhiKeyRingStatus {
  configured: boolean;
  activeKeyId: string | null;
  previousKeyIds: string[];
  source: 'env' | 'dev-ephemeral-file' | 'unconfigured';
  devKeyPath: string;
  productionStrict: boolean;
  disallowedReuseDetected: boolean;
  error?: string;
}

export interface EncryptedPhiBackupEnvelope {
  format: typeof PHI_BACKUP_FORMAT;
  createdAt: string;
  recordCount: number;
  keyId: string;
  aad: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface DerivedPhiKeyEntry {
  keyId: string;
  fieldKey: Buffer;
  backupKey: Buffer;
}

interface PhiKeyRing {
  activeKeyId: string;
  keys: Map<string, DerivedPhiKeyEntry>;
  source: 'env' | 'dev-ephemeral-file';
}

function getDisallowedSecrets(): Array<{ label: string; value: string }> {
  const candidates: Array<{ label: string; value?: string }> = [
    { label: 'STAFF_SECRET', value: STAFF_SECRET },
    { label: 'ADMIN_SECRET', value: ADMIN_SECRET },
    { label: 'PATIENT_JWT_SECRET', value: PATIENT_JWT_SECRET },
    { label: 'PHI_MASTER_SECRET', value: PHI_MASTER_SECRET },
    { label: 'process.env.STAFF_API_KEY', value: process.env.STAFF_API_KEY },
    { label: 'process.env.ADMIN_API_KEY', value: process.env.ADMIN_API_KEY },
    { label: 'process.env.PATIENT_JWT_SECRET', value: process.env.PATIENT_JWT_SECRET },
    { label: 'process.env.PHI_MASTER_SECRET', value: process.env.PHI_MASTER_SECRET },
    { label: 'process.env.PHI_MASTER_KEY', value: process.env.PHI_MASTER_KEY },
    { label: 'process.env.SIP_ENCRYPTION_KEY', value: process.env.SIP_ENCRYPTION_KEY },
  ];
  return candidates
    .filter((item): item is { label: string; value: string } =>
      Boolean(item.value && item.value.trim().length > 0)
    )
    .map((item) => ({ label: item.label, value: item.value.trim() }));
}

function decodeBase64Flexible(raw: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_=-]+$/.test(raw)) return null;
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  try {
    const buf = Buffer.from(padded, 'base64');
    if (buf.length < 32) return null;
    const reencoded = buf.toString('base64').replace(/=+$/, '');
    if (reencoded !== normalized.replace(/=+$/, '')) return null;
    return buf;
  } catch {
    return null;
  }
}

function validateKeyId(keyId: string, envName: string): string {
  const trimmed = keyId.trim();
  if (!KEY_ID_REGEX.test(trimmed)) {
    throw new PhiKeyConfigurationError(
      `${envName} contains invalid key id "${keyId}". Use 1-32 alphanumeric, dot, underscore, or hyphen characters.`
    );
  }
  return trimmed;
}

function normalizeAndValidateKeyMaterial(rawKey: string, label: string): Buffer {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new PhiKeyConfigurationError(`${label} cannot be empty.`);
  }

  for (const disallowed of getDisallowedSecrets()) {
    if (trimmed === disallowed.value) {
      throw new PhiKeyConfigurationError(
        `${label} must use a dedicated key separated from ${disallowed.label}.`
      );
    }
  }

  const lower = trimmed.toLowerCase();
  for (const pattern of WEAK_PLACEHOLDER_PATTERNS) {
    if (lower.includes(pattern)) {
      throw new PhiKeyConfigurationError(
        `${label} contains predictable placeholder material ("${pattern}"). Provide a random 256-bit key.`
      );
    }
  }

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const rawBytes = Buffer.from(trimmed, 'hex');
    if (new Set(rawBytes).size < 10) {
      throw new PhiKeyConfigurationError(`${label} hex key fails minimum byte-entropy check.`);
    }
    return rawBytes;
  }

  const base64Buf = decodeBase64Flexible(trimmed);
  if (base64Buf && base64Buf.length >= 32) {
    if (new Set(base64Buf).size < 10) {
      throw new PhiKeyConfigurationError(`${label} base64 key fails minimum byte-entropy check.`);
    }
    return base64Buf;
  }

  if (trimmed.length < 32) {
    throw new PhiKeyConfigurationError(
      `${label} must be a 256-bit key (64 hex chars or 32+ base64 bytes) or a high-entropy passphrase of at least 32 characters.`
    );
  }

  if (new Set(trimmed).size < 10) {
    throw new PhiKeyConfigurationError(`${label} passphrase fails minimum character diversity check.`);
  }

  return Buffer.from(trimmed, 'utf8');
}

function deriveKeyEntry(keyId: string, masterMaterial: Buffer): DerivedPhiKeyEntry {
  const fieldKey = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      masterMaterial,
      HKDF_SALT,
      Buffer.from(`aes-256-gcm-field:${keyId}`, 'utf8'),
      32
    )
  );
  const backupKey = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      masterMaterial,
      HKDF_SALT,
      Buffer.from(`aes-256-gcm-backup:${keyId}`, 'utf8'),
      32
    )
  );
  return { keyId, fieldKey, backupKey };
}

function parsePreviousKeys(raw: string | undefined): Array<{ keyId: string; rawKey: string }> {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();

  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new PhiKeyConfigurationError('PHI_ENCRYPTION_PREVIOUS_KEYS is invalid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PhiKeyConfigurationError('PHI_ENCRYPTION_PREVIOUS_KEYS JSON must map keyId -> key.');
    }
    return Object.entries(parsed as Record<string, unknown>).map(([k, v]) => {
      if (typeof v !== 'string') {
        throw new PhiKeyConfigurationError(`Previous PHI key "${k}" must be a string.`);
      }
      return { keyId: validateKeyId(k, 'PHI_ENCRYPTION_PREVIOUS_KEYS'), rawKey: v };
    });
  }

  return trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':');
      if (idx <= 0 || idx === entry.length - 1) {
        throw new PhiKeyConfigurationError(
          'PHI_ENCRYPTION_PREVIOUS_KEYS must use JSON or comma-separated "<keyId>:<key>" pairs.'
        );
      }
      return {
        keyId: validateKeyId(entry.slice(0, idx), 'PHI_ENCRYPTION_PREVIOUS_KEYS'),
        rawKey: entry.slice(idx + 1),
      };
    });
}

function loadOrCreateDevPhiKey(): { keyId: string; key: string } {
  if (process.env.NODE_ENV === 'production') {
    throw new PhiKeyConfigurationError('Refusing to auto-generate PHI_ENCRYPTION_KEY in production.');
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(DEV_PHI_KEY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(DEV_PHI_KEY_FILE, 'utf8'));
      if (typeof parsed?.key === 'string' && typeof parsed?.keyId === 'string') {
        return { keyId: parsed.keyId, key: parsed.key };
      }
    } catch {
      // Regenerate malformed dev key in non-production
    }
  }
  const generated = {
    keyId: 'phi-dev-1',
    key: crypto.randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(DEV_PHI_KEY_FILE, JSON.stringify(generated, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(DEV_PHI_KEY_FILE, 0o600);
  } catch {
    // Windows ACL fallback
  }
  return { keyId: generated.keyId, key: generated.key };
}

function buildFieldAad(keyId: string, context?: string): Buffer {
  return Buffer.from(
    `${PHI_CIPHER_V2_PREFIX}${keyId}${context ? `|${context}` : ''}`,
    'utf8'
  );
}

function decryptLegacyV1(ciphertext: string): string {
  const parts = ciphertext.slice(PHI_LEGACY_V1_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new PhiDecryptionError('Malformed legacy enc:v1: PHI ciphertext.');
  }
  const [ivB64, tagB64, encB64] = parts;
  if (!ivB64 || !tagB64 || !encB64) {
    throw new PhiDecryptionError('Incomplete legacy enc:v1: PHI ciphertext.');
  }
  try {
    const legacyKey = crypto.createHash('sha256').update(PHI_MASTER_SECRET, 'utf8').digest();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      legacyKey,
      Buffer.from(ivB64, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(encB64, 'base64url')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } catch (err: any) {
    throw new PhiDecryptionError(
      `Failed to authenticate/decrypt legacy PHI field: ${err?.message || 'GCM auth failure'}`
    );
  }
}

export class PhiCryptoService {
  private static resolveKeyRing(): PhiKeyRing {
    const envKey = process.env.PHI_ENCRYPTION_KEY;
    const envKeyId = process.env.PHI_ENCRYPTION_KEY_ID;
    const isProd = process.env.NODE_ENV === 'production';

    let activeKeyRaw: string;
    let activeKeyId: string;
    let source: 'env' | 'dev-ephemeral-file';

    if (envKey !== undefined) {
      if (!envKey.trim()) {
        throw new PhiKeyConfigurationError('PHI_ENCRYPTION_KEY is set to an empty value. Failing closed.');
      }
      activeKeyRaw = envKey;
      activeKeyId = validateKeyId(envKeyId || 'k1', 'PHI_ENCRYPTION_KEY_ID');
      source = 'env';
    } else if (isProd) {
      throw new PhiKeyConfigurationError(
        'PHI_ENCRYPTION_KEY is required in production. Configure a dedicated 256-bit key separate from SIP/auth secrets.'
      );
    } else {
      const devKey = loadOrCreateDevPhiKey();
      activeKeyRaw = devKey.key;
      activeKeyId = validateKeyId(envKeyId || devKey.keyId, 'PHI_ENCRYPTION_KEY_ID');
      source = 'dev-ephemeral-file';
    }

    const keys = new Map<string, DerivedPhiKeyEntry>();
    const activeMaterial = normalizeAndValidateKeyMaterial(activeKeyRaw, 'PHI_ENCRYPTION_KEY');
    keys.set(activeKeyId, deriveKeyEntry(activeKeyId, activeMaterial));

    for (const prev of parsePreviousKeys(process.env.PHI_ENCRYPTION_PREVIOUS_KEYS)) {
      if (!keys.has(prev.keyId)) {
        const material = normalizeAndValidateKeyMaterial(
          prev.rawKey,
          `PHI_ENCRYPTION_PREVIOUS_KEYS[${prev.keyId}]`
        );
        keys.set(prev.keyId, deriveKeyEntry(prev.keyId, material));
      }
    }

    // In non-production, keep dev key readable after temporary test env key changes unless collided
    if (!isProd && fs.existsSync(DEV_PHI_KEY_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(DEV_PHI_KEY_FILE, 'utf8'));
        if (
          typeof parsed?.keyId === 'string' &&
          typeof parsed?.key === 'string' &&
          KEY_ID_REGEX.test(parsed.keyId) &&
          !keys.has(parsed.keyId)
        ) {
          keys.set(
            parsed.keyId,
            deriveKeyEntry(
              parsed.keyId,
              normalizeAndValidateKeyMaterial(parsed.key, 'DEV_PHI_KEY_FILE')
            )
          );
        }
      } catch {
        // Ignore malformed non-prod fallback file when env key is explicitly present
      }
    }

    return { activeKeyId, keys, source };
  }

  public static validateConfiguration(): PhiKeyRingStatus {
    const ring = this.resolveKeyRing();
    return {
      configured: true,
      activeKeyId: ring.activeKeyId,
      previousKeyIds: Array.from(ring.keys.keys()).filter((id) => id !== ring.activeKeyId),
      source: ring.source,
      devKeyPath: DEV_PHI_KEY_FILE,
      productionStrict: process.env.NODE_ENV === 'production',
      disallowedReuseDetected: false,
    };
  }

  public static getKeyStatus(): PhiKeyRingStatus {
    try {
      return this.validateConfiguration();
    } catch (err: any) {
      const msg = err?.message || 'Invalid PHI key configuration';
      return {
        configured: false,
        activeKeyId: null,
        previousKeyIds: [],
        source: 'unconfigured',
        devKeyPath: DEV_PHI_KEY_FILE,
        productionStrict: process.env.NODE_ENV === 'production',
        disallowedReuseDetected:
          msg.includes('separated from') || msg.includes('placeholder'),
        error: msg,
      };
    }
  }

  public static isV2Encrypted(value: unknown): value is string {
    if (typeof value !== 'string' || !value.startsWith(PHI_CIPHER_V2_PREFIX)) {
      return false;
    }
    const parts = value.slice(PHI_CIPHER_V2_PREFIX.length).split(':');
    return parts.length === 4 && parts.every((p) => p.length > 0);
  }

  public static isLegacyV1Encrypted(value: unknown): value is string {
    if (typeof value !== 'string' || !value.startsWith(PHI_LEGACY_V1_PREFIX)) {
      return false;
    }
    const parts = value.slice(PHI_LEGACY_V1_PREFIX.length).split(':');
    return parts.length === 3 && parts.every((p) => p.length > 0);
  }

  public static isEncrypted(value: unknown): boolean {
    return this.isV2Encrypted(value) || this.isLegacyV1Encrypted(value);
  }

  public static getCiphertextKeyId(value: unknown): string | null {
    if (!this.isV2Encrypted(value)) return null;
    const body = value.slice(PHI_CIPHER_V2_PREFIX.length);
    return body.slice(0, body.indexOf(':'));
  }

  public static isCurrentFormat(value: unknown): boolean {
    if (!this.isV2Encrypted(value)) return false;
    const status = this.getKeyStatus();
    if (!status.configured || !status.activeKeyId) return false;
    return this.getCiphertextKeyId(value) === status.activeKeyId;
  }

  public static encryptField(plaintext: string, context?: string): string;
  public static encryptField(plaintext: undefined, context?: string): undefined;
  public static encryptField(plaintext: string | undefined, context?: string): string | undefined;
  public static encryptField(plaintext: string | undefined, context?: string): string | undefined {
    if (typeof plaintext !== 'string' || plaintext === '') return plaintext;

    const ring = this.resolveKeyRing();
    const active = ring.keys.get(ring.activeKeyId);
    if (!active) {
      throw new PhiKeyConfigurationError(`Active PHI key "${ring.activeKeyId}" unavailable.`);
    }

    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', active.fieldKey, iv);
    cipher.setAAD(buildFieldAad(active.keyId, context));
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return [
      'enc',
      'phi',
      'v2',
      active.keyId,
      iv.toString('base64url'),
      tag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join(':');
  }

  /**
   * Decrypts a field encrypted with `enc:phi:v2:` or legacy `enc:v1:`.
   * Fails closed (throws PhiDecryptionError) if encrypted ciphertext is tampered, context mismatched, or key is missing.
   * Returns unprefixed legacy plaintext unchanged so migration jobs can read and re-encrypt it.
   */
  public static decryptField(value: string, context?: string): string;
  public static decryptField(value: undefined, context?: string): undefined;
  public static decryptField(value: string | undefined, context?: string): string | undefined;
  public static decryptField(value: string | undefined, context?: string): string | undefined {
    if (typeof value !== 'string' || value === '') return value;

    if (value.startsWith(PHI_CIPHER_V2_PREFIX)) {
      const parts = value.slice(PHI_CIPHER_V2_PREFIX.length).split(':');
      if (parts.length !== 4) {
        throw new PhiDecryptionError('Malformed enc:phi:v2 ciphertext structure.');
      }
      const [keyId, ivB64, tagB64, cipherB64] = parts;
      if (!keyId || !ivB64 || !tagB64 || !cipherB64) {
        throw new PhiDecryptionError('Incomplete enc:phi:v2 ciphertext components.');
      }
      const ring = this.resolveKeyRing();
      const entry = ring.keys.get(keyId);
      if (!entry) {
        throw new PhiDecryptionError(
          `PHI key id "${keyId}" is not available in PHI_ENCRYPTION_KEY or PHI_ENCRYPTION_PREVIOUS_KEYS.`
        );
      }

      try {
        const decipher = crypto.createDecipheriv(
          'aes-256-gcm',
          entry.fieldKey,
          Buffer.from(ivB64, 'base64url')
        );
        decipher.setAAD(buildFieldAad(keyId, context));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
        const decrypted = Buffer.concat([
          decipher.update(Buffer.from(cipherB64, 'base64url')),
          decipher.final(),
        ]);
        return decrypted.toString('utf8');
      } catch (err: any) {
        throw new PhiDecryptionError(
          `Failed to authenticate/decrypt PHI field (keyId=${keyId}): ${err?.message || 'GCM auth failure'}`
        );
      }
    }

    if (value.startsWith(PHI_LEGACY_V1_PREFIX)) {
      return decryptLegacyV1(value);
    }

    return value;
  }

  /**
   * Strict decryption helper for migrated records: refuses unencrypted plaintext strings.
   */
  public static decryptStrict(value: string, context?: string): string {
    if (!this.isEncrypted(value)) {
      throw new PhiDecryptionError('Expected encrypted PHI ciphertext on disk; found unencrypted value.');
    }
    return this.decryptField(value, context);
  }

  public static rotateCiphertext(
    value: string,
    oldContext?: string,
    newContext?: string
  ): string {
    const plaintext = this.isEncrypted(value)
      ? this.decryptField(value, oldContext)
      : value;
    return this.encryptField(plaintext, newContext ?? oldContext);
  }

  public static encryptBackup(
    payload: unknown,
    meta?: { recordCount?: number }
  ): EncryptedPhiBackupEnvelope {
    const ring = this.resolveKeyRing();
    const active = ring.keys.get(ring.activeKeyId);
    if (!active) {
      throw new PhiKeyConfigurationError(`Active PHI key "${ring.activeKeyId}" unavailable for backup.`);
    }

    const createdAt = new Date().toISOString();
    const recordCount = typeof meta?.recordCount === 'number' ? meta.recordCount : 0;
    const aad = `${PHI_BACKUP_FORMAT}|${active.keyId}|${createdAt}|${recordCount}`;
    const iv = crypto.randomBytes(IV_LENGTH);

    const cipher = crypto.createCipheriv('aes-256-gcm', active.backupKey, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
    ]);

    return {
      format: PHI_BACKUP_FORMAT,
      createdAt,
      recordCount,
      keyId: active.keyId,
      aad,
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      ciphertext: encrypted.toString('base64url'),
    };
  }

  public static decryptBackup<T = unknown>(
    serializedOrEnvelope: string | EncryptedPhiBackupEnvelope
  ): { envelope: EncryptedPhiBackupEnvelope; payload: T } {
    const envelope: EncryptedPhiBackupEnvelope =
      typeof serializedOrEnvelope === 'string'
        ? JSON.parse(serializedOrEnvelope)
        : serializedOrEnvelope;

    if (!envelope || envelope.format !== PHI_BACKUP_FORMAT) {
      throw new PhiDecryptionError('Invalid encrypted PHI backup format.');
    }

    const expectedAad = `${envelope.format}|${envelope.keyId}|${envelope.createdAt}|${envelope.recordCount}`;
    if (envelope.aad !== expectedAad) {
      throw new PhiDecryptionError('Backup AAD metadata mismatch.');
    }

    const ring = this.resolveKeyRing();
    const entry = ring.keys.get(envelope.keyId);
    if (!entry) {
      throw new PhiDecryptionError(
        `Backup key id "${envelope.keyId}" is not in active or previous PHI key ring.`
      );
    }

    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        entry.backupKey,
        Buffer.from(envelope.iv, 'base64url')
      );
      decipher.setAAD(Buffer.from(envelope.aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
      return { envelope, payload: JSON.parse(plain) as T };
    } catch (err: any) {
      throw new PhiDecryptionError(
        `Failed to authenticate/decrypt PHI backup: ${err?.message || 'GCM auth failure'}`
      );
    }
  }
}
