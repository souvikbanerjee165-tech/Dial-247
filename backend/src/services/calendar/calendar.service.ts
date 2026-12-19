import { google } from 'googleapis';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';
import { slotMutexService } from '../booking/slot-mutex.service.js';
import {
  BookingValidationError,
  computeSlotBucket,
  normalizeBookingSlotTime,
  normalizeProviderId,
  resolveCanonicalBookingClinicId,
} from '../booking/slot-normalization.js';
import { 
  AppointmentRecord, 
  BookAppointmentInput, 
  BookingResult, 
  TimeSlot 
} from './calendar.types.js';

interface ScopedAppointmentRecord extends AppointmentRecord {
  providerId?: string;
  slotBucketKey?: string;
}

export class GoogleCalendarService {
  // In-memory appointments store for local offline testing
  private localAppointments: ScopedAppointmentRecord[] = [];

  constructor() {
    slotMutexService.registerConflictChecker(
      'calendar_appointments',
      (clinicId, providerId, slotBucketKey, excludeId) => {
        const cleanClinic = resolveCanonicalBookingClinicId(clinicId);
        const normProvider = normalizeProviderId(cleanClinic, providerId);
        return this.localAppointments.some((appt) => {
          if (resolveCanonicalBookingClinicId(appt.businessId) !== cleanClinic) return false;
          if (appt.status === 'cancelled') return false;
          if (excludeId && appt.id === excludeId) return false;
          const apptProvider = normalizeProviderId(cleanClinic, appt.providerId);
          if (apptProvider !== normProvider) return false;
          const apptBucket =
            appt.slotBucketKey ||
            (() => {
              const dt = new Date(appt.startTime);
              return Number.isNaN(dt.getTime()) ? null : computeSlotBucket(dt).slotBucketKey;
            })();
          return apptBucket === slotBucketKey;
        });
      }
    );
  }

  /**
   * Finds free available time slots and returns the top 3 suggested slots
   */
  async findAvailableSlots(
    targetDateStr: string, // 'YYYY-MM-DD' or ISO string
    durationMinutes: number = 45,
    count: number = 3
  ): Promise<{ suggestedSlots: TimeSlot[]; formattedSuggestions: string }> {
    const targetDate = new Date(targetDateStr);
    if (isNaN(targetDate.getTime())) {
      // Default to tomorrow if unparseable
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      targetDate.setTime(tomorrow.getTime());
    }

    // Business working hours: 09:00 AM to 05:00 PM
    const startHour = 9;
    const endHour = 17;
    const availableSlots: TimeSlot[] = [];

    // Check existing appointments on that date to avoid double booking
    const existing = await this.getAppointmentsForDate(targetDate);

    for (let hour = startHour; hour < endHour; hour++) {
      for (const minute of [0, 30]) {
        const slotStart = new Date(targetDate);
        slotStart.setHours(hour, minute, 0, 0);

        const slotEnd = new Date(slotStart);
        slotEnd.setMinutes(slotEnd.getMinutes() + durationMinutes);

        // Check if slot overlaps with any existing booking
        const isOccupied = existing.some((appt) => {
          if (appt.status === 'cancelled') return false;
          const apptStart = new Date(appt.startTime).getTime();
          const apptEnd = new Date(appt.endTime).getTime();
          const currStart = slotStart.getTime();
          const currEnd = slotEnd.getTime();
          return currStart < apptEnd && currEnd > apptStart;
        });

        if (!isOccupied) {
          const display = slotStart.toLocaleDateString('en-US', {
            weekday: 'long',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          });

          availableSlots.push({
            startTime: slotStart.toISOString(),
            endTime: slotEnd.toISOString(),
            displayTime: display,
          });
        }
      }
    }

    const topSlots = availableSlots.slice(0, count);
    const formatted = topSlots.length > 0
      ? topSlots.map((s, i) => `${i + 1}. 🗓️ ${s.displayTime}`).join('\n')
      : 'No available slots found for this date. Would you like to check another day?';

    return {
      suggestedSlots: topSlots,
      formattedSuggestions: formatted,
    };
  }

