import { Router, Request, Response } from 'express';
import { calendarService } from '../services/calendar/calendar.service.js';
import { availabilityService } from '../services/booking/availability.service.js';
import { appointmentRequestService } from '../services/booking/appointment-request.service.js';
import { resolveCanonicalBookingClinicId } from '../services/booking/slot-normalization.js';
import { requireAdminAuth, requireStaffOrDoctorAuth, requirePatientOwnerOrStaff } from '../middleware/auth.middleware.js';
import { requireAuthorizedClinicId } from '../middleware/tenant.middleware.js';

const router = Router();

function getCalendarErrorStatus(error: any): number {
  if (typeof error?.statusCode === 'number') {
    return error.statusCode;
  }
  const msg = typeof error?.message === 'string' ? error.message : '';
  if (msg.startsWith('TenantContextRequired') || msg.startsWith('TenantContextForbidden')) {
    return 403;
  }
  return 500;
}

/**
 * GET /api/v1/calendar/availability
 * Returns live open appointment slots for website widget and chat pills
 */
router.get('/availability', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(parseInt((req.query.limit as string) || '6', 10) || 6, 1), 24);
    const clinicId = (req.query.clinicId as string) || (req.query.clinic as string) || undefined;
    const slots = await availabilityService.getOpenSlots({ limit, clinicId });
    res.status(200).json({ success: true, slots });
  } catch (error: any) {
    console.error('Error fetching availability:', error);
    res.status(500).json({ success: false, error: 'AvailabilityError', message: error.message });
  }
});

/**
 * POST /api/v1/calendar/request
 * Submits an appointment request from Website Chat / Widget / SMS
 */
router.post('/request', async (req: Request, res: Response) => {
  try {
    const {
      patientName,
      patientPhone,
      patientEmail,
      treatment,
      preferredSlot,
      startIso,
      providerId,
      idempotencyKey,
      source = 'web_booking',
      clinicId,
    } = req.body;
    if (!patientName || !patientPhone) {
      return res.status(400).json({ success: false, error: 'patientName and patientPhone are required.' });
    }

    const requestedClinicRaw =
      (typeof clinicId === 'string' && clinicId.trim()) ||
      (typeof req.query.clinic === 'string' && req.query.clinic.trim()) ||
      (typeof req.query.clinicId === 'string' && req.query.clinicId.trim()) ||
      undefined;
    const targetClinicId = resolveCanonicalBookingClinicId(requestedClinicRaw);
    const request = appointmentRequestService.createRequest({
      clinicId: targetClinicId,
      providerId: providerId ? String(providerId).slice(0, 80) : undefined,
      patientName: String(patientName).slice(0, 120),
      patientPhone: String(patientPhone).slice(0, 40),
      patientEmail: patientEmail ? String(patientEmail).slice(0, 120) : undefined,
      treatment: treatment ? String(treatment).slice(0, 160) : 'General Dental Consultation',
      preferredSlot: preferredSlot ? String(preferredSlot).slice(0, 120) : undefined,
      startIso: startIso ? String(startIso).slice(0, 64) : undefined,
      idempotencyKey:
        typeof idempotencyKey === 'string' && idempotencyKey.trim()
          ? idempotencyKey.trim().slice(0, 120)
          : typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
          ? req.headers['idempotency-key'].trim().slice(0, 120)
          : undefined,
      source,
    });

    res.status(201).json({
      success: true,
      request,
      message: `Appointment request logged for ${patientName}. The clinic front desk will text confirmation shortly.`,
    });
  } catch (error: any) {
    if (error?.statusCode === 409) {
      return res.status(409).json({
        success: false,
        error: error.code || 'SlotConflict',
        message: error.message,
      });
    }
    if (error?.statusCode === 400) {
      return res.status(400).json({
        success: false,
        error: error.code || 'InvalidBookingTime',
        message: error.message,
      });
    }
    const status = getCalendarErrorStatus(error);
    console.error('Error logging appointment request:', error);
    res.status(status).json({
      success: false,
      error: status === 403 ? 'TenantForbidden' : error?.code || 'RequestError',
      message: error.message,
    });
  }
});

/**
 * GET /api/v1/calendar/requests
 * Lists all appointment requests (for staff dashboard, scoped to active tenant)
 */
