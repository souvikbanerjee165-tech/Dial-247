import { clinicProfileService } from '../config/clinic-profile.service.js';
import { getRequestClinicId } from '../../middleware/tenant.middleware.js';

export const SLOT_BUCKET_MS = 30 * 60 * 1000;

/**
 * Resolves any clinic alias, slug, phone, or placeholder ('default-business-id' / 'default')
 * into a single canonical clinicId so all booking engines derive identical mutex keys.
 */
export function resolveCanonicalBookingClinicId(rawClinicOrBusinessId?: string): string {
  const candidate =
    typeof rawClinicOrBusinessId === 'string' ? rawClinicOrBusinessId.trim() : '';
  const isPlaceholderDefault =
    !candidate || candidate === 'default-business-id' || candidate === 'default';

  if (!isPlaceholderDefault) {
    const match = clinicProfileService.getClinicById(candidate);
    if (match) {
      return match.clinicId;
    }
    return candidate;
  }

  return getRequestClinicId()?.trim() || clinicProfileService.getProfile().clinicId;
}

export class BookingValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code: 'InvalidBookingTime' | 'SlotMismatch' | 'InvalidProvider';

  constructor(code: 'InvalidBookingTime' | 'SlotMismatch' | 'InvalidProvider', message: string) {
    super(message);
    this.name = 'BookingValidationError';
    this.code = code;
  }
}

export class SlotConflictError extends Error {
  public readonly statusCode = 409;
  public readonly code: 'SlotConflict' | 'IdempotencyConflict';

  constructor(message: string, code: 'SlotConflict' | 'IdempotencyConflict' = 'SlotConflict') {
    super(message);
    this.name = 'SlotConflictError';
    this.code = code;
  }
}

export interface NormalizedBookingSlot {
  startIso: string;
  endIso: string;
  slotBucketKey: string;
  bucketStartMs: number;
  timezone: string;
  providerId: string;
  preferredSlotDisplay: string;
}

const WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const AMBIGUOUS_SLOT_PHRASES = [
  'pending staff confirmation',
  'next available',
  'next available slot',
  'anytime',
  'any time',
  'asap',
  'soon',
  'tbd',
  'later',
  'sometime',
  'flexible',
  'morning',
  'afternoon',
  'evening',
];

export function getDatePartsInTz(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const weekdayStr = (map.weekday || '').toLowerCase();
  const dayOfWeek = WEEKDAY_MAP[weekdayStr] ?? date.getUTCDay();
  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: parseInt(map.hour, 10) % 24,
    minute: parseInt(map.minute, 10),
    dayOfWeek,
  };
}

/**
 * Creates an exact Date whose wall-clock time in `timeZone` matches (year, month, day, hour, minute).
 */
export function createDateInTz(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const guessUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(guessUtc);
  const partMap: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') partMap[p.type] = parseInt(p.value, 10);
  }
  const targetLocalAsUtc = Date.UTC(
    partMap.year,
    partMap.month - 1,
    partMap.day,
    (partMap.hour ?? 0) % 24,
    partMap.minute
  );
  const diffMs = guessUtc.getTime() - targetLocalAsUtc;
  return new Date(guessUtc.getTime() + diffMs);
}

export function computeSlotBucket(date: Date): { bucketStartMs: number; slotBucketKey: string } {
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new BookingValidationError('InvalidBookingTime', 'Booking date/time is invalid.');
  }
  const bucketStartMs = Math.floor(ms / SLOT_BUCKET_MS) * SLOT_BUCKET_MS;
  return {
    bucketStartMs,
    slotBucketKey: new Date(bucketStartMs).toISOString(),
  };
}

export function normalizeProviderId(clinicId: string, providerIdOrName?: string): string {
  const profile = clinicProfileService.getProfile(clinicId);
  const defaultProvider = profile.providers.find((p) => p.active) || profile.providers[0];
  const defaultKey = (defaultProvider?.id || 'default-provider').trim().toLowerCase();

  if (providerIdOrName === undefined || providerIdOrName === null) {
    return defaultKey;
  }
  if (typeof providerIdOrName !== 'string') {
    throw new BookingValidationError('InvalidProvider', 'providerId must be a string.');
  }
  const trimmed = providerIdOrName.trim();
  if (!trimmed) {
    return defaultKey;
  }

  const matched = profile.providers.find(
    (p) =>
      p.id.toLowerCase() === trimmed.toLowerCase() ||
      p.name.toLowerCase() === trimmed.toLowerCase()
  );
  if (matched) {
    return matched.id.trim().toLowerCase();
  }

  const slug = trimmed.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) {
    throw new BookingValidationError('InvalidProvider', 'Invalid provider identifier.');
  }
  return slug;
}

