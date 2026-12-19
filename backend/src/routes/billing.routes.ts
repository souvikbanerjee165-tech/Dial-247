import { Router, Request, Response } from 'express';
import {
  requirePatientOwnerOrStaff,
  requireStaffOrDoctorAuth,
} from '../middleware/auth.middleware.js';
import {
  getStripeApiBaseUrl,
  getStripeSecretKey,
  getStripeWebhookSecret,
  isPaymentsSimulationMode,
  StripeIntegrationError,
} from '../services/billing/stripe-client.helper.js';
import {
  STRIPE_WEBHOOK_SINGLE_INSTANCE_NOTE,
  stripeWebhookService,
} from '../services/billing/stripe-webhook.service.js';
import { textToPayService } from '../services/billing/text-to-pay.service.js';
import { copayPaymentService } from '../services/billing/copay-payment.service.js';

const router = Router();

function handleBillingError(res: Response, err: any) {
  if (err?.name === 'TenantContextRequired' || err?.name === 'CrossTenantForbidden' || String(err?.message || '').startsWith('TenantContextRequired')) {
    return res.status(403).json({ success: false, error: 'TenantForbidden', message: err.message });
  }
  if (err instanceof StripeIntegrationError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.code,
      message: err.message,
    });
  }
  return res.status(500).json({
    success: false,
    error: err?.name || 'BillingError',
    message: err?.message || 'Billing operation failed.',
  });
}

/**
 * POST /api/v1/billing/stripe/webhook
 * Raw-body Stripe webhook signature verification + idempotent invoice/copay reconciliation.
 *
 * Security & Deployment Guarantees:
 * - Fail-closed HMAC verification via STRIPE_WEBHOOK_SECRET (returns 503 if unset, 400 on invalid signature).
 * - Resolves internal records strictly via opaque `pay_ref_*` tokens mapped inside AES-256-GCM storage.
 * - Single-instance constraint: replay locking uses an in-memory mutex + encrypted JSON persistence;
 *   multi-instance deployments must swap replay locking to Redis/PostgreSQL before scaling horizontally.
 */
router.post('/stripe/webhook', async (req: Request, res: Response) => {
  try {
    const rawBody = (req as any).rawBody as Buffer | string | undefined;
    const sigHeader = req.headers['stripe-signature'];
    const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

    const result = await stripeWebhookService.processWebhookRequest({
      rawBody,
      signatureHeader: signature,
    });

    res.status(200).json(result);
  } catch (err: any) {
    if (err instanceof StripeIntegrationError) {
      return res.status(err.statusCode).json({
        received: false,
        error: err.code,
        message: err.message,
      });
    }
    return res.status(400).json({
      received: false,
      error: 'WebhookError',
      message: err?.message || 'Stripe webhook processing failed.',
    });
  }
});

/**
 * GET /api/v1/billing/capabilities
 * Returns non-secret Stripe configuration capability status.
 */
router.get('/capabilities', requireStaffOrDoctorAuth, (_req: Request, res: Response) => {
  const secretKey = getStripeSecretKey();
  const webhookSecret = getStripeWebhookSecret();
  const mode = isPaymentsSimulationMode()
    ? 'simulation'
    : secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_')
    ? 'live'
    : secretKey.startsWith('sk_test_') || secretKey.startsWith('rk_test_')
    ? 'test'
    : 'unconfigured';

  res.status(200).json({
    success: true,
    provider: 'stripe',
    mode,
    secretKeyConfigured: Boolean(secretKey),
    webhookSecretConfigured: Boolean(webhookSecret),
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    apiBaseUrl: getStripeApiBaseUrl(),
    simulationMode: isPaymentsSimulationMode(),
    replayProtection: {
      mode: 'single_instance_mutex_and_encrypted_json',
      singleInstanceRequired: true,
      note: STRIPE_WEBHOOK_SINGLE_INSTANCE_NOTE,
    },
    supportedWebhookEvents: [
      'checkout.session.completed',
      'checkout.session.async_payment_succeeded',
      'checkout.session.async_payment_failed',
      'payment_intent.succeeded',
      'payment_intent.payment_failed',
      'payment_intent.canceled',
      'charge.refunded',
    ],
  });
});

