import Stripe from 'stripe';
import { JsonCollection } from '../storage/json-store.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';
import { SafeLogger } from '../../utils/safe-logger.js';
import { paymentReferenceStore, StripePaymentReferenceRecord } from './payment-reference.store.js';
import {
  getValidatedStripeClient,
  normalizeStripePaymentMethod,
  StripeIntegrationError,
  verifyStripeWebhookEvent,
} from './stripe-client.helper.js';
import { textToPayService } from './text-to-pay.service.js';
import { copayPaymentService } from './copay-payment.service.js';

const REPLAY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const STRIPE_WEBHOOK_SINGLE_INSTANCE_NOTE =
  'Single-instance deployment constraint: Stripe webhook idempotency uses an in-memory mutex (inFlightStripeEventIds) backed by encrypted local JSON persistence (data/stripe_webhook_events.json). Horizontal scaling requires migrating event replay state to Redis or PostgreSQL.';

export interface StripeProcessedEventRecord {
  id: string;
  eventType: string;
  outcomeSummary: string;
  createdAtMs: number;
  expiresAtMs: number;
}

const STRIPE_EVENT_PHI_CONFIG: PhiStorePathConfig<StripeProcessedEventRecord> = {
  storeName: 'stripe_webhook_events',
  getScope: (r) => r.id || 'stripe_event',
  paths: ['outcomeSummary'],
};

const processedStripeEventsStore = new JsonCollection<StripeProcessedEventRecord>('stripe_webhook_events', {
  maxItems: 5000,
  beforePersist: (item) => encryptRecordPaths(item, STRIPE_EVENT_PHI_CONFIG),
  afterLoad: (item) => decryptRecordPaths(item, STRIPE_EVENT_PHI_CONFIG).value,
});

const inFlightStripeEventIds = new Set<string>();

/**
 * Verifies and reconciles Stripe webhook events with fail-closed HMAC signature
 * checking (`STRIPE_WEBHOOK_SECRET`), opaque reference resolution (`pay_ref_*`),
 * and idempotent replay protection.
 *
 * Deployment constraint: single-instance Node runtime required for in-memory
 * `inFlightStripeEventIds` mutex + `data/stripe_webhook_events.json`.
 */
export class StripeWebhookService {
  private static instance: StripeWebhookService;

  private constructor() {}

  public static getInstance(): StripeWebhookService {
    if (!StripeWebhookService.instance) {
      StripeWebhookService.instance = new StripeWebhookService();
    }
    return StripeWebhookService.instance;
  }

  private pruneExpired(nowMs: number = Date.now()): void {
    for (const rec of processedStripeEventsStore.all()) {
      if (rec.expiresAtMs <= nowMs) {
        processedStripeEventsStore.delete(rec.id);
      }
    }
  }

  private async resolveChargeDetails(
    paymentIntentId?: string,
    stripeAccountId?: string
  ): Promise<{
    paymentMethod?: 'apple_pay' | 'google_pay' | 'credit_card' | 'link' | 'us_bank_account';
    receiptUrl?: string;
  }> {
    if (!paymentIntentId) return {};
    try {
      const stripe = await getValidatedStripeClient();
      const pi = await stripe.paymentIntents.retrieve(
        paymentIntentId,
        { expand: ['latest_charge'] },
        stripeAccountId ? { stripeAccount: stripeAccountId } : undefined
      );
      const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
      return {
        paymentMethod: normalizeStripePaymentMethod(
          charge?.payment_method_details?.type,
          charge?.payment_method_details?.card?.wallet?.type
        ),
        receiptUrl: charge?.receipt_url || undefined,
      };
    } catch {
      return {};
    }
  }

  private resolveReferenceRecord(params: {
    opaqueRef?: string;
    sessionId?: string;
    paymentIntentId?: string;
    eventAccount?: string;
  }): StripePaymentReferenceRecord | undefined {
    const byOpaque = paymentReferenceStore.resolveByOpaqueRef(params.opaqueRef);
    const refRecord =
      byOpaque ||
      paymentReferenceStore.findByStripeIds({
        stripeSessionId: params.sessionId,
        stripePaymentIntentId: params.paymentIntentId,
      });

    // Fail-closed Stripe Connect tenant isolation: verify event.account matches the clinic's recorded connected account
    if (refRecord?.stripeAccountId) {
      const incomingAccount = typeof params.eventAccount === 'string' ? params.eventAccount.trim() : '';
      if (!incomingAccount || incomingAccount !== refRecord.stripeAccountId) {
        throw new StripeIntegrationError(
          403,
          'StripeAccountTenantMismatch',
          'Stripe Connect webhook account does not match the payment reference tenant account.'
        );
      }
    }
    return refRecord;
  }

