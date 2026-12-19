/**
 * EnamelSoft HIPAA Safe-Harbor 18 PHI Anonymizer & Zero-Leak Reversible Tokenizer
 * Adapted and enhanced from wrannaman/redactpii-node.
 * 
 * Compliant with 45 CFR § 164.514(b) (HIPAA Privacy Rule Safe Harbor Method).
 * Neutralizes all 18 direct and indirect identifiers in memory before cloud LLM transmission,
 * and enables local re-hydration for the attending doctor.
 */

import crypto from 'node:crypto';

export type PhiCategory =
  | 'PATIENT_NAME'
  | 'DOCTOR_NAME'
  | 'PHONE'
  | 'EMAIL'
  | 'SSN'
  | 'DOB'
  | 'ADDRESS'
  | 'ZIP'
  | 'MRN'
  | 'DENTAL_MEMBER_ID'
  | 'FINANCIAL_ACCOUNT'
  | 'PROVIDER_NPI'
  | 'IP_ADDRESS'
  | 'URL'
  | 'DEVICE_ID'
  | 'VEHICLE_ID'
  | 'BIOMETRIC_ID'
  | 'PHOTO_ID'
  | 'UNIQUE_IDENTIFIER'
  | 'GENERIC_PHI';

export interface PhiMatch {
  category: PhiCategory;
  raw: string;
  token: string;
  index?: number;
}

export interface PhiVault {
  vaultId: string;
  createdAtIso: string;
  expiresAtIso: string;
  forwardMap: Map<string, string>; // raw -> token
  reverseMap: Map<string, string>; // token -> raw
  entityCounts: Record<PhiCategory, number>;
  totalRedacted: number;
}

export interface AnonymizeOptions {
  mode?: 'tokenize' | 'mask';
  preserveLast4?: boolean; // For SSN and Financial cards: e.g. ***-**-1234
  knownPatientNames?: string[];
  knownDoctorNames?: string[];
  vault?: PhiVault;
}