router.get('/requests', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const targetClinicId = requireAuthorizedClinicId();
    const status = req.query.status as any;
    const requests = appointmentRequestService.listRequests({ status, clinicId: targetClinicId });
    res.status(200).json({ success: true, clinicId: targetClinicId, requests });
  } catch (error: any) {
    const status = getCalendarErrorStatus(error);
    res.status(status).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/v1/calendar/requests/:id
 * Updates request status (confirm, decline, reschedule)
 */
router.patch('/requests/:id', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const id = String(req.params.id);
    const { status, notes, newStartIso, newPreferredSlot, providerId } = req.body || {};

    if (!status && !newStartIso && !newPreferredSlot) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Provide status or reschedule slot parameters (newStartIso / newPreferredSlot).',
      });
    }

    const existing = appointmentRequestService.getRequest(id, clinicId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Request not found in this clinic.' });
    }

    let updated = existing;
    if (newStartIso || newPreferredSlot) {
      const rescheduled = appointmentRequestService.rescheduleRequest(id, {
        clinicId,
        newStartIso,
        newPreferredSlot,
        providerId,
        notes,
      });
      if (!rescheduled) {
        return res.status(404).json({ success: false, error: 'Request not found' });
      }
      updated = rescheduled;
    }

    if (status) {
      const statusUpdated = appointmentRequestService.updateStatus(id, status, notes, clinicId);
      if (!statusUpdated) {
        return res.status(404).json({ success: false, error: 'Request not found' });
      }
      updated = statusUpdated;
    }

    res.status(200).json({ success: true, clinicId, request: updated });
  } catch (error: any) {
    if (error?.statusCode === 409) {
      return res.status(409).json({ success: false, error: error.code || 'SlotConflict', message: error.message });
    }
    if (error?.statusCode === 400) {
      return res.status(400).json({ success: false, error: error.code || 'InvalidBookingTime', message: error.message });
    }
    const status = getCalendarErrorStatus(error);
    res.status(status).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/v1/calendar/slots
 * Find free time slots and format 3 suggestions
 */
router.get('/slots', async (req: Request, res: Response) => {
  try {
    const date = (req.query.date as string) || new Date().toISOString().split('T')[0];
    const duration = parseInt((req.query.duration as string) || '45', 10);

    const result = await calendarService.findAvailableSlots(date, duration, 3);
    res.status(200).json(result);
  } catch (error: any) {
    console.error('Error finding calendar slots:', error);
    res.status(500).json({ error: 'CalendarError', message: 'Failed to retrieve available slots.' });
  }
});

/**
 * POST /api/v1/calendar/book
 * Book an appointment with double-booking prevention
 */
router.post('/book', async (req: Request, res: Response) => {
  try {
    const {
      clinicId,
      businessId,
      leadId,
      customerName,
      customerPhone,
      customerEmail,
      serviceType = 'Consultation',
      startTime,
      durationMinutes = 45,
      notes = '',
      providerId,
    } = req.body;

    if (!customerName || !customerPhone || !customerEmail || !startTime) {
      res.status(400).json({
        error: 'ValidationError',
        message: 'customerName, customerPhone, customerEmail, and startTime are required.',
      });
      return;
    }

    const requestedClinicRaw =
      (typeof clinicId === 'string' && clinicId.trim()) ||
      (typeof businessId === 'string' && businessId.trim()) ||
      (typeof req.query.clinic === 'string' && req.query.clinic.trim()) ||
      (typeof req.query.clinicId === 'string' && req.query.clinicId.trim()) ||
      undefined;
    const canonicalClinicId = resolveCanonicalBookingClinicId(requestedClinicRaw);

    const bookingResult = await calendarService.bookAppointment({
      businessId: canonicalClinicId,
      leadId,
      customerName,
      customerPhone,
      customerEmail,
      serviceType,
      startTime,
      durationMinutes,
      notes,
      providerId,
    });

    if (!bookingResult.success) {
      const status = bookingResult.error === 'InvalidBookingTime' ? 400 : 409;
      res.status(status).json(bookingResult);
      return;
    }

    res.status(201).json({ ...bookingResult, clinicId: canonicalClinicId });
  } catch (error: any) {
    const status = getCalendarErrorStatus(error);
    console.error('Error booking appointment:', error);
    res.status(status).json({ error: status === 403 ? 'TenantForbidden' : 'BookingError', message: status === 403 ? error.message : 'Failed to book appointment.' });
  }
});

/**
 * POST /api/v1/calendar/reschedule
 * Protected: Patient owner or staff auth required
 */
router.post('/reschedule', requirePatientOwnerOrStaff, async (req: Request, res: Response) => {
  try {
    const { appointmentId, newStartTime, durationMinutes = 45 } = req.body;

    if (!appointmentId || !newStartTime) {
      res.status(400).json({
        error: 'ValidationError',
        message: 'appointmentId and newStartTime are required.',
      });
      return;
    }

    const scopedClinicId = req.staff ? requireAuthorizedClinicId() : undefined;

    const result = await calendarService.rescheduleAppointment(
      appointmentId,
      newStartTime,
      durationMinutes,
      scopedClinicId
    );

    if (!result.success) {
      const code = result.error === 'NotFound' ? 404 : result.error === 'InvalidBookingTime' ? 400 : 409;
      res.status(code).json(result);
      return;
    }

    res.status(200).json(result);
  } catch (error: any) {
    const status = getCalendarErrorStatus(error);
    console.error('Error rescheduling appointment:', error);
    res.status(status).json({ error: status === 403 ? 'TenantForbidden' : 'RescheduleError', message: error.message || 'Failed to reschedule.' });
  }
});

/**
 * POST /api/v1/calendar/cancel
 * Protected: Patient owner or staff auth required
 */
router.post('/cancel', requirePatientOwnerOrStaff, async (req: Request, res: Response) => {
  try {
    const { appointmentId, reason } = req.body;

    if (!appointmentId) {
      res.status(400).json({ error: 'ValidationError', message: 'appointmentId is required.' });
      return;
    }

    const scopedClinicId = req.staff ? requireAuthorizedClinicId() : undefined;

    const result = await calendarService.cancelAppointment(appointmentId, reason, scopedClinicId);
    if (!result.success && result.error === 'NotFound') {
      return res.status(404).json(result);
    }
    res.status(200).json(result);
  } catch (error: any) {
    const status = getCalendarErrorStatus(error);
    console.error('Error cancelling appointment:', error);
    res.status(status).json({ error: status === 403 ? 'TenantForbidden' : 'CancelError', message: error.message || 'Failed to cancel appointment.' });
  }
});

/**
 * GET /api/v1/calendar/appointments
 * Protected: Staff/Doctor auth required
 */
router.get('/appointments', requireStaffOrDoctorAuth, async (_req: Request, res: Response) => {
  try {
    const businessId = requireAuthorizedClinicId();
    const list = await calendarService.listAppointments(businessId);
    res.status(200).json({ clinicId: businessId, appointments: list });
  } catch (error: any) {
    const status = getCalendarErrorStatus(error);
    console.error('Error listing appointments:', error);
    res.status(status).json({ error: status === 403 ? 'TenantForbidden' : 'ListError', message: error.message || 'Failed to list appointments.' });
  }
});

/**
 * GET /api/v1/calendar/admin/quarantine
 * Admin-only inspection of non-PHI metadata for quarantined appointment records.
 */
router.get('/admin/quarantine', requireAdminAuth, (_req: Request, res: Response) => {
  try {
    const records = appointmentRequestService.listQuarantinedRequestsMetadata();
    res.status(200).json({ success: true, count: records.length, records });
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'QuarantineListError', message: error?.message || 'Failed to list quarantined records.' });
  }
});

/**
 * POST /api/v1/calendar/admin/quarantine/:id/reconcile
 * Admin-only reconciliation: assign a quarantined record to a provisioned clinic or reject it.
 */
router.post('/admin/quarantine/:id/reconcile', requireAdminAuth, (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { action, targetClinicId, notes } = req.body || {};
    if (action !== 'assign' && action !== 'reject') {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: "action must be 'assign' or 'reject'.",
      });
    }
    const result = appointmentRequestService.reconcileQuarantinedRequest(id, {
      action,
      targetClinicId: typeof targetClinicId === 'string' ? targetClinicId : undefined,
      reconciledBy: req.staff?.name || 'admin',
      notes: typeof notes === 'string' ? notes : undefined,
    });
    res.status(200).json({ success: true, record: result });
  } catch (error: any) {
    const msg = error?.message || 'Failed to reconcile quarantined record.';
    const status = msg.includes('not found') ? 404 : 400;
    res.status(status).json({ success: false, error: 'QuarantineReconcileError', message: msg });
  }
});

export default router;