function parseTimeOfDay(rawTime: string): { hour: number; minute: number } | null {
  const match = rawTime.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!match) return null;
  let hour = parseInt(match[1], 10);
  const minute = match[2] ? parseInt(match[2], 10) : 0;
  const ampm = match[3]?.toLowerCase();

  if (minute < 0 || minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === 'pm' && hour !== 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
  } else {
    if (hour < 0 || hour > 23) return null;
  }
  return { hour, minute };
}

function isStrictIsoTimestamp(raw: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(raw.trim());
}

export function parseStrictIsoDate(raw: unknown): Date {
  if (typeof raw !== 'string' || !raw.trim() || !isStrictIsoTimestamp(raw)) {
    throw new BookingValidationError(
      'InvalidBookingTime',
      'startIso must be a valid ISO-8601 date-time string.'
    );
  }
  const date = new Date(raw.trim());
  if (Number.isNaN(date.getTime())) {
    throw new BookingValidationError('InvalidBookingTime', 'startIso could not be parsed as a valid timestamp.');
  }
  return date;
}

export function parsePreferredSlotText(rawText: string, timeZone: string, referenceDate: Date = new Date()): Date {
  const cleaned = rawText
    .replace(/[•|]/g, ' ')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    throw new BookingValidationError('InvalidBookingTime', 'Preferred slot time is required.');
  }

  const lower = cleaned.toLowerCase();
  for (const phrase of AMBIGUOUS_SLOT_PHRASES) {
    if (lower === phrase || (phrase.length > 5 && lower.includes(phrase) && !/\d{1,2}(:\d{2})?\s*(am|pm)?/i.test(lower))) {
      throw new BookingValidationError(
        'InvalidBookingTime',
        `Ambiguous or incomplete appointment time ("${rawText}"). Provide an exact day and time.`
      );
    }
  }
  if (lower.includes('pending staff confirmation') || lower.includes('next available slot')) {
    throw new BookingValidationError(
      'InvalidBookingTime',
      `Ambiguous appointment placeholder ("${rawText}") cannot be booked as a confirmed slot.`
    );
  }

  // 1. Direct ISO-8601 timestamp in preferredSlot
  if (isStrictIsoTimestamp(cleaned)) {
    const dt = new Date(cleaned);
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  // 2. YYYY-MM-DD <time>
  const isoDateMatch = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+at\s+|\s*T|\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i);
  if (isoDateMatch) {
    const year = parseInt(isoDateMatch[1], 10);
    const month = parseInt(isoDateMatch[2], 10);
    const day = parseInt(isoDateMatch[3], 10);
    const tod = parseTimeOfDay(isoDateMatch[4]);
    if (!tod || month < 1 || month > 12 || day < 1 || day > 31) {
      throw new BookingValidationError('InvalidBookingTime', `Invalid date/time format in "${rawText}".`);
    }
    return createDateInTz(year, month, day, tod.hour, tod.minute, timeZone);
  }

  // 3. MM/DD/YYYY <time>
  const slashDateMatch = cleaned.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+at\s+|\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i);
  if (slashDateMatch) {
    const month = parseInt(slashDateMatch[1], 10);
    const day = parseInt(slashDateMatch[2], 10);
    const year = parseInt(slashDateMatch[3], 10);
    const tod = parseTimeOfDay(slashDateMatch[4]);
    if (!tod || month < 1 || month > 12 || day < 1 || day > 31) {
      throw new BookingValidationError('InvalidBookingTime', `Invalid date/time format in "${rawText}".`);
    }
    return createDateInTz(year, month, day, tod.hour, tod.minute, timeZone);
  }

  const refLocal = getDatePartsInTz(referenceDate, timeZone);

  // 4. Today / Tomorrow + <time>
  const relMatch = cleaned.match(/^(today|tomorrow)(?:\s+at\s+|\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i);
  if (relMatch) {
    const dayOffset = relMatch[1].toLowerCase() === 'tomorrow' ? 1 : 0;
    const tod = parseTimeOfDay(relMatch[2]);
    if (!tod) {
      throw new BookingValidationError('InvalidBookingTime', `Invalid time of day in "${rawText}".`);
    }
    const baseUtc = new Date(Date.UTC(refLocal.year, refLocal.month - 1, refLocal.day + dayOffset));
    return createDateInTz(
      baseUtc.getUTCFullYear(),
      baseUtc.getUTCMonth() + 1,
      baseUtc.getUTCDate(),
      tod.hour,
      tod.minute,
      timeZone
    );
  }

  // 5. Optional weekday + Month Day (+ optional Year) + <time>, e.g. "Mon Nov 16 10:30 AM" or "Nov 20 2026 at 2:00 PM"
  const monthNameMatch = cleaned.match(
    /^(?:(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)\s+)?([a-z]+)\s+(\d{1,2})(?:\s+(\d{4}))?(?:\s+at\s+|\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i
  );
  if (monthNameMatch) {
    const month = MONTH_MAP[monthNameMatch[2].toLowerCase()];
    const day = parseInt(monthNameMatch[3], 10);
    const explicitYear = monthNameMatch[4] ? parseInt(monthNameMatch[4], 10) : undefined;
    const tod = parseTimeOfDay(monthNameMatch[5]);
    if (!month || !tod || day < 1 || day > 31) {
      throw new BookingValidationError('InvalidBookingTime', `Invalid calendar date/time in "${rawText}".`);
    }
    let year = explicitYear ?? refLocal.year;
    if (!explicitYear && month < refLocal.month - 1) {
      year += 1;
    }
    return createDateInTz(year, month, day, tod.hour, tod.minute, timeZone);
  }

  // 6. Weekday + <time>, e.g. "Thursday at 2:00 PM" or "Thu 14:00"
  const weekdayMatch = cleaned.match(
    /^(?:next\s+|this\s+)?(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)(?:\s+at\s+|\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i
  );
  if (weekdayMatch) {
    const targetDow = WEEKDAY_MAP[weekdayMatch[1].toLowerCase()];
    const tod = parseTimeOfDay(weekdayMatch[2]);
    if (targetDow === undefined || !tod) {
      throw new BookingValidationError('InvalidBookingTime', `Invalid weekday/time in "${rawText}".`);
    }
    let deltaDays = (targetDow - refLocal.dayOfWeek + 7) % 7;
    if (deltaDays === 0) {
      // If same day but requested time already passed in clinic timezone, target next week's occurrence
      if (tod.hour * 60 + tod.minute <= refLocal.hour * 60 + refLocal.minute) {
        deltaDays = 7;
      }
    }
    const baseUtc = new Date(Date.UTC(refLocal.year, refLocal.month - 1, refLocal.day + deltaDays));
    return createDateInTz(
      baseUtc.getUTCFullYear(),
      baseUtc.getUTCMonth() + 1,
      baseUtc.getUTCDate(),
      tod.hour,
      tod.minute,
      timeZone
    );
  }

  throw new BookingValidationError(
    'InvalidBookingTime',
    `Unable to determine an exact date and time from "${rawText}". Supply a valid startIso or day+time (e.g. "Thursday at 2:00 PM" or "2026-11-20 14:00").`
  );
}

export function normalizeBookingSlotTime(input: {
  clinicId: string;
  startIso?: string;
  preferredSlot?: string;
  providerId?: string;
  durationMinutes?: number;
  referenceDate?: Date;
}): NormalizedBookingSlot {
  const profile = clinicProfileService.getProfile(input.clinicId);
  const timezone = profile.ai?.timezone || 'America/New_York';
  const durationMin = Math.max(
    15,
    Math.min(240, input.durationMinutes ?? profile.ai?.appointmentLengthMin ?? 45)
  );
  const providerId = normalizeProviderId(input.clinicId, input.providerId);

  const hasStartIso = typeof input.startIso === 'string' && input.startIso.trim().length > 0;
  const hasPreferred = typeof input.preferredSlot === 'string' && input.preferredSlot.trim().length > 0;

  if (!hasStartIso && !hasPreferred) {
    throw new BookingValidationError(
      'InvalidBookingTime',
      'An explicit appointment date and time (`startIso` or `preferredSlot`) is required.'
    );
  }

  let isoDate: Date | undefined;
  let prefDate: Date | undefined;

  if (hasStartIso) {
    isoDate = parseStrictIsoDate(input.startIso);
  }

  if (hasPreferred) {
    prefDate = parsePreferredSlotText(input.preferredSlot!.trim(), timezone, input.referenceDate);
  }

  if (isoDate && prefDate) {
    const isoBucket = computeSlotBucket(isoDate);
    const prefBucket = computeSlotBucket(prefDate);
    // Notice: if `startIso` is > 7 days from now (e.g. seeded future fixture date) while `preferredSlot`
    // only named a weekday/today label anchored to referenceDate, compare wall-clock time-of-day too ONLY?
    // Security requirement says: "When both preferredSlot and startIso are provided, validate consistency or reject conflicts."
    if (isoBucket.bucketStartMs !== prefBucket.bucketStartMs) {
      throw new BookingValidationError(
        'SlotMismatch',
        `preferredSlot ("${input.preferredSlot}") conflicts with startIso ("${input.startIso}").`
      );
    }
  }

  const authoritativeStart = isoDate || prefDate!;
  const endDate = new Date(authoritativeStart.getTime() + durationMin * 60 * 1000);
  const { bucketStartMs, slotBucketKey } = computeSlotBucket(authoritativeStart);

  const preferredSlotDisplay =
    (hasPreferred ? input.preferredSlot!.trim() : undefined) ||
    authoritativeStart.toLocaleString('en-US', {
      timeZone: timezone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

  return {
    startIso: authoritativeStart.toISOString(),
    endIso: endDate.toISOString(),
    slotBucketKey,
    bucketStartMs,
    timezone,
    providerId,
    preferredSlotDisplay,
  };
}