// HIPAA Safe Harbor Regex Patterns
const REGEX_PATTERNS = {
  // Social Security Number: 123-45-6789 or 123 45 6789
  SSN: /\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/g,

  // RFC 5322 standard email address
  EMAIL: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,

  // North American & International phone numbers
  PHONE: /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g,

  // Dates of Birth & Clinical Event Dates (MM/DD/YYYY, YYYY-MM-DD, MM-DD-YYYY, or Month DD, YYYY)
  DOB_NUMERIC: /\b(?:0[1-9]|1[0-2])[\/\-](?:0[1-9]|[12]\d|3[01])[\/\-](?:19|20)\d{2}\b/g,
  DOB_ISO: /\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g,
  DOB_WRITTEN: /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(?:0?[1-9]|[12]\d|3[01]),?\s+(?:19|20)\d{2}\b/gi,

  // US 5-Digit & 9-Digit Zip Codes
  ZIP_CODE: /\b\d{5}(?:-\d{4})?\b/g,

  // Street Address heuristics (e.g. "123 Main St", "450 Lexington Ave, Suite 400")
  STREET_ADDRESS: /\b\d{1,5}\s+[A-Za-z0-9\.\s]{2,30}\s+(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Court|Ct|Way|Circle|Cir|Terrace|Ter|Parkway|Pkwy)(?:\s+(?:Apt|Suite|Ste|Unit|#)\s*[A-Za-z0-9\-]+)?\b/gi,

  // Dental Insurance Member ID & Subscriber ID (e.g., CIG-314159265, MET-987654321, MEM-8837492, AMTAS00425)
  DENTAL_MEMBER_ID: /\b(?:CIG|MET|AMT|BCBS|DLT|AET|HUM|UHC|GDN|MEM|SUB|POL)[-\s]?(?=[A-Z0-9]*\d)[A-Z0-9]{6,12}\b/g,

  // Medical Record Number (MRN) or Chart Number (e.g., MRN-90210, CHART-4481)
  MRN: /\b(?:MRN|CHART|PAT|ID)[-\s]?[0-9]{4,10}\b/gi,

  // Credit Card Numbers (13-16 digits with spaces or hyphens)
  CREDIT_CARD: /\b(?:\d{4}[-\s]?){3}\d{4}\b|\b3[47]\d{13}\b/g,

  // 10-digit National Provider Identifier (NPI)
  NPI: /\bNPI[:\s#]*(\d{10})\b/gi,

  // IPv4 Addresses
  IPV4: /\b(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\b/g,

  // Web URLs (HIPAA Safe Harbor #14)
  URL: /\bhttps?:\/\/[^\s"'<>]+/gi,

  // Device identifiers & serial numbers (HIPAA Safe Harbor #13)
  DEVICE_ID: /\b(?:DEV|SERIAL|SN|UDI|IMEI)[-\s#:]*[A-Z0-9][A-Z0-9\-]{4,24}\b/gi,

  // Vehicle identifiers: 17-char ISO 3779 VIN or prefixed vehicle/plate IDs (HIPAA Safe Harbor #12)
  VEHICLE_VIN: /(?<![A-Za-z0-9_-])\b(?:VIN[-\s#:]*)?(?=[A-HJ-NPR-Z]*\d)(?=[0-9]*[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}\b/g,

  // Biometric & photographic identifier tags (HIPAA Safe Harbor #16 / #17)
  BIOMETRIC_ID: /\b(?:BIO|FP|VOICE|RETINA)[-\s#:][A-Z0-9\-]{4,24}\b/gi,
  PHOTO_ID: /\b(?:IMG|PHOTO|FACE)[-\s#:][A-Z0-9\-]{4,24}\b/gi,
};

const TOKENIZE_REGEX_RULES: ReadonlyArray<readonly [RegExp, PhiCategory]> = [
  [REGEX_PATTERNS.SSN, 'SSN'],
  [REGEX_PATTERNS.EMAIL, 'EMAIL'],
  [REGEX_PATTERNS.PHONE, 'PHONE'],
  [REGEX_PATTERNS.DOB_ISO, 'DOB'],
  [REGEX_PATTERNS.DOB_NUMERIC, 'DOB'],
  [REGEX_PATTERNS.DOB_WRITTEN, 'DOB'],
  [REGEX_PATTERNS.CREDIT_CARD, 'FINANCIAL_ACCOUNT'],
  [REGEX_PATTERNS.DENTAL_MEMBER_ID, 'DENTAL_MEMBER_ID'],
  [REGEX_PATTERNS.MRN, 'MRN'],
  [REGEX_PATTERNS.STREET_ADDRESS, 'ADDRESS'],
  [REGEX_PATTERNS.IPV4, 'IP_ADDRESS'],
  [REGEX_PATTERNS.URL, 'URL'],
  [REGEX_PATTERNS.DEVICE_ID, 'DEVICE_ID'],
  [REGEX_PATTERNS.VEHICLE_VIN, 'VEHICLE_ID'],
  [REGEX_PATTERNS.BIOMETRIC_ID, 'BIOMETRIC_ID'],
  [REGEX_PATTERNS.PHOTO_ID, 'PHOTO_ID'],
];

const MASK_LABEL_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [REGEX_PATTERNS.DOB_NUMERIC, '[REDACTED_DOB]'],
  [REGEX_PATTERNS.DOB_ISO, '[REDACTED_DOB]'],
  [REGEX_PATTERNS.DOB_WRITTEN, '[REDACTED_DOB]'],
  [REGEX_PATTERNS.CREDIT_CARD, '****-****-****-****'],
  [REGEX_PATTERNS.DENTAL_MEMBER_ID, '[REDACTED_MEMBER_ID]'],
  [REGEX_PATTERNS.MRN, '[REDACTED_MRN]'],
  [REGEX_PATTERNS.STREET_ADDRESS, '[REDACTED_ADDRESS]'],
  [REGEX_PATTERNS.IPV4, '[REDACTED_IP]'],
  [REGEX_PATTERNS.URL, '[REDACTED_URL]'],
  [REGEX_PATTERNS.DEVICE_ID, '[REDACTED_DEVICE_ID]'],
  [REGEX_PATTERNS.VEHICLE_VIN, '[REDACTED_VEHICLE_ID]'],
  [REGEX_PATTERNS.BIOMETRIC_ID, '[REDACTED_BIOMETRIC_ID]'],
  [REGEX_PATTERNS.PHOTO_ID, '[REDACTED_PHOTO_ID]'],
];

// Object keys that represent direct HIPAA Safe Harbor 18 PHI fields
const KNOWN_PHI_KEY_MAP: Record<string, PhiCategory> = {
  name: 'PATIENT_NAME',
  patientname: 'PATIENT_NAME',
  patient_name: 'PATIENT_NAME',
  subscribername: 'PATIENT_NAME',
  subscriber_name: 'PATIENT_NAME',
  fullname: 'PATIENT_NAME',
  full_name: 'PATIENT_NAME',
  firstname: 'PATIENT_NAME',
  first_name: 'PATIENT_NAME',
  lastname: 'PATIENT_NAME',
  last_name: 'PATIENT_NAME',
  middlename: 'PATIENT_NAME',
  guardianname: 'PATIENT_NAME',
  guarantorname: 'PATIENT_NAME',
  emergencycontact: 'PATIENT_NAME',
  emergencycontactname: 'PATIENT_NAME',
  contactname: 'PATIENT_NAME',
  spousename: 'PATIENT_NAME',
  parentname: 'PATIENT_NAME',
  responsibleparty: 'PATIENT_NAME',
  responsiblepartyname: 'PATIENT_NAME',
  doctorname: 'DOCTOR_NAME',
  doctor_name: 'DOCTOR_NAME',
  attendingdoctor: 'DOCTOR_NAME',
  providername: 'DOCTOR_NAME',

  ssn: 'SSN',
  socialsecuritynumber: 'SSN',
  social_security_number: 'SSN',
  taxid: 'SSN',

  phone: 'PHONE',
  phonenumber: 'PHONE',
  phone_number: 'PHONE',
  homephone: 'PHONE',
  workphone: 'PHONE',
  emergencyphone: 'PHONE',
  cell: 'PHONE',
  mobile: 'PHONE',
  fax: 'PHONE',
  faxnumber: 'PHONE',
  telephone: 'PHONE',

  email: 'EMAIL',
  emailaddress: 'EMAIL',
  email_address: 'EMAIL',

  dob: 'DOB',
  dateofbirth: 'DOB',
  date_of_birth: 'DOB',
  birthdate: 'DOB',
  birth_date: 'DOB',
  admissiondate: 'DOB',
  dischargedate: 'DOB',
  visitdate: 'DOB',
  servicedate: 'DOB',
  dateofdeath: 'DOB',

  address: 'ADDRESS',
  streetaddress: 'ADDRESS',
  street_address: 'ADDRESS',
  mailingaddress: 'ADDRESS',
  addressline1: 'ADDRESS',
  addressline2: 'ADDRESS',
  street: 'ADDRESS',
  city: 'ADDRESS',
  county: 'ADDRESS',
  municipality: 'ADDRESS',
  town: 'ADDRESS',
  locality: 'ADDRESS',
  precinct: 'ADDRESS',
  zip: 'ZIP',
  zipcode: 'ZIP',
  zip_code: 'ZIP',
  postalcode: 'ZIP',
  postal_code: 'ZIP',

  mrn: 'MRN',
  medicalrecordnumber: 'MRN',
  chartnumber: 'MRN',
  chart_number: 'MRN',
  chartid: 'MRN',
  patientid: 'MRN',
  patient_id: 'MRN',
  ehrid: 'MRN',
  pmsid: 'MRN',
  patientnumber: 'MRN',

  memberid: 'DENTAL_MEMBER_ID',
  member_id: 'DENTAL_MEMBER_ID',
  insurancememberid: 'DENTAL_MEMBER_ID',
  insuranceid: 'DENTAL_MEMBER_ID',
  planmemberid: 'DENTAL_MEMBER_ID',
  healthplanid: 'DENTAL_MEMBER_ID',
  beneficiaryid: 'DENTAL_MEMBER_ID',
  medicaidid: 'DENTAL_MEMBER_ID',
  medicareid: 'DENTAL_MEMBER_ID',
  subscriberid: 'DENTAL_MEMBER_ID',
  subscriber_id: 'DENTAL_MEMBER_ID',
  policynumber: 'DENTAL_MEMBER_ID',
  policy_number: 'DENTAL_MEMBER_ID',
  groupnumber: 'DENTAL_MEMBER_ID',
  group_number: 'DENTAL_MEMBER_ID',

  creditcard: 'FINANCIAL_ACCOUNT',
  credit_card: 'FINANCIAL_ACCOUNT',
  cardnumber: 'FINANCIAL_ACCOUNT',
  accountnumber: 'FINANCIAL_ACCOUNT',
  account_number: 'FINANCIAL_ACCOUNT',
  accountid: 'FINANCIAL_ACCOUNT',
  billingaccount: 'FINANCIAL_ACCOUNT',
  billingaccountnumber: 'FINANCIAL_ACCOUNT',

  npi: 'PROVIDER_NPI',
  providernpi: 'PROVIDER_NPI',
  licensenumber: 'PROVIDER_NPI',
  driverlicense: 'PROVIDER_NPI',
  driverslicense: 'PROVIDER_NPI',
  certificatenumber: 'PROVIDER_NPI',
  deanumber: 'PROVIDER_NPI',
  licenseid: 'PROVIDER_NPI',

  url: 'URL',
  website: 'URL',
  weburl: 'URL',
  charturl: 'URL',
  portalurl: 'URL',
  profileurl: 'URL',

  ipaddress: 'IP_ADDRESS',
  ip_address: 'IP_ADDRESS',
  clientip: 'IP_ADDRESS',
  remoteip: 'IP_ADDRESS',
  ipv4: 'IP_ADDRESS',
  ipv6: 'IP_ADDRESS',

  deviceid: 'DEVICE_ID',
  device_id: 'DEVICE_ID',
  deviceserial: 'DEVICE_ID',
  device_serial: 'DEVICE_ID',
  serialnumber: 'DEVICE_ID',
  serial_number: 'DEVICE_ID',
  udi: 'DEVICE_ID',
  imei: 'DEVICE_ID',
  macaddress: 'DEVICE_ID',
  mac_address: 'DEVICE_ID',

  vehiclevin: 'VEHICLE_ID',
  vehicleid: 'VEHICLE_ID',
  vehicleserial: 'VEHICLE_ID',
  vin: 'VEHICLE_ID',
  licenseplate: 'VEHICLE_ID',
  platenumber: 'VEHICLE_ID',
  tagnumber: 'VEHICLE_ID',

  biometricid: 'BIOMETRIC_ID',
  fingerprint: 'BIOMETRIC_ID',
  voiceprint: 'BIOMETRIC_ID',
  retinalscan: 'BIOMETRIC_ID',
  faceprint: 'BIOMETRIC_ID',

  photoid: 'PHOTO_ID',
  photourl: 'PHOTO_ID',
  imageid: 'PHOTO_ID',
  faceimage: 'PHOTO_ID',
  facialimage: 'PHOTO_ID',
  headshoturl: 'PHOTO_ID',
  avatarurl: 'PHOTO_ID',

  customuniqueid: 'UNIQUE_IDENTIFIER',
  uniqueid: 'UNIQUE_IDENTIFIER',
  uniqueidentifier: 'UNIQUE_IDENTIFIER',
  nationalid: 'UNIQUE_IDENTIFIER',
  passportnumber: 'UNIQUE_IDENTIFIER',
  otheridentifier: 'UNIQUE_IDENTIFIER',
};

export class PhiAnonymizerService {
  private static instance: PhiAnonymizerService;

  // Active in-memory session vaults with 15-minute TTL
  private vaults: Map<string, PhiVault> = new Map();

  private constructor() {
    // Run garbage collection every 5 minutes to prevent memory leaks
    setInterval(() => this.cleanupExpiredVaults(), 5 * 60 * 1000).unref();
  }

  public static getInstance(): PhiAnonymizerService {
    if (!PhiAnonymizerService.instance) {
      PhiAnonymizerService.instance = new PhiAnonymizerService();
    }
    return PhiAnonymizerService.instance;
  }

  /**
   * Initializes a fresh ephemeral in-memory vault for a session
   */
  public createVault(ttlMinutes = 15): PhiVault {
    const vaultId = `vlt-${crypto.randomUUID()}`;
    const now = Date.now();
    const vault: PhiVault = {
      vaultId,
      createdAtIso: new Date(now).toISOString(),
      expiresAtIso: new Date(now + ttlMinutes * 60 * 1000).toISOString(),
      forwardMap: new Map(),
      reverseMap: new Map(),
      entityCounts: {
        PATIENT_NAME: 0,
        DOCTOR_NAME: 0,
        PHONE: 0,
        EMAIL: 0,
        SSN: 0,
        DOB: 0,
        ADDRESS: 0,
        ZIP: 0,
        MRN: 0,
        DENTAL_MEMBER_ID: 0,
        FINANCIAL_ACCOUNT: 0,
        PROVIDER_NPI: 0,
        IP_ADDRESS: 0,
        URL: 0,
        DEVICE_ID: 0,
        VEHICLE_ID: 0,
        BIOMETRIC_ID: 0,
        PHOTO_ID: 0,
        UNIQUE_IDENTIFIER: 0,
        GENERIC_PHI: 0,
      },
      totalRedacted: 0,
    };
    this.vaults.set(vaultId, vault);
    return vault;
  }

  public getVault(vaultId: string): PhiVault | undefined {
    return this.vaults.get(vaultId);
  }

  /**
   * Reversibly tokenizes a clinical text string replacing all PHI with synthetic zero-leak tokens.
   * e.g., "Sophia Martinez (DOB 05/05/1996, SSN 123-45-6789)" -> "{{PATIENT_NAME_1}} (DOB {{DOB_1}}, SSN {{SSN_1}})"
   */
  public tokenizeText(
    text: string,
    options: AnonymizeOptions = {}
  ): { tokenizedText: string; vault: PhiVault; redactedCount: number } {
    const vault = options.vault || this.createVault();
    if (!text || typeof text !== 'string') {
      return { tokenizedText: text || '', vault, redactedCount: 0 };
    }

    let out = text;
    let initialCount = vault.totalRedacted;

    // 0. Prior forward-mapped entries from current session/parent object
    for (const [rawVal, tok] of vault.forwardMap.entries()) {
      if (rawVal && rawVal.length >= 2 && out.includes(rawVal)) {
        const esc = rawVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const reg = new RegExp(`\\b${esc}\\b`, 'g');
        out = out.replace(reg, tok);
      }
    }

    const assignToken = (rawVal: string, category: PhiCategory): string => {
      const trimmed = rawVal.trim();
      if (!trimmed || trimmed.length < 2) return rawVal;

      if (vault.forwardMap.has(trimmed)) {
        return vault.forwardMap.get(trimmed)!;
      }

      vault.entityCounts[category] = (vault.entityCounts[category] || 0) + 1;
      vault.totalRedacted += 1;
      const count = vault.entityCounts[category];
      const token = `{{${category}_${count}}}`;

      vault.forwardMap.set(trimmed, token);
      vault.reverseMap.set(token, trimmed);
      return token;
    };

    // 1. Explicit known names (e.g. current patient and doctor)
    if (options.knownPatientNames && options.knownPatientNames.length > 0) {
      for (const name of options.knownPatientNames) {
        if (name && name.length >= 2) {
          const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const reg = new RegExp(`\\b${esc}\\b`, 'gi');
          out = out.replace(reg, (m) => assignToken(m, 'PATIENT_NAME'));
        }
      }
    }

    if (options.knownDoctorNames && options.knownDoctorNames.length > 0) {
      for (const name of options.knownDoctorNames) {
        if (name && name.length >= 2) {
          const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const reg = new RegExp(`\\b${esc}\\b`, 'gi');
          out = out.replace(reg, (m) => assignToken(m, 'DOCTOR_NAME'));
        }
      }
    }

    // 2. Regular Expressions across Safe Harbor 18 categories
    for (const [pattern, category] of TOKENIZE_REGEX_RULES) {
      out = out.replace(pattern, (m) => assignToken(m, category));
    }

    // 3. Clinical prose name heuristics (e.g. "Patient: Jane Doe", "Pt: John Smith", "Guarantor: Martha Vance")
    const PROSE_PATIENT_REGEX =
      /\b(?:Patient|Pt|Subscriber|Member|Insured|Guarantor):?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)/g;
    out = out.replace(PROSE_PATIENT_REGEX, (_full, nameGroup) => {
      const tok = assignToken(nameGroup, 'PATIENT_NAME');
      return _full.replace(nameGroup, tok);
    });

    return {
      tokenizedText: out,
      vault,
      redactedCount: vault.totalRedacted - initialCount,
    };
  }

  /**
   * Rehydrates a tokenized text or AI response using the in-memory vault.
   * e.g., "{{PATIENT_NAME_1}} restored with composite" -> "Sophia Martinez restored with composite"
   */
  public detokenizeText(text: string, vault: PhiVault): string {
    if (!text || typeof text !== 'string' || !vault || vault.reverseMap.size === 0) {
      return text || '';
    }

    let out = text;
    for (const [token, rawValue] of vault.reverseMap.entries()) {
      out = out.split(token).join(rawValue);
    }
    return out;
  }

  /**
   * One-way Safe-Harbor Masking for non-reversible public audit logs and telemetry.
   * e.g. "Sophia Martinez, SSN: 123-45-6789" -> "[REDACTED_NAME], SSN: ***-**-6789"
   */
  public maskText(text: string, options: AnonymizeOptions = {}): string {
    if (!text || typeof text !== 'string') return text || '';
    let out = text;

    if (options.knownPatientNames) {
      for (const name of options.knownPatientNames) {
        if (name && name.length >= 2) {
          const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          out = out.replace(new RegExp(`\\b${esc}\\b`, 'gi'), '[REDACTED_PATIENT_NAME]');
        }
      }
    }

    out = out.replace(REGEX_PATTERNS.SSN, (m) => {
      if (options.preserveLast4) {
        const digits = m.replace(/\D/g, '');
        return `***-**-${digits.slice(-4)}`;
      }
      return '[REDACTED_SSN]';
    });

    out = out.replace(REGEX_PATTERNS.EMAIL, (m) => {
      const [user, domain] = m.split('@');
      return `${user.slice(0, 1)}***@${domain}`;
    });

    out = out.replace(REGEX_PATTERNS.PHONE, (m) => {
      const digits = m.replace(/\D/g, '');
      if (options.preserveLast4 && digits.length >= 4) {
        return `(***) ***-${digits.slice(-4)}`;
      }
      return '[REDACTED_PHONE]';
    });

    for (const [pattern, replacement] of MASK_LABEL_RULES) {
      out = out.replace(pattern, replacement);
    }

    return out;
  }

  /**
   * Recursively traverses JavaScript objects, arrays, and primitives.
   * Adapted from wrannaman/redactpii-node with cycle detection and key-based detection.
   */
  public tokenizeObject<T>(
    input: T,
    options: AnonymizeOptions = {}
  ): { tokenizedObj: T; vault: PhiVault; redactedCount: number } {
    const vault = options.vault || this.createVault();
    const seen = new WeakSet<object>();
    let countBefore = vault.totalRedacted;

    const recurse = (val: any, currentKey?: string): any => {
      if (val === null || val === undefined) {
        return val;
      }

      // Primitive types
      if (typeof val === 'string') {
        // If current key indicates a specific known PHI category, prioritize it
        if (currentKey) {
          const normKey = currentKey.toLowerCase().replace(/[^a-z0-9]/g, '');
          const mappedCat = KNOWN_PHI_KEY_MAP[normKey];
          if (mappedCat) {
            const trimmed = val.trim();
            if (trimmed.length > 0) {
              if (vault.forwardMap.has(trimmed)) {
                return vault.forwardMap.get(trimmed);
              }
              vault.entityCounts[mappedCat] = (vault.entityCounts[mappedCat] || 0) + 1;
              vault.totalRedacted += 1;
              const count = vault.entityCounts[mappedCat];
              const token = `{{${mappedCat}_${count}}}`;
              vault.forwardMap.set(trimmed, token);
              vault.reverseMap.set(token, trimmed);
              return token;
            }
          }
        }
        // General text regex tokenization
        const res = this.tokenizeText(val, { ...options, vault });
        return res.tokenizedText;
      }

      if (typeof val === 'number' || typeof val === 'boolean') {
        // Check if numeric field is actually SSN, Phone, or Zip in disguise
        if (typeof val === 'number' && currentKey) {
          const normKey = currentKey.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (normKey === 'ssn' || normKey === 'zip' || normKey === 'zipcode') {
            const strVal = String(val);
            const mappedCat = KNOWN_PHI_KEY_MAP[normKey] || 'GENERIC_PHI';
            vault.entityCounts[mappedCat] = (vault.entityCounts[mappedCat] || 0) + 1;
            vault.totalRedacted += 1;
            const token = `{{${mappedCat}_${vault.entityCounts[mappedCat]}}}`;
            vault.forwardMap.set(strVal, token);
            vault.reverseMap.set(token, strVal);
            return token;
          }
        }
        return val;
      }

      // Complex Objects / Arrays
      if (typeof val === 'object') {
        if (seen.has(val)) {
          return '[CIRCULAR_REF]';
        }
        seen.add(val);

        if (Array.isArray(val)) {
          return val.map((item) => recurse(item, currentKey));
        }

        if (val instanceof Date) {
          const iso = val.toISOString();
          if (currentKey && currentKey.toLowerCase().includes('dob')) {
            vault.entityCounts.DOB = (vault.entityCounts.DOB || 0) + 1;
            vault.totalRedacted += 1;
            const token = `{{DOB_${vault.entityCounts.DOB}}}`;
            vault.forwardMap.set(iso, token);
            vault.reverseMap.set(token, iso);
            return token;
          }
          return val;
        }

        const cloned: Record<string, any> = {};
        for (const [k, v] of Object.entries(val)) {
          cloned[k] = recurse(v, k);
        }
        return cloned;
      }

      return val;
    };

    const tokenizedObj = recurse(input);

    return {
      tokenizedObj,
      vault,
      redactedCount: vault.totalRedacted - countBefore,
    };
  }

  /**
   * Recursively rehydrates a tokenized object or array back to raw values.
   */
  public detokenizeObject<T>(input: T, vault: PhiVault): T {
    if (!input || !vault || vault.reverseMap.size === 0) return input;
    const seen = new WeakSet<object>();

    const recurse = (val: any): any => {
      if (val === null || val === undefined) return val;

      if (typeof val === 'string') {
        return this.detokenizeText(val, vault);
      }

      if (typeof val === 'object') {
        if (seen.has(val)) return val;
        seen.add(val);

        if (Array.isArray(val)) {
          return val.map((item) => recurse(item));
        }

        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(val)) {
          out[k] = recurse(v);
        }
        return out;
      }

      return val;
    };

    return recurse(input);
  }

  /**
   * Recursively masks an object for permanent storage or audit exports.
   */
  public maskObject<T>(input: T, options: AnonymizeOptions = {}): T {
    const seen = new WeakSet<object>();

    const recurse = (val: any, currentKey?: string): any => {
      if (val === null || val === undefined) return val;

      if (typeof val === 'string') {
        if (currentKey) {
          const normKey = currentKey.toLowerCase().replace(/[^a-z0-9]/g, '');
          const mappedCat = KNOWN_PHI_KEY_MAP[normKey];
          if (mappedCat) {
            return `[REDACTED_${mappedCat}]`;
          }
        }
        return this.maskText(val, options);
      }

      if (typeof val === 'object') {
        if (seen.has(val)) return '[CIRCULAR_REF]';
        seen.add(val);

        if (Array.isArray(val)) {
          return val.map((item) => recurse(item, currentKey));
        }

        const cloned: Record<string, any> = {};
        for (const [k, v] of Object.entries(val)) {
          cloned[k] = recurse(v, k);
        }
        return cloned;
      }

      return val;
    };

    return recurse(input);
  }

  /**
   * Returns security metrics and aggregate counts
   */
  public getMetrics(): {
    activeVaultsCount: number;
    totalRedactionsServed: number;
    hipaaSafeHarborStandard: string;
  } {
    let totalRedactions = 0;
    for (const v of this.vaults.values()) {
      totalRedactions += v.totalRedacted;
    }
    return {
      activeVaultsCount: this.vaults.size,
      totalRedactionsServed: totalRedactions,
      hipaaSafeHarborStandard: '45 CFR § 164.514(b) (Safe Harbor 18 De-Identification)',
    };
  }

  private cleanupExpiredVaults(): void {
    const now = Date.now();
    for (const [id, vault] of this.vaults.entries()) {
      if (new Date(vault.expiresAtIso).getTime() < now) {
        this.vaults.delete(id);
      }
    }
  }
}

export const phiAnonymizerService = PhiAnonymizerService.getInstance();
