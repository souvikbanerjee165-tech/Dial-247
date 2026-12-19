import { clinicProfileService } from '../config/clinic-profile.service.js';
import { appointmentRequestService } from './appointment-request.service.js';
import { createDateInTz } from './slot-normalization.js';

export interface AvailableSlot {
  label: string;      // e.g. "Today • 4:30 PM", "Tomorrow • 10:30 AM"
  value: string;      // human readable format or slot description
  startIso: string;   // ISO 8601 string
  endIso: string;     // ISO 8601 string
  isEmergency?: boolean;
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export class AvailabilityService {
  private static instance: AvailabilityService;

  private constructor() {}

  public static getInstance(): AvailabilityService {
    if (!AvailabilityService.instance) {
      AvailabilityService.instance = new AvailabilityService();
    }
    return AvailabilityService.instance;
  }

  /**
   * Generates real, open operatory slots for the clinic based on business hours,
   * clinic timezone, and existing bookings.
   */
  public async getOpenSlots(options?: {
    clinicId?: string;
    limit?: number;
    daysAhead?: number;
  }): Promise<AvailableSlot[]> {
    const limit = options?.limit || 6;
    const daysAhead = options?.daysAhead || 5;
    const profile = clinicProfileService.getProfile(options?.clinicId);
    const hours = profile.businessHours;
    const tz = profile.ai.timezone || 'America/New_York';

    const slots: AvailableSlot[] = [];
    const now = new Date();

    // Get current calendar day in the clinic's local timezone
    const nowParts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    }).formatToParts(now);

    const mapNow: Record<string, number> = {};
    for (const p of nowParts) {
      if (p.type !== 'literal') mapNow[p.type] = parseInt(p.value, 10);
    }
    const baseClinicDate = new Date(Date.UTC(mapNow.year, mapNow.month - 1, mapNow.day));

    for (let dayOffset = 0; dayOffset <= daysAhead; dayOffset++) {
      if (slots.length >= limit) break;

      const evalDate = new Date(baseClinicDate.getTime() + dayOffset * 24 * 60 * 60 * 1000);
      const evalYear = evalDate.getUTCFullYear();
      const evalMonth = evalDate.getUTCMonth() + 1;
      const evalDay = evalDate.getUTCDate();
      const dayOfWeekIndex = evalDate.getUTCDay();
      const dayName = DAY_NAMES[dayOfWeekIndex];
      const daySchedule = hours[dayName];

      if (!daySchedule || daySchedule.isClosed) {
        continue;
      }

      const [openHour, openMin] = daySchedule.open.split(':').map(Number);
      const [closeHour, closeMin] = daySchedule.close.split(':').map(Number);

      // Evaluate candidate slots between open and close
      for (let h = openHour; h < closeHour; h++) {
        for (const m of [0, 30]) {
          if (h === closeHour - 1 && m > closeMin) continue;

          const slotStart = createDateInTz(evalYear, evalMonth, evalDay, h, m, tz);

          // If looking at today, ensure slot is at least 1 hour in the future
          if (dayOffset === 0 && slotStart.getTime() <= now.getTime() + 60 * 60 * 1000) {
            continue;
          }

          const slotEnd = new Date(slotStart.getTime() + (profile.ai.appointmentLengthMin || 45) * 60 * 1000);
          const startIso = slotStart.toISOString();

          // Check if slot is already reserved or requested for this specific clinic
          if (appointmentRequestService.isSlotOccupied(startIso, profile.clinicId)) {
            continue;
          }

          // Build human-friendly label in clinic timezone
          let dayPrefix = '';
          if (dayOffset === 0) {
            dayPrefix = 'Today';
          } else if (dayOffset === 1) {
            dayPrefix = 'Tomorrow';
          } else {
            dayPrefix = slotStart.toLocaleDateString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              timeZone: tz,
            });
          }

          const timeFormatted = slotStart.toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
            timeZone: tz,
          });

          const label = `${dayPrefix} • ${timeFormatted}`;
          slots.push({
            label,
            value: `${dayPrefix} at ${timeFormatted}`,
            startIso,
            endIso: slotEnd.toISOString(),
            isEmergency: dayOffset === 0,
          });

          if (slots.length >= limit) break;
        }
        if (slots.length >= limit) break;
      }
    }

    return slots;
  }
}

export const availabilityService = AvailabilityService.getInstance();
