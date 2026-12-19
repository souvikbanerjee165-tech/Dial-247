import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  ADMIN_SECRET,
  PATIENT_JWT_SECRET,
  PHI_MASTER_SECRET,
  STAFF_SECRET,
} from '../../config/security-secrets';

const CIPHER_PREFIX = 'enc:sip:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const KEY_ID_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;
const DEV_KEY_FILE = path.join(process.cwd(), 'data', '.sip_dev_key.json');

const WEAK_KEY_PATTERNS = [
  'changeme',
  'change-me',
  'change_me',
  'secret',
  'password',
  'default',
  'placeholder',
  'example',
  'your-key',
  'your_key',
  'dummy',
  'sample',
  '12345678',
  'abcdefgh',
  '00000000',
  'ffffffff',
  'sip_encryption_key',
  'sip-encryption-key',
];

export class SipCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SipCryptoError';
  }
}

export class SipKeyConfigurationError extends SipCryptoError {
  constructor(message: string) {
    super(message);
    this.name = 'SipKeyConfigurationError';
  }
}

export class SipDecryptionError extends SipCryptoError {
  constructor(message: string) {
    super(message);
    this.name = 'SipDecryptionError';
  }
}

export interface SipKeyRing {
  activeKeyId: string;
  keys: Map<string, Buffer>;
}

export interface SipKeyStatus {
  configured: boolean;
  activeKeyId: string | null;
  availableKeyIds: string[];
  previousKeyCount: number;
  environment: string;
  error?: string;
}

interface CachedRingEntry {
  signature: string;
  ring: SipKeyRing;
}

let cachedEntry: CachedRingEntry | null = null;

function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

function getDisallowedSharedSecrets(): string[] {
  const candidates = [
    ADMIN_SECRET,
    STAFF_SECRET,
    PATIENT_JWT_SECRET,
    PHI_MASTER_SECRET,
    process.env.ADMIN_SECRET,
    process.env.STAFF_SECRET,
    process.env.PATIENT_JWT_SECRET,
    process.env.PHI_MASTER_SECRET,
    process.env.JWT_SECRET,
  ];
  return Array.from(
    new Set(
      candidates
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim())
    )
  );
}

function hasLowEntropy(raw: string): boolean {
  const uniqueChars = new Set(raw).size;
  if (uniqueChars < 8) {
    return true;
  }
  const lower = raw.toLowerCase();
  for (const pattern of WEAK_KEY_PATTERNS) {
    if (lower.includes(pattern)) {
      return true;
    }
  }
  // Detect simple repeating sequences such as "abababab..." or "12341234..."
  for (let period = 1; period <= 6; period++) {
    const chunk = raw.slice(0, period);
    if (chunk.repeat(Math.ceil(raw.length / period)).slice(0, raw.length) === raw) {
      return true;
    }
  }
  return false;
}

function normalizeAndValidateKeyMaterial(rawKey: string, label: string): Buffer {
  if (typeof rawKey !== 'string') {
    throw new SipKeyConfigurationError(`${label} must be a non-empty string.`);
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new SipKeyConfigurationError(`${label} is missing or empty.`);
  }

  for (const disallowed of getDisallowedSharedSecrets()) {
    if (trimmed === disallowed) {
      throw new SipKeyConfigurationError(
        `${label} must not reuse STAFF_SECRET, ADMIN_SECRET, PATIENT_JWT_SECRET, or PHI_MASTER_SECRET.`
      );
    }
  }

  if (hasLowEntropy(trimmed)) {
    throw new SipKeyConfigurationError(
      `${label} is weak or predictable. Provide a cryptographically random 256-bit key.`
    );
  }

  let keyBuffer: Buffer | null = null;

  // 64 hex chars -> exact 32-byte key
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, 'hex');
  } else if (/^[A-Za-z0-9+/_-]{43,44}={0,2}$/.test(trimmed)) {
    const normalizedB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalizedB64, 'base64');
    if (decoded.length === KEY_LENGTH) {
      keyBuffer = decoded;
    }
  }

  if (!keyBuffer) {
    if (trimmed.length < 32) {
      throw new SipKeyConfigurationError(
        `${label} must be a 64-char hex key, 32-byte base64 key, or at least 32 high-entropy characters.`
      );
    }
    keyBuffer = Buffer.from(
      crypto.hkdfSync(
        'sha256',
        Buffer.from(trimmed, 'utf8'),
        Buffer.from('enamelsoft-sip-key-v1', 'utf8'),
        Buffer.from(label, 'utf8'),
        KEY_LENGTH
      )
    );
  }

  if (keyBuffer.length !== KEY_LENGTH) {
    throw new SipKeyConfigurationError(`${label} did not resolve to ${KEY_LENGTH} bytes.`);
  }

  // Also ensure derived 32-byte key does not match SHA-256 of disallowed secrets
  for (const disallowed of getDisallowedSharedSecrets()) {
    const legacyPhiDerived = crypto.createHash('sha256').update(disallowed).digest();
    if (crypto.timingSafeEqual(keyBuffer, legacyPhiDerived)) {
      throw new SipKeyConfigurationError(
        `${label} collides with an existing application secret.`
      );
    }
  }

  return keyBuffer;
}