  public async processWebhookRequest(params: {
    rawBody: Buffer | string | undefined;
    signatureHeader: string | undefined;
    webhookSecretOverride?: string;
    skipRemoteChargeLookup?: boolean;
  }): Promise<{
    received: boolean;
    duplicate?: boolean;
    eventId: string;
    eventType: string;
    reconciled: {
      opaqueRef?: string;
      invoiceMatched: boolean;
      copayMatched: boolean;
      targetStatus?: string;
    };
  }> {
    if (
      !params.rawBody ||
      (typeof params.rawBody === 'string' && params.rawBody.length === 0) ||
      (Buffer.isBuffer(params.rawBody) && params.rawBody.length === 0)
    ) {
      throw new StripeIntegrationError(400, 'MissingRawBody', 'Raw webhook request payload is required.');
    }

    const event: Stripe.Event = verifyStripeWebhookEvent(
      params.rawBody,
      params.signatureHeader || '',
      params.webhookSecretOverride
    );

    const nowMs = Date.now();
    this.pruneExpired(nowMs);

    const existing = processedStripeEventsStore.get(event.id);
    if ((existing && existing.expiresAtMs > nowMs) || inFlightStripeEventIds.has(event.id)) {
      SafeLogger.info('StripeWebhookService', 'Ignored duplicate Stripe webhook event', {
        eventId: event.id,
        eventType: event.type,
      });
      return {
        received: true,
        duplicate: true,
        eventId: event.id,
        eventType: event.type,
        reconciled: {
          invoiceMatched: false,
          copayMatched: false,
        },
      };
    }

    inFlightStripeEventIds.add(event.id);
    try {
      let invoiceMatched = false;
      let copayMatched = false;
      let targetStatus: string | undefined;
      let opaqueRef: string | undefined;

      if (event.type === 'checkout.session.completed') {
        const session = event.data.object as Stripe.Checkout.Session;
        const metadata = session.metadata || {};
        const paymentIntentId =
          typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent?.id;
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          sessionId: session.id,
          paymentIntentId,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;

        const isPaidSession = session.payment_status === 'paid';
        const chargeDetails =
          isPaidSession && !params.skipRemoteChargeLookup
            ? await this.resolveChargeDetails(paymentIntentId, refRecord?.stripeAccountId)
            : {};

        const methodFallback = session.payment_method_types?.[0]
          ? normalizeStripePaymentMethod(session.payment_method_types[0], null)
          : 'credit_card';

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripeCheckoutCompleted({
            sessionId: session.id,
            paymentIntentId,
            paymentStatus: session.payment_status,
            paymentMethod: chargeDetails.paymentMethod || methodFallback,
            receiptUrl: chargeDetails.receiptUrl,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripeCheckoutCompleted({
            sessionId: session.id,
            paymentIntentId,
            paymentStatus: session.payment_status,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      } else if (event.type === 'checkout.session.async_payment_succeeded') {
        const session = event.data.object as Stripe.Checkout.Session;
        const metadata = session.metadata || {};
        const paymentIntentId =
          typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent?.id;
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          sessionId: session.id,
          paymentIntentId,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;

        const chargeDetails = params.skipRemoteChargeLookup
          ? {}
          : await this.resolveChargeDetails(paymentIntentId, refRecord?.stripeAccountId);

        const methodFallback = session.payment_method_types?.[0]
          ? normalizeStripePaymentMethod(session.payment_method_types[0], null)
          : 'us_bank_account';

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripeAsyncPaymentSucceeded({
            sessionId: session.id,
            paymentIntentId,
            paymentMethod: chargeDetails.paymentMethod || methodFallback,
            receiptUrl: chargeDetails.receiptUrl,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripeAsyncPaymentSucceeded({
            sessionId: session.id,
            paymentIntentId,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      } else if (event.type === 'checkout.session.async_payment_failed') {
        const session = event.data.object as Stripe.Checkout.Session;
        const metadata = session.metadata || {};
        const paymentIntentId =
          typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent?.id;
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          sessionId: session.id,
          paymentIntentId,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;
        const failureMessage = 'Delayed Checkout payment settlement failed.';

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripeAsyncPaymentFailed({
            sessionId: session.id,
            paymentIntentId,
            failureMessage,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripeAsyncPaymentFailed({
            sessionId: session.id,
            paymentIntentId,
            failureMessage,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      } else if (event.type === 'payment_intent.succeeded') {
        const pi = event.data.object as Stripe.PaymentIntent;
        const metadata = pi.metadata || {};
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          paymentIntentId: pi.id,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;

        const chargeDetails = params.skipRemoteChargeLookup
          ? {}
          : await this.resolveChargeDetails(pi.id, refRecord?.stripeAccountId);

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripePaymentIntentSucceeded({
            paymentIntentId: pi.id,
            paymentMethod: chargeDetails.paymentMethod,
            receiptUrl: chargeDetails.receiptUrl,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripePaymentIntentSucceeded({
            paymentIntentId: pi.id,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      } else if (event.type === 'payment_intent.payment_failed') {
        const pi = event.data.object as Stripe.PaymentIntent;
        const metadata = pi.metadata || {};
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          paymentIntentId: pi.id,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;
        const failureMessage = pi.last_payment_error?.message || 'Payment authorization failed';

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripePaymentFailed({
            paymentIntentId: pi.id,
            failureMessage,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripePaymentFailed({
            paymentIntentId: pi.id,
            failureMessage,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      } else if (event.type === 'payment_intent.canceled') {
        const pi = event.data.object as Stripe.PaymentIntent;
        const metadata = pi.metadata || {};
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          paymentIntentId: pi.id,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;
        const reason = pi.cancellation_reason || 'Payment intent canceled';

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripePaymentCancelled({
            paymentIntentId: pi.id,
            reason,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripePaymentCancelled({
            paymentIntentId: pi.id,
            reason,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      } else if (event.type === 'charge.refunded') {
        const charge = event.data.object as Stripe.Charge;
        const metadata = charge.metadata || {};
        const paymentIntentId =
          typeof charge.payment_intent === 'string'
            ? charge.payment_intent
            : charge.payment_intent?.id;
        const refRecord = this.resolveReferenceRecord({
          opaqueRef: metadata.opaque_ref,
          paymentIntentId,
          eventAccount: event.account,
        });
        opaqueRef = refRecord?.opaqueRef || metadata.opaque_ref;
        const refundAmountUsd =
          typeof charge.amount_refunded === 'number'
            ? Number((charge.amount_refunded / 100).toFixed(2))
            : undefined;
        const fullyRefunded = Boolean(charge.refunded);

        if (!refRecord || refRecord.invoiceId) {
          const invRes = textToPayService.reconcileStripeChargeRefunded({
            paymentIntentId,
            refundAmountUsd,
            fullyRefunded,
            clinicId: refRecord?.clinicId,
            invoiceId: refRecord?.invoiceId,
          });
          invoiceMatched = invRes.matched;
          if (invRes.invoice) targetStatus = invRes.invoice.status;
        }

        if (!refRecord || refRecord.transactionId) {
          const copayRes = copayPaymentService.reconcileStripeChargeRefunded({
            paymentIntentId,
            refundAmountUsd,
            fullyRefunded,
            clinicId: refRecord?.clinicId,
            transactionId: refRecord?.transactionId,
          });
          copayMatched = copayRes.matched;
          if (!targetStatus && copayRes.transaction) targetStatus = copayRes.transaction.status;
        }
      }

      processedStripeEventsStore.set({
        id: event.id,
        eventType: event.type,
        // Strictly opaque tokens and non-PHI outcome flags — never store patientId/invoiceId/transactionId
        outcomeSummary: JSON.stringify({ opaqueRef, invoiceMatched, copayMatched, targetStatus }),
        createdAtMs: nowMs,
        expiresAtMs: nowMs + REPLAY_TTL_MS,
      });
      processedStripeEventsStore.flushNow();

      SafeLogger.info('StripeWebhookService', 'Processed verified Stripe webhook event', {
        eventId: event.id,
        eventType: event.type,
        opaqueRef,
        invoiceMatched,
        copayMatched,
        targetStatus,
      });

      return {
        received: true,
        duplicate: false,
        eventId: event.id,
        eventType: event.type,
        reconciled: {
          opaqueRef,
          invoiceMatched,
          copayMatched,
          targetStatus,
        },
      };
    } finally {
      inFlightStripeEventIds.delete(event.id);
    }
  }
}

export const stripeWebhookService = StripeWebhookService.getInstance();
