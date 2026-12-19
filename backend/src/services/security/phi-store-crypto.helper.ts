import fs from 'node:fs';
import { PhiCryptoService } from './phi-crypto.service.js';

export interface PhiStorePathConfig<T> {
  storeName: string;
  getScope: (record: T, fallbackKey?: string) => string;
  paths: readonly string[];
}

function getAtSegments(
  target: unknown,
  segments: string[],
  idx: number,
  currentPath: string,
  visitor: (parent: Record<string, any> | any[], key: string | number, val: unknown, concretePath: string) => void
): void {
  if (target === null || target === undefined || typeof target !== 'object') {
    return;
  }

  const seg = segments[idx];
  const isArrayWildcard = seg.endsWith('[]');
  const propName = isArrayWildcard ? seg.slice(0, -2) : seg;
  const isLast = idx === segments.length - 1;

  if (isArrayWildcard) {
    const arr = propName ? (target as Record<string, any>)[propName] : target;
    if (!Array.isArray(arr)) return;
    const base = propName ? (currentPath ? `${currentPath}.${propName}` : propName) : currentPath;
    for (let i = 0; i < arr.length; i++) {
      const elemPath = `${base}[${i}]`;
      if (isLast) {
        visitor(arr, i, arr[i], elemPath);
      } else {
        getAtSegments(arr[i], segments, idx + 1, elemPath, visitor);
      }
    }
    return;
  }

  if (Array.isArray(target)) return;
  const obj = target as Record<string, any>;
  if (!(propName in obj)) return;
  const nextPath = currentPath ? `${currentPath}.${propName}` : propName;
  if (isLast) {
    visitor(obj, propName, obj[propName], nextPath);
  } else {
    getAtSegments(obj[propName], segments, idx + 1, nextPath, visitor);
  }
}

export function buildStoreFieldAad(storeName: string, scope: string, fieldPath: string): string {
  const cleanScope = (scope || 'default').trim() || 'default';
  return `store:${storeName}:${cleanScope}:${fieldPath}`;
}

export function encryptStringValue(value: string | undefined, context: string): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return value;
  if (PhiCryptoService.isEncrypted(value)) return value;
  return PhiCryptoService.encryptField(value, context);
}

export function decryptStringValue(value: string | undefined, context: string): {
  value: string | undefined;
  wasPlaintext: boolean;
} {
  if (typeof value !== 'string' || value.length === 0) {
    return { value, wasPlaintext: false };
  }
  if (!PhiCryptoService.isEncrypted(value)) {
    return { value, wasPlaintext: true };
  }
  return {
    value: PhiCryptoService.decryptField(value, context),
    wasPlaintext: false,
  };
}

function safeDeepClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

/**
 * Returns a deep-cloned copy of `record` with all configured PHI string paths
 * encrypted via PhiCryptoService (AES-256-GCM). Does not mutate `record` in place.
 */
export function encryptRecordPaths<T>(
  record: T,
  config: PhiStorePathConfig<T>,
  fallbackKey?: string
): T {
  if (record === null || record === undefined || typeof record !== 'object') {
    return record;
  }
  const cloned = safeDeepClone(record);
  const scope = config.getScope(record, fallbackKey);

  for (const pathExpr of config.paths) {
    const segments = pathExpr.split('.');
    getAtSegments(cloned, segments, 0, '', (parent, key, val, concretePath) => {
      if (typeof val === 'string' && val.length > 0 && !PhiCryptoService.isEncrypted(val)) {
        const aad = buildStoreFieldAad(config.storeName, scope, concretePath);
        (parent as any)[key] = PhiCryptoService.encryptField(val, aad);
      }
    });
  }

  return cloned;
}

/**
 * Returns a deep-cloned copy of `record` with all encrypted configured PHI paths
 * decrypted via PhiCryptoService. Also flags whether any non-empty configured
 * path held legacy unencrypted plaintext on disk (`hadPlaintext`).
 */
export function decryptRecordPaths<T>(
  record: T,
  config: PhiStorePathConfig<T>,
  fallbackKey?: string
): { value: T; hadPlaintext: boolean } {
  if (record === null || record === undefined || typeof record !== 'object') {
    return { value: record, hadPlaintext: false };
  }
  const cloned = safeDeepClone(record);
  const scope = config.getScope(record, fallbackKey);
  let hadPlaintext = false;

  for (const pathExpr of config.paths) {
    const segments = pathExpr.split('.');
    getAtSegments(cloned, segments, 0, '', (parent, key, val, concretePath) => {
      if (typeof val !== 'string' || val.length === 0) return;
      if (!PhiCryptoService.isEncrypted(val)) {
        hadPlaintext = true;
        return;
      }
      const aad = buildStoreFieldAad(config.storeName, scope, concretePath);
      (parent as any)[key] = PhiCryptoService.decryptField(val, aad);
    });
  }

  return { value: cloned, hadPlaintext };
}

/**
 * Encrypts an arbitrary JSON-serializable blob (e.g. workflow step inputs/outputs/metadata)
 * into an authenticated ciphertext string using PhiCryptoService.
 */
export function encryptJsonPayload(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) return value as undefined;
  if (typeof value === 'string') {
    if (value.length === 0 || PhiCryptoService.isEncrypted(value)) return value;
  }
  return PhiCryptoService.encryptField(JSON.stringify(value), context);
}

/**
 * Decrypts a JSON payload previously sealed with encryptJsonPayload.
 * Transparently passes through legacy unencrypted values with `hadPlaintext: true`
 * so stores can upgrade legacy records in place on load.
 */
export function decryptJsonPayload<T = unknown>(
  stored: unknown,
  context: string
): { value: T | undefined; hadPlaintext: boolean } {
  if (stored === undefined || stored === null) {
    return { value: stored as undefined, hadPlaintext: false };
  }
  if (typeof stored === 'string') {
    if (stored.length === 0) return { value: stored as T, hadPlaintext: false };
    if (!PhiCryptoService.isEncrypted(stored)) {
      return { value: stored as T, hadPlaintext: true };
    }
    const rawJson = PhiCryptoService.decryptField(stored, context);
    if (rawJson === undefined) return { value: undefined, hadPlaintext: false };
    return { value: JSON.parse(rawJson) as T, hadPlaintext: false };
  }
  return { value: stored as T, hadPlaintext: true };
}

/**
 * Checks whether a JSON file using JsonCollection contains unencrypted records
 * at any configured PHI path so startup migration can immediately flush ciphertext.
 */
export function jsonFileNeedsPhiMigration<T>(
  filePath: string,
  config: PhiStorePathConfig<T>
): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return false;
    for (const item of parsed) {
      let hasPlain = false;
      for (const pathExpr of config.paths) {
        getAtSegments(item, pathExpr.split('.'), 0, '', (_parent, _key, val) => {
          if (typeof val === 'string' && val.length > 0 && !PhiCryptoService.isEncrypted(val)) {
            hasPlain = true;
          }
        });
        if (hasPlain) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function encryptBinaryAtRest(buffer: Buffer, context: string): string {
  const encrypted = PhiCryptoService.encryptField(buffer.toString('base64'), context);
  if (!encrypted) {
    throw new Error('Failed to encrypt binary audio buffer at rest.');
  }
  return encrypted;
}

export function decryptBinaryAtRest(encryptedPayload: string, context: string): Buffer {
  const b64 = PhiCryptoService.decryptField(encryptedPayload, context) || '';
  return Buffer.from(b64, 'base64');
}