/**
 * POST /api/v1/billing/checkout-sessions
 * Creates a live Stripe Checkout Session for Text-to-Pay invoice or Copay collection.
 */
router.post('/checkout-sessions', requirePatientOwnerOrStaff, async (req: Request, res: Response) => {
  try {
    const {
      invoiceId,
      patientId,
      patientName,
      patientPhone,
      amountDue,
      description,
      insurancePayer,
      flow,
      treatmentName,
      captureMethod,
      successUrl,
      cancelUrl,
    } = req.body || {};

    if (flow === 'copay_collection' || treatmentName) {
      if (!patientId || amountDue === undefined) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: 'patientId and amountDue are required for copay checkout.',
        });
      }
      const transaction = await copayPaymentService.preAuthorizeCopay({
        patientId: String(patientId),
        treatmentName: String(treatmentName || description || 'Dental Care Copay'),
        amount: Number(amountDue),
        captureMethod: captureMethod === 'automatic' ? 'automatic' : 'manual',
        createCheckoutSession: true,
        successUrl,
        cancelUrl,
      });
      return res.status(201).json({
        success: true,
        flow: 'copay_collection',
        transaction,
        checkoutUrl: transaction.checkoutUrl,
        sessionId: transaction.stripeSessionId,
      });
    }

    if (invoiceId) {
      const invoice = await textToPayService.createCheckoutSessionForInvoice(String(invoiceId), undefined, {
        successUrl,
        cancelUrl,
      });
      return res.status(200).json({
        success: true,
        flow: 'text_to_pay',
        invoice,
        checkoutUrl: invoice.paymentLink,
        sessionId: invoice.stripeSessionId,
      });
    }

    if (!patientId || !patientName || !patientPhone || amountDue === undefined || !description) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'invoiceId OR (patientId, patientName, patientPhone, amountDue, description) is required.',
      });
    }

    const invoice = await textToPayService.createAndSendInvoice({
      patientId: String(patientId),
      patientName: String(patientName),
      patientPhone: String(patientPhone),
      amountDue: Number(amountDue),
      description: String(description),
      insurancePayer,
      successUrl,
      cancelUrl,
    });

    return res.status(201).json({
      success: true,
      flow: 'text_to_pay',
      invoice,
      checkoutUrl: invoice.paymentLink,
      sessionId: invoice.stripeSessionId,
    });
  } catch (err: any) {
    return handleBillingError(res, err);
  }
});

/**
 * GET /api/v1/billing/invoices
 */
router.get('/invoices', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const invoices = textToPayService.getInvoices(status);
    res.status(200).json({ success: true, count: invoices.length, invoices });
  } catch (err: any) {
    return handleBillingError(res, err);
  }
});

/**
 * POST /api/v1/billing/invoices/:invoiceId/sync
 */
router.post('/invoices/:invoiceId/sync', requirePatientOwnerOrStaff, async (req: Request, res: Response) => {
  try {
    const result = await textToPayService.syncInvoicePaymentStatus(String(req.params.invoiceId));
    res.status(200).json(result);
  } catch (err: any) {
    return handleBillingError(res, err);
  }
});

/**
 * POST /api/v1/billing/copay/authorize
 */
router.post('/copay/authorize', requirePatientOwnerOrStaff, async (req: Request, res: Response) => {
  try {
    const { patientId, treatmentName, amount, cardId, captureMethod, createCheckoutSession, successUrl, cancelUrl } =
      req.body || {};
    if (!patientId || !amount) {
      return res.status(400).json({ success: false, error: 'ValidationError', message: 'patientId and amount are required.' });
    }
    const transaction = await copayPaymentService.preAuthorizeCopay({
      patientId: String(patientId),
      treatmentName: String(treatmentName || 'Dental Care Copay'),
      amount: Number(amount),
      cardId,
      captureMethod,
      createCheckoutSession,
      successUrl,
      cancelUrl,
    });
    res.status(200).json({
      success: true,
      transaction,
    });
  } catch (err: any) {
    return handleBillingError(res, err);
  }
});

export default router;
