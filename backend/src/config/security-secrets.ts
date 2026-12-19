import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const isProduction = process.env.NODE_ENV === 'production';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const SECRETS_FILE = path.join(DATA_DIR, '.secrets.json');

function getPersistedSecret(keyName: string): string | null {
  try {
    if (fs.existsSync(SECRETS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
      if (data && typeof data[keyName] === 'string' && data[keyName].length > 0) {
        return data[keyName];
      }
    }
  } catch {}
  return null;
}

function savePersistedSecret(keyName: string, value: string): void {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    let data: Record<string, string> = {};
    if (fs.existsSync(SECRETS_FILE)) {
      try {
        data = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
      } catch {}
    }
    data[keyName] = value;
    fs.writeFileSync(SECRETS_FILE, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function getOrGenerateSecret(envVarName: string, description: string): string {
  const envVal = process.env[envVarName]?.trim();
  if (envVal && envVal.length > 0) {
    return envVal;
  }

  // Check persisted secret on disk so server restarts don't logout clinic staff
  const existing = getPersistedSecret(envVarName);
  if (existing) {
    return existing;
  }

  if (isProduction) {
    // Generate and persist persistent secret
    const key = crypto.randomBytes(32).toString('hex');
    savePersistedSecret(envVarName, key);
    return key;
  }

  // Persistent key in dev/staging so staff tokens remain valid
  const generated = crypto.randomBytes(32).toString('hex');
  savePersistedSecret(envVarName, generated);
  return generated;
}

export const ADMIN_SECRET = getOrGenerateSecret(
  'ADMIN_API_KEY',
  'Clinic Super-Admin master authentication key'
);

export const STAFF_SECRET = getOrGenerateSecret(
  'STAFF_API_KEY',
  'Doctor and clinical staff operational bearer key'
);

export const PATIENT_JWT_SECRET = getOrGenerateSecret(
  'PATIENT_JWT_SECRET',
  'Patient session JWT signature secret'
);

export const PHI_MASTER_SECRET = getOrGenerateSecret(
  'PHI_MASTER_KEY',
  'HIPAA AES-256-GCM field-level PHI encryption key'
);
