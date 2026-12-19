import { Router, Request, Response } from 'express';
import { smsRcsService } from '../services/messaging/sms-rcs.service.js';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import { getRequestClinicId, requireAuthorizedClinicId, tenantStorage } from '../middleware/tenant.middleware.js';
import {
  resolveTrustedWebhookClinicContext,
  runWithTelnyxIdempotency,
  validateCarrierSmsWebhookMiddleware,
} from '../services/security/telnyx-webhook.service.js';
import { SafeLogger } from '../utils/safe-logger.js';

const router = Router();

/**
 * POST /api/v1/sms/consent
 * Capture TCPA & HIPAA regulatory consent from patient booking/registration
 */
router.post('/consent', (req: Request, res: Response) => {
  try {
    const { phoneNumber, patientName, channel, tcpaConsentGranted, hipaaAcknowledgementGranted } = req.body;
    const clinicId =
      getRequestClinicId() ||
      (typeof req.body?.clinicId === 'string' && req.body.clinicId.trim()) ||
      (typeof req.headers['x-clinic-id'] === 'string' && req.headers['x-clinic-id'].trim()) ||
      undefined;

    if (!clinicId) {
      return res.status(403).json({
        success: false,
        error: 'TenantContextRequired',
        message: 'Authorized clinic context (clinicId) is required to record SMS consent.',
      });
    }

    if (!phoneNumber || !patientName) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Phone number and patient name are required to record TCPA consent.',
      });
    }

    if (!tcpaConsentGranted) {
      return res.status(400).json({
        success: false,
        error: 'ConsentRequired',
        message: 'TCPA express consent must be actively agreed to prior to sending SMS notifications.',
      });
    }

    const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = (req.headers['user-agent'] as string) || 'Browser';

    const record = smsRcsService.recordConsent({
      clinicId,
      phoneNumber,
      patientName,
      channel: channel || 'sms',
      tcpaConsentGranted: Boolean(tcpaConsentGranted),
      hipaaAcknowledgementGranted: Boolean(hipaaAcknowledgementGranted),
      ipAddress: ip,
      userAgent,
    });

    res.status(200).json({ success: true, consent: record });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    SafeLogger.error('[SMS Consent Route] Error:', err);
    res.status(500).json({ success: false, error: 'ServerError', message: err.message });
  }
});

/**
 * POST /api/v1/sms/send-confirmation
 * Dispatches 10DLC SMS / RCS Rich Card confirmation to patient
 * Protected: Only authenticated staff/doctor can trigger confirmation dispatches
 */
router.post('/send-confirmation', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const { to, patientName, treatment, appointmentDate, appointmentTime, channel, clinicName } = req.body;

    if (!to || !patientName || !treatment) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Recipient phone number (to), patientName, and treatment are required.',
      });
    }

    const result = await smsRcsService.sendBookingConfirmation({
      clinicId,
      to,
      patientName,
      treatment,
      appointmentDate: appointmentDate || 'Upcoming Slot',
      appointmentTime: appointmentTime || '10:00 AM',
      clinicName: clinicName || 'St. James Dental Practice',
      channel: channel || 'sms',
    });

    res.status(200).json(result);
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    SafeLogger.error('[SMS Send Confirmation Error]:', err);
    res.status(500).json({ success: false, error: 'DispatchError', message: err.message });
  }
});

/**
 * POST /api/v1/sms/inbound
 * Webhook for inbound 2-way patient SMS/RCS responses
 * Protected: Cryptographic carrier signature (Telnyx Ed25519 or Twilio HMAC-SHA1),
 * persistent replay/idempotency guard, and trusted clinic routing.
 */
router.post('/inbound', validateCarrierSmsWebhookMiddleware, async (req: Request, res: Response) => {
  await runWithTelnyxIdempotency(req, res, async () => {
    try {
      const clinicCheck = resolveTrustedWebhookClinicContext(req);
      if (!clinicCheck.ok) {
        return {
          statusCode: clinicCheck.statusCode,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: clinicCheck.error, message: clinicCheck.message }),
        };
      }

      // Extract from Telnyx webhook payload structure or Twilio form/body payload
      const from =
        req.body?.data?.payload?.from?.phone_number ||
        (typeof req.body?.data?.payload?.from === 'string' ? req.body.data.payload.from : undefined) ||
        req.body?.From ||
        req.body?.from ||
        '+15550001234';

      const text =
        req.body?.data?.payload?.text ||
        req.body?.Body ||
        req.body?.text ||
        '';

      SafeLogger.info('SMS_INBOUND', `Received from ${SafeLogger.maskPhone(from)} (len=${String(text).length})`);

      const result = await tenantStorage.run(
        {
          clinicId: clinicCheck.clinicId,
          actorId: 'carrier_sms_webhook',
          ipAddress: req.ip || req.socket?.remoteAddress || '127.0.0.1',
        },
        () => smsRcsService.handleInboundText(String(from), String(text), clinicCheck.clinicId)
      );

      return {
        statusCode: 200,
        contentType: 'application/json',
        clinicId: clinicCheck.clinicId,
        body: JSON.stringify({
          success: true,
          clinicId: clinicCheck.clinicId,
          from,
          incomingText: text,
          response: result.reply,
          intent: result.intent,
          status: result.status,
        }),
      };
    } catch (err: any) {
      if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
        return {
          statusCode: 403,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: err.name, message: err.message }),
        };
      }
      SafeLogger.error('[SMS Inbound Webhook Error]:', err);
      return {
        statusCode: 500,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: err?.message || 'InternalError' }),
      };
    }
  });
});

/**
 * GET /api/v1/sms/consent/audit
 * Doctor & Compliance Audit view of all consented North American phone numbers
 * Protected: Staff/Doctor authentication required to prevent PII exposure
 */
router.get('/consent/audit', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  try {
    const clinicId = requireAuthorizedClinicId();
    const list = smsRcsService.getConsentAuditList(clinicId);
    res.status(200).json({
      success: true,
      totalConsents: list.length,
      activeConsents: list.filter((c) => c.status === 'active').length,
      consents: list,
    });
  } catch (err: any) {
    if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden') {
      return res.status(403).json({ success: false, error: err.name, message: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/sms/simulate-rcs
 * Provides the interactive RCS Card and 10DLC SMS payload for client preview
 */
router.post('/simulate-rcs', (req: Request, res: Response) => {
  const { patientName, treatment, appointmentDate, appointmentTime, clinicName } = req.body;

  const card = smsRcsService.buildRcsCard({
    to: '+15552345678',
    patientName: patientName || 'Sophia Martinez',
    treatment: treatment || 'Teeth Whitening (£395)',
    appointmentDate: appointmentDate || 'Friday, Sep 4',
    appointmentTime: appointmentTime || '3:00 PM',
    clinicName: clinicName || 'St. James Dental Practice',
  });

  const smsText = smsRcsService.buildSmsFallbackText({
    to: '+15552345678',
    patientName: patientName || 'Sophia Martinez',
    treatment: treatment || 'Teeth Whitening (£395)',
    appointmentDate: appointmentDate || 'Friday, Sep 4',
    appointmentTime: appointmentTime || '3:00 PM',
    clinicName: clinicName || 'St. James Dental Practice',
  });

  res.status(200).json({
    success: true,
    rcsCard: card,
    smsFallback: smsText,
  });
});

export default router;