function validateKeyId(kid: string, label: string): string {
  const trimmed = kid.trim();
  if (!KEY_ID_REGEX.test(trimmed)) {
    throw new SipKeyConfigurationError(
      `${label} "${trimmed}" is invalid. Use 1-32 alphanumeric, '_' or '-' characters.`
    );
  }
  return trimmed;
}

function parsePreviousKeys(raw: string | undefined): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  if (!raw || !raw.trim()) {
    return result;
  }

  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SipKeyConfigurationError(
        'SIP_ENCRYPTION_PREVIOUS_KEYS JSON format is invalid.'
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SipKeyConfigurationError(
        'SIP_ENCRYPTION_PREVIOUS_KEYS JSON must be an object mapping keyId -> key.'
      );
    }
    for (const [kidRaw, keyVal] of Object.entries(parsed as Record<string, unknown>)) {
      const kid = validateKeyId(kidRaw, 'SIP_ENCRYPTION_PREVIOUS_KEYS key ID');
      if (typeof keyVal !== 'string') {
        throw new SipKeyConfigurationError(
          `SIP_ENCRYPTION_PREVIOUS_KEYS entry for key ID "${kid}" must be a string.`
        );
      }
      result.set(kid, normalizeAndValidateKeyMaterial(keyVal, `SIP_ENCRYPTION_PREVIOUS_KEYS[${kid}]`));
    }
    return result;
  }

  // Comma-separated format: k0:<key>,k1:<key>
  const entries = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const colonIdx = entry.indexOf(':');
    if (colonIdx <= 0 || colonIdx === entry.length - 1) {
      throw new SipKeyConfigurationError(
        'SIP_ENCRYPTION_PREVIOUS_KEYS must use "kid:key,kid2:key2" or JSON object format.'
      );
    }
    const kid = validateKeyId(entry.slice(0, colonIdx), 'SIP_ENCRYPTION_PREVIOUS_KEYS key ID');
    const keyVal = entry.slice(colonIdx + 1);
    result.set(kid, normalizeAndValidateKeyMaterial(keyVal, `SIP_ENCRYPTION_PREVIOUS_KEYS[${kid}]`));
  }
  return result;
}