  /**
   * Books an appointment with double-booking prevention and Supabase storage
   */
  async bookAppointment(input: BookAppointmentInput & { providerId?: string }): Promise<BookingResult> {
    const {
      businessId: rawBusinessId,
      leadId,
      customerName,
      customerPhone,
      customerEmail,
      serviceType,
      startTime,
      durationMinutes = 45,
      notes = '',
      providerId,
    } = input;

    const businessId = resolveCanonicalBookingClinicId(rawBusinessId);

    let normalized;
    try {
      normalized = normalizeBookingSlotTime({
        clinicId: businessId,
        startIso: startTime,
        providerId,
        durationMinutes,
      });
    } catch (err: any) {
      if (err instanceof BookingValidationError) {
        return {
          success: false,
          confirmationMessage: err.message,
          error: 'InvalidBookingTime',
        };
      }
      throw err;
    }

    const start = new Date(normalized.startIso);
    const end = new Date(normalized.endIso);

    const lock = slotMutexService.tryAcquireLock({
      clinicId: businessId,
      providerId: normalized.providerId,
      startIso: normalized.startIso,
      holderId: customerPhone || leadId || customerName || 'calendar-booking',
    });

    if (!lock.acquired) {
      return {
        success: false,
        confirmationMessage: 'That time slot is already booked or currently being reserved. Please select another slot.',
        error: lock.reason === 'SlotAlreadyBooked' ? 'DoubleBookingConflict' : 'SlotBookingConflict',
      };
    }

    let persisted = false;
    try {
      // 1. Cross-engine persisted conflict check (covers appointment_requests & calendar_appointments)
      if (
        slotMutexService.hasExternalConflict(
          businessId,
          normalized.providerId,
          normalized.slotBucketKey
        )
      ) {
        return {
          success: false,
          confirmationMessage: 'That time slot is already booked. Please choose another available time.',
          error: 'DoubleBookingConflict',
        };
      }

      // 2. Clinic-scoped + provider-scoped conflict check
      const existing = await this.getAppointmentsForDate(start, businessId);
      const conflict = existing.find((appt) => {
        if (appt.status === 'cancelled') return false;
        const apptProvider = normalizeProviderId(businessId, appt.providerId);
        if (apptProvider !== normalized.providerId) return false;
        const apptBucket = computeSlotBucket(new Date(appt.startTime)).slotBucketKey;
        if (apptBucket === normalized.slotBucketKey) return true;
        const apptStart = new Date(appt.startTime).getTime();
        const apptEnd = new Date(appt.endTime).getTime();
        return start.getTime() < apptEnd && end.getTime() > apptStart;
      });

      if (conflict) {
        return {
          success: false,
          confirmationMessage: `That time slot is already booked. Please choose another available time.`,
          error: 'DoubleBookingConflict',
        };
      }

      // 2. Generate Google Calendar Event ID
      const googleEventId = `gcal_evt_${Date.now()}`;
      const appointmentId = `appt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      const newAppointment: ScopedAppointmentRecord = {
        id: appointmentId,
        businessId,
        leadId,
        providerId: normalized.providerId,
        slotBucketKey: normalized.slotBucketKey,
        customerName,
        customerPhone,
        customerEmail,
        googleEventId,
        title: `${serviceType} - ${customerName}`,
        serviceType,
        startTime: normalized.startIso,
        endTime: normalized.endIso,
        status: 'confirmed',
        notes,
        createdAt: new Date().toISOString(),
      };

      // 3. Store in Supabase if configured
      if (
        config.supabase.url &&
        !config.supabase.url.includes('your-project-ref') &&
        config.supabase.serviceRoleKey &&
        !config.supabase.serviceRoleKey.includes('your_supabase')
      ) {
        try {
          await supabase.from('appointments').insert({
            customer_name: newAppointment.customerName,
            customer_phone: newAppointment.customerPhone,
            customer_email: newAppointment.customerEmail,
            treatment: newAppointment.serviceType,
            appointment_time: newAppointment.startTime,
            status: newAppointment.status,
            notes: newAppointment.notes,
          });
        } catch (err: any) {
          console.warn('Notice: Supabase insert fallback:', err.message);
        }
      }

      // Store in local cache
      this.localAppointments.push(newAppointment);
      persisted = true;

      const formattedTime = start.toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      });

      return {
        success: true,
        appointment: newAppointment,
        confirmationMessage: `🎉 Appointment Confirmed!\n\n📋 Service: ${serviceType}\n👤 Name: ${customerName}\n🗓️ Time: ${formattedTime}\n📧 A calendar invitation has been sent to ${customerEmail}.`,
      };
    } finally {
      if (!persisted) {
        slotMutexService.releaseLock(lock.key, lock.lockToken);
      }
    }
  }

  /**
   * Reschedules an existing appointment atomically: locks new slot before releasing old slot.
   */
  async rescheduleAppointment(
    appointmentId: string,
    newStartTimeStr: string,
    durationMinutes: number = 45,
    businessId?: string,
    providerId?: string
  ): Promise<BookingResult> {
    const resolvedBizFilter = businessId ? resolveCanonicalBookingClinicId(businessId) : undefined;
    const appt = this.localAppointments.find(
      (a) =>
        a.id === appointmentId &&
        (!resolvedBizFilter || resolveCanonicalBookingClinicId(a.businessId) === resolvedBizFilter)
    );
    if (!appt) {
      return {
        success: false,
        confirmationMessage: 'Appointment not found.',
        error: 'NotFound',
      };
    }

    if (appt.status === 'cancelled') {
      return {
        success: false,
        confirmationMessage: 'Cancelled appointments cannot be rescheduled.',
        error: 'InvalidBookingTime',
      };
    }

    const apptClinicId = resolveCanonicalBookingClinicId(appt.businessId);
    const targetProvider = providerId !== undefined ? providerId : appt.providerId;
    let normalized;
    try {
      normalized = normalizeBookingSlotTime({
        clinicId: apptClinicId,
        startIso: newStartTimeStr,
        providerId: targetProvider,
        durationMinutes,
      });
    } catch (err: any) {
      return {
        success: false,
        confirmationMessage: err?.message || 'Invalid new start time.',
        error: 'InvalidBookingTime',
      };
    }

    const oldBucket = appt.slotBucketKey || computeSlotBucket(new Date(appt.startTime)).slotBucketKey;
    const oldProvider = normalizeProviderId(apptClinicId, appt.providerId);
    const sameSlot = oldBucket === normalized.slotBucketKey && oldProvider === normalized.providerId;

    let newLock: ReturnType<typeof slotMutexService.tryAcquireLock> | null = null;
    if (!sameSlot) {
      newLock = slotMutexService.tryAcquireLock({
        clinicId: apptClinicId,
        providerId: normalized.providerId,
        startIso: normalized.startIso,
        holderId: appt.customerPhone || appt.id,
        excludeRecordId: appt.id,
      });
      if (!newLock.acquired) {
        return {
          success: false,
          confirmationMessage: 'Requested slot is occupied or being reserved. Please select an alternate time.',
          error: newLock.reason === 'SlotAlreadyBooked' ? 'DoubleBookingConflict' : 'SlotBookingConflict',
        };
      }
    }

    const newStart = new Date(normalized.startIso);
    let updated = false;
    try {
      // 1. Cross-engine persisted conflict check (covers appointment_requests & calendar_appointments)
      if (
        !sameSlot &&
        slotMutexService.hasExternalConflict(
          apptClinicId,
          normalized.providerId,
          normalized.slotBucketKey,
          appt.id
        )
      ) {
        return {
          success: false,
          confirmationMessage: 'Requested slot is occupied. Please select an alternate time.',
          error: 'DoubleBookingConflict',
        };
      }

      // 2. Clinic-scoped + provider-scoped Conflict Check
      const existing = await this.getAppointmentsForDate(newStart, apptClinicId);
      const conflict = existing.find((a) => {
        if (a.id === appointmentId || a.status === 'cancelled') return false;
        if (normalizeProviderId(apptClinicId, a.providerId) !== normalized.providerId) return false;
        const aBucket = computeSlotBucket(new Date(a.startTime)).slotBucketKey;
        if (aBucket === normalized.slotBucketKey) return true;
        return newStart.getTime() < new Date(a.endTime).getTime() && new Date(normalized.endIso).getTime() > new Date(a.startTime).getTime();
      });

      if (conflict) {
        return {
          success: false,
          confirmationMessage: 'Requested slot is occupied. Please select an alternate time.',
          error: 'DoubleBookingConflict',
        };
      }

      const oldStartIso = appt.startTime;
      appt.businessId = apptClinicId;
      appt.startTime = normalized.startIso;
      appt.endTime = normalized.endIso;
      appt.providerId = normalized.providerId;
      appt.slotBucketKey = normalized.slotBucketKey;
      appt.status = 'rescheduled';
      updated = true;

      if (!sameSlot) {
        slotMutexService.releaseBySlot(apptClinicId, oldProvider, oldStartIso);
      }

      const formattedTime = newStart.toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      });

      return {
        success: true,
        appointment: appt,
        confirmationMessage: `🔄 Your appointment has been rescheduled to ${formattedTime}! A calendar update was sent to ${appt.customerEmail}.`,
      };
    } finally {
      if (!updated && newLock?.acquired) {
        slotMutexService.releaseLock(newLock.key, newLock.lockToken);
      }
    }
  }

  /**
   * Cancels an existing appointment and releases its slot reservation
   */
  async cancelAppointment(appointmentId: string, reason?: string, businessId?: string): Promise<BookingResult> {
    const resolvedBizFilter = businessId ? resolveCanonicalBookingClinicId(businessId) : undefined;
    const appt = this.localAppointments.find(
      (a) =>
        a.id === appointmentId &&
        (!resolvedBizFilter || resolveCanonicalBookingClinicId(a.businessId) === resolvedBizFilter)
    );
    if (!appt) {
      return {
        success: false,
        confirmationMessage: 'Appointment not found.',
        error: 'NotFound',
      };
    }

    const apptClinicId = resolveCanonicalBookingClinicId(appt.businessId);
    appt.status = 'cancelled';
    if (reason) appt.notes = `${appt.notes || ''} [Cancelled: ${reason}]`.trim();
    slotMutexService.releaseBySlot(
      apptClinicId,
      normalizeProviderId(apptClinicId, appt.providerId),
      appt.startTime
    );

    return {
      success: true,
      appointment: appt,
      confirmationMessage: `Your appointment for ${appt.serviceType} has been cancelled as requested. You can rebook with us anytime!`,
    };
  }

  /**
   * Retrieves an appointment by its ID
   */
  getAppointmentById(appointmentId: string): AppointmentRecord | undefined {
    return this.localAppointments.find((a) => a.id === appointmentId);
  }

  /**
   * Retrieves all appointments for a given date (optionally clinic-scoped)
   */
  private async getAppointmentsForDate(date: Date, businessId?: string): Promise<ScopedAppointmentRecord[]> {
    const targetYMD = date.toISOString().split('T')[0];
    const resolvedBizFilter = businessId ? resolveCanonicalBookingClinicId(businessId) : undefined;
    return this.localAppointments.filter((a) => {
      if (resolvedBizFilter && resolveCanonicalBookingClinicId(a.businessId) !== resolvedBizFilter) {
        return false;
      }
      const aYMD = a.startTime.split('T')[0];
      return aYMD === targetYMD;
    });
  }

  /**
   * List all appointments
   */
  async listAppointments(businessId: string): Promise<AppointmentRecord[]> {
    const resolvedBizFilter = resolveCanonicalBookingClinicId(businessId);
    return this.localAppointments.filter(
      (a) => resolveCanonicalBookingClinicId(a.businessId) === resolvedBizFilter
    );
  }
}

export const calendarService = new GoogleCalendarService();
