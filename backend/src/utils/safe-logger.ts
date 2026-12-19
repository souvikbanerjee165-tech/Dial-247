/**
 * SafeLogger: Sanitizes logs to prevent ePHI/PII and secret/ticket leaks to stdout.
 * Masks phone numbers, names, emails, sensitive clinical text, and sensitive URL query parameters.
 */
const SENSITIVE_QUERY_KEYS = new Set([
  'ticket',
  'token',
  'access_token',
  'auth',
  'authorization',
  'key',
  'apikey',
  'api_key',
  'secret',
  'password',
  'sig',
  'signature',
]);

const SENSITIVE_QUERY_REGEX =
  /([?&])(ticket|token|access_token|auth|authorization|key|apikey|api_key|secret|password|sig|signature)=([^&#\s"']+)/gi;

const LOG_PHONE_REGEX = /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const LOG_INTL_PHONE_REGEX = /\+\d{1,3}[\s.-]?\d{3,4}[\s.-]?\d{3,6}/g;
const LOG_EMAIL_REGEX = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const LOG_SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/g;
const LOG_DOB_REGEX =
  /\b(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:19|20)\d{2}\b|\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g;
const LOG_STREET_ADDRESS_REGEX =
  /\b\d{1,5}\s+[A-Za-z0-9.\s]{2,30}\s+(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Court|Ct|Way|Circle|Cir|Terrace|Ter|Parkway|Pkwy)(?:\s+(?:Apt|Suite|Ste|Unit|#)\s*[A-Za-z0-9-]+)?\b/gi;
const LOG_PATIENT_LABEL_REGEX =
  /\b(Patient|Pt|Subscriber|Member|Insured|Guarantor)(?::\s*|\s+(?=[A-Z][a-z]+\s+[A-Z][a-z]+))([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g;
const LOG_MRN_REGEX = /\b(?:MRN|CHART|PAT)[-\s:#]*\d{4,12}\b/gi;
const LOG_MEMBER_ID_REGEX =
  /\b(?:CIG|MET|AMT|BCBS|DLT|AET|HUM|UHC|GDN|MEM|SUB|POL)[-\s:#]*(?=[A-Z0-9]*\d)[A-Z0-9]{4,14}\b/g;

export class SafeLogger {
  private static sanitizeLogString(text: string): string {
    return this.redactSensitiveQueryParams(text)
      .replace(LOG_PATIENT_LABEL_REGEX, '$1: [REDACTED_PATIENT]')
      .replace(LOG_SSN_REGEX, '***-**-****')
      .replace(LOG_DOB_REGEX, '[REDACTED_DOB]')
      .replace(LOG_EMAIL_REGEX, (_m, user: string, domain: string) => {
        const prefix = user.length > 2 ? `${user.slice(0, 2)}***` : `${user}***`;
        return `${prefix}@${domain}`;
      })
      .replace(LOG_PHONE_REGEX, (match) => this.maskPhone(match))
      .replace(LOG_INTL_PHONE_REGEX, (match) => this.maskPhone(match))
      .replace(LOG_STREET_ADDRESS_REGEX, '[REDACTED_ADDRESS]')
      .replace(LOG_MRN_REGEX, '[REDACTED_MRN]')
      .replace(LOG_MEMBER_ID_REGEX, '[REDACTED_MEMBER_ID]');
  }

  /**
   * Public Safe Harbor log/error text scrubber for strings leaving via stdout, stderr, or HTTP error payloads.
   */
  public static sanitizeText(text?: string): string {
    if (!text) return '';
    return this.sanitizeLogString(String(text));
  }

  private static sanitizeMeta(value: any, depth: number = 0): any {
    if (value === null || value === undefined) return value;
    if (depth > 5) return '[MAX_DEPTH]';
    if (typeof value === 'string') return this.sanitizeLogString(value);
    if (typeof value !== 'object') return value;
    if (value instanceof Error) return this.sanitizeLogString(value.message || 'Error');
    if (Array.isArray(value)) return value.map((item) => this.sanitizeMeta(item, depth + 1));

    const out: Record<string, any> = {};
    for (const [key, rawVal] of Object.entries(value)) {
      const lowerKey = key.toLowerCase();
      if (rawVal === null || rawVal === undefined) {
        out[key] = rawVal;
        continue;
      }

      if (typeof rawVal === 'string') {
        const digitsOnly = rawVal.replace(/\D/g, '');
        if (/phone|mobile|tel|caller|recipient|from|to/i.test(lowerKey) && digitsOnly.length >= 7) {
          out[key] = this.maskPhone(rawVal);
        } else if (
          /^(patientname|sendername|fullname|patient_name|sender|name)$/i.test(lowerKey) ||
          (/name/i.test(lowerKey) && !/provider|clinic|model|file|event|tool|action|method|host/i.test(lowerKey))
        ) {
          out[key] = this.maskName(rawVal);
        } else if (/email/i.test(lowerKey)) {
          out[key] = this.maskEmail(rawVal);
        } else if (/transcript|clinical|summary|note|dob|ssn|address|allergy|medication|payload|secret|token|password|apikey|api_key|authorization|ticket/i.test(lowerKey)) {
          out[key] = `[REDACTED len=${rawVal.length}]`;
        } else {
          out[key] = this.sanitizeLogString(rawVal);
        }
      } else {
        out[key] = this.sanitizeMeta(rawVal, depth + 1);
      }
    }
    return out;
  }
  public static redactSensitiveQueryParams(text?: string): string {
    if (!text) return '';
    return String(text).replace(SENSITIVE_QUERY_REGEX, '$1$2=[REDACTED]');
  }

  public static sanitizeUrl(rawUrl?: string): string {
    if (!rawUrl) return '';
    const trimmed = String(rawUrl);
    try {
      const isAbsolute = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed);
      if (isAbsolute || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
        const parsed = isAbsolute
          ? new URL(trimmed)
          : new URL(trimmed, 'http://sanitize.local');
        let modified = false;
        for (const key of Array.from(parsed.searchParams.keys())) {
          if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
            parsed.searchParams.set(key, '[REDACTED]');
            modified = true;
          }
        }
        if (modified) {
          const rendered = isAbsolute
            ? parsed.toString()
            : `${parsed.pathname}${parsed.search}${parsed.hash}`;
          return rendered.replace(/%5BREDACTED%5D/gi, '[REDACTED]');
        }
      }
    } catch {
      // Fallback to regex redaction for malformed URLs
    }
    return this.redactSensitiveQueryParams(trimmed);
  }

  public static maskPhone(phone?: string): string {
    if (!phone) return 'N/A';
    const clean = phone.trim();
    if (clean.length <= 4) return '***';
    return clean.slice(0, 2) + '****' + clean.slice(-4);
  }

  public static maskName(name?: string): string {
    if (!name) return 'Anonymous Patient';
    const parts = name.trim().split(/\s+/);
    return parts
      .map((p) => (p.length > 1 ? `${p[0]}***` : p))
      .join(' ');
  }

  public static maskPatientName(name?: string): string {
    return this.maskName(name);
  }

  public static maskEmail(email?: string): string {
    if (!email || !email.includes('@')) return '***@***.com';
    const [user, domain] = email.split('@');
    const maskedUser = user.length > 2 ? `${user.slice(0, 2)}***` : `${user}***`;
    return `${maskedUser}@${domain}`;
  }

  public static redactClinicalText(text?: string): string {
    if (!text) return '';
    return `[Clinical Content Redacted - Length: ${text.length} chars]`;
  }

  public static info(tag: string, message?: any, meta?: any): void {
    const rawMsg = typeof message === 'object' ? JSON.stringify(this.sanitizeMeta(message)) : (message || '');
    const msg = this.sanitizeLogString(String(rawMsg));
    const metaStr = meta !== undefined ? ` | ${JSON.stringify(this.sanitizeMeta(meta))}` : '';
    console.log(`ℹ️ [${tag}] ${msg}${metaStr}`);
  }

  public static warn(tag: string, message?: any, meta?: any): void {
    const rawMsg = typeof message === 'object' ? JSON.stringify(this.sanitizeMeta(message)) : (message || '');
    const msg = this.sanitizeLogString(String(rawMsg));
    const metaStr = meta !== undefined ? ` | ${JSON.stringify(this.sanitizeMeta(meta))}` : '';
    console.warn(`⚠️ [${tag}] ${msg}${metaStr}`);
  }

  public static error(tag: string, message?: any, err?: any): void {
    const rawMsg = typeof message === 'object' ? JSON.stringify(this.sanitizeMeta(message)) : (message || '');
    const msg = this.sanitizeLogString(String(rawMsg));
    const rawErrMsg = err instanceof Error ? err.message : typeof err === 'object' ? JSON.stringify(this.sanitizeMeta(err)) : (err || '');
    const errMsg = this.sanitizeLogString(String(rawErrMsg));
    console.error(`❌ [${tag}] ${msg} ${errMsg}`);
  }
}