function getOrCreateDevKeyMaterial(): { keyId: string; key: string } {
  if (isProductionEnv()) {
    throw new SipKeyConfigurationError(
      'Refusing to auto-generate SIP_ENCRYPTION_KEY in production.'
    );
  }

  try {
    if (fs.existsSync(DEV_KEY_FILE)) {
      const raw = fs.readFileSync(DEV_KEY_FILE, 'utf8');
      const parsed = JSON.parse(raw) as { keyId?: string; key?: string };
      if (parsed.key && typeof parsed.key === 'string') {
        return {
          keyId: parsed.keyId && KEY_ID_REGEX.test(parsed.keyId) ? parsed.keyId : 'dev-k1',
          key: parsed.key,
        };
      }
    }
  } catch {
    // Regenerate corrupt dev-only key file cleanly
  }

  const generated = {
    keyId: 'dev-k1',
    key: crypto.randomBytes(KEY_LENGTH).toString('hex'),
    createdAt: new Date().toISOString(),
  };

  const dir = path.dirname(DEV_KEY_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${DEV_KEY_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempPath, JSON.stringify(generated, null, 2), { mode: 0o600 });
  fs.renameSync(tempPath, DEV_KEY_FILE);

  return { keyId: generated.keyId, key: generated.key };
}

function buildKeyRing(): SipKeyRing {
  const prod = isProductionEnv();
  const envKey = process.env.SIP_ENCRYPTION_KEY;
  const envKeyId = process.env.SIP_ENCRYPTION_KEY_ID;
  const envPrev = process.env.SIP_ENCRYPTION_PREVIOUS_KEYS;

  const signature = JSON.stringify([
    process.env.NODE_ENV || '',
    envKey || '',
    envKeyId || '',
    envPrev || '',
  ]);

  if (cachedEntry && cachedEntry.signature === signature) {
    return cachedEntry.ring;
  }

  let activeKeyId: string;
  let activeKeyRaw: string;

  if (envKey !== undefined) {
    if (!envKey.trim()) {
      throw new SipKeyConfigurationError(
        'SIP_ENCRYPTION_KEY is set to an empty value. Failing closed.'
      );
    }
    activeKeyId = validateKeyId(envKeyId || 'k1', 'SIP_ENCRYPTION_KEY_ID');
    activeKeyRaw = envKey;
  } else if (prod) {
    throw new SipKeyConfigurationError(
      'SIP_ENCRYPTION_KEY is required in production. Set a dedicated 256-bit key separate from auth/PHI secrets.'
    );
  } else {
    const devKey = getOrCreateDevKeyMaterial();
    activeKeyId = validateKeyId(envKeyId || devKey.keyId, 'SIP_ENCRYPTION_KEY_ID');
    activeKeyRaw = devKey.key;
  }

  const keys = parsePreviousKeys(envPrev);
  const activeKeyBuf = normalizeAndValidateKeyMaterial(activeKeyRaw, 'SIP_ENCRYPTION_KEY');

  // If previous keys included the active key ID, ensure it does not conflict with active key material
  const existingSameKid = keys.get(activeKeyId);
  if (existingSameKid && !crypto.timingSafeEqual(existingSameKid, activeKeyBuf)) {
    throw new SipKeyConfigurationError(
      `SIP_ENCRYPTION_PREVIOUS_KEYS defines a different key for active key ID "${activeKeyId}".`
    );
  }

  keys.set(activeKeyId, activeKeyBuf);

  const ring: SipKeyRing = { activeKeyId, keys };
  cachedEntry = { signature, ring };
  return ring;
}

export class SipCryptoService {
  static readonly FORMAT_PREFIX = CIPHER_PREFIX;

  static resetKeyCacheForTesting(): void {
    cachedEntry = null;
  }

  static isEncrypted(value?: string | null): boolean {
    return typeof value === 'string' && value.startsWith(CIPHER_PREFIX);
  }

  static validateConfiguration(): SipKeyStatus {
    const ring = buildKeyRing();
    return {
      configured: true,
      activeKeyId: ring.activeKeyId,
      availableKeyIds: Array.from(ring.keys.keys()),
      previousKeyCount: Math.max(0, ring.keys.size - 1),
      environment: process.env.NODE_ENV || 'development',
    };
  }

  static getKeyStatus(): SipKeyStatus {
    try {
      return this.validateConfiguration();
    } catch (err: any) {
      return {
        configured: false,
        activeKeyId: null,
        availableKeyIds: [],
        previousKeyCount: 0,
        environment: process.env.NODE_ENV || 'development',
        error: err?.message || 'SIP key configuration invalid.',
      };
    }
  }

  static encryptSecret(plaintext: string): string {
    if (typeof plaintext !== 'string' || plaintext.length === 0) {
      throw new SipCryptoError('Cannot encrypt empty or non-string SIP secret.');
    }
    // Prevent accidental double encryption
    if (this.isEncrypted(plaintext)) {
      return plaintext;
    }

    const ring = buildKeyRing();
    const key = ring.keys.get(ring.activeKeyId);
    if (!key) {
      throw new SipKeyConfigurationError(`Active SIP encryption key "${ring.activeKeyId}" unavailable.`);
    }

    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    cipher.setAAD(Buffer.from(`${CIPHER_PREFIX}${ring.activeKeyId}`, 'utf8'));

    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return [
      'enc',
      'sip',
      'v1',
      ring.activeKeyId,
      iv.toString('base64url'),
      authTag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join(':');
  }

  static decryptSecret(ciphertext: string): string {
    if (!this.isEncrypted(ciphertext)) {
      throw new SipDecryptionError('SIP secret payload is not in expected encrypted format.');
    }

    const parts = ciphertext.split(':');
    // Format: enc:sip:v1:<kid>:<iv>:<tag>:<cipher> -> 7 segments
    if (parts.length !== 7 || parts[0] !== 'enc' || parts[1] !== 'sip' || parts[2] !== 'v1') {
      throw new SipDecryptionError('Malformed encrypted SIP secret envelope.');
    }

    const [, , , kid, ivB64, tagB64, dataB64] = parts;
    if (!KEY_ID_REGEX.test(kid)) {
      throw new SipDecryptionError('Invalid key identifier in encrypted SIP secret.');
    }

    const ring = buildKeyRing();
    const key = ring.keys.get(kid);
    if (!key) {
      throw new SipKeyConfigurationError(
        `No SIP encryption key configured for key ID "${kid}". Provide it in SIP_ENCRYPTION_PREVIOUS_KEYS to decrypt or rotate.`
      );
    }

    let iv: Buffer;
    let authTag: Buffer;
    let encryptedData: Buffer;
    try {
      iv = Buffer.from(ivB64, 'base64url');
      authTag = Buffer.from(tagB64, 'base64url');
      encryptedData = Buffer.from(dataB64, 'base64url');
    } catch {
      throw new SipDecryptionError('Failed to decode encrypted SIP secret components.');
    }

    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH || encryptedData.length === 0) {
      throw new SipDecryptionError('Invalid cryptographic component length in SIP secret.');
    }

    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
      decipher.setAAD(Buffer.from(`${CIPHER_PREFIX}${kid}`, 'utf8'));
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      throw new SipDecryptionError('SIP secret decryption failed: authentication tag mismatch or wrong key.');
    }
  }

  static extractKeyId(ciphertext?: string | null): string | null {
    if (!this.isEncrypted(ciphertext)) return null;
    const parts = ciphertext!.split(':');
    return parts.length === 7 ? parts[3] : null;
  }

  static rotateCiphertext(ciphertext: string): { ciphertext: string; rotated: boolean } {
    const ring = buildKeyRing();
    if (!this.isEncrypted(ciphertext)) {
      return { ciphertext: this.encryptSecret(ciphertext), rotated: true };
    }
    const currentKid = this.extractKeyId(ciphertext);
    if (currentKid === ring.activeKeyId) {
      // Verify it still decrypts cleanly with active key
      this.decryptSecret(ciphertext);
      return { ciphertext, rotated: false };
    }
    const plaintext = this.decryptSecret(ciphertext);
    return { ciphertext: this.encryptSecret(plaintext), rotated: true };
  }

  static isMaskedValue(value?: string | null): boolean {
    if (typeof value !== 'string') return false;
    return value.includes('•') || value.includes('***');
  }

  static maskPassword(): string {
    return '••••••••••••';
  }

  static maskUsername(username?: string | null): string | undefined {
    if (!username) return undefined;
    const trimmed = username.trim();
    if (!trimmed) return undefined;
    if (trimmed.length <= 4) return '••••';
    return `${trimmed.slice(0, 2)}${'•'.repeat(Math.min(6, trimmed.length - 4))}${trimmed.slice(-2)}`;
  }

  static maskPstn(pstn?: string | null): string | undefined {
    if (!pstn) return undefined;
    const trimmed = pstn.trim();
    if (!trimmed) return undefined;
    if (trimmed.length <= 4) return '••••';
    return `${'•'.repeat(Math.max(4, trimmed.length - 4))}${trimmed.slice(-4)}`;
  }

  static maskIp(ip?: string | null): string | undefined {
    if (!ip) return undefined;
    const trimmed = ip.trim();
    if (!trimmed) return undefined;
    const dotParts = trimmed.split('.');
    if (dotParts.length === 4) {
      return `•••.•••.•••.${dotParts[3]}`;
    }
    return `••••${trimmed.slice(-4)}`;
  }
}
