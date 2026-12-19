import crypto from 'node:crypto';
import Stripe from 'stripe';
import { config as appConfig } from '../../config/env.js';
import { getRequestClinicId, requireAuthorizedClinicId } from '../../middleware/tenant.middleware.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { SafeLogger } from '../../utils/safe-logger.js';
import { SsrfGuard } from '../../utils/ssrf.guard.js';

export const DEFAULT_STRIPE_API_BASE_URL = 'https://api.stripe.com';

export class StripeIntegrationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'StripeIntegrationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const stripeClientCache = new Map<string, Stripe>();

export function isPaymentsSimulationMode(): boolean {
  return process.env.PAYMENTS_SIMULATION_MODE === 'true';
}

/**
 * Enforces strict clinic-level isolation inside HTTP requests and production,
 * while permitting internal non-HTTP dev CLI callers to target clinic-demo-sandbox.
 */
export function resolveBillingClinicScope(explicitClinicId?: string): string {
  const activeStoreClinic = getRequestClinicId();
  if (explicitClinicId?.trim() || activeStoreClinic?.trim() || process.env.NODE_ENV === 'production') {
    return requireAuthorizedClinicId(explicitClinicId);
  }
  return 'clinic-demo-sandbox';
}

export function getStripeSecretKey(): string {
  const envVal = process.env.STRIPE_SECRET_KEY;
  if (envVal !== undefined) return envVal.trim();
  return (appConfig.stripe?.secretKey || '').trim();
}

export function getStripeWebhookSecret(): string {
  const envVal = process.env.STRIPE_WEBHOOK_SECRET;
  if (envVal !== undefined) return envVal.trim();
  return (appConfig.stripe?.webhookSecret || '').trim();
}

export function getStripeApiBaseUrl(): string {
  const envVal = process.env.STRIPE_API_BASE_URL;
  const raw = envVal !== undefined ? envVal : appConfig.stripe?.apiBaseUrl || DEFAULT_STRIPE_API_BASE_URL;
  return raw.trim().replace(/\/+$/, '') || DEFAULT_STRIPE_API_BASE_URL;
}

export function isLiveStripeConnectAccountId(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!/^acct_[A-Za-z0-9]{8,}$/.test(trimmed)) return false;
  // Ignore synthetic seed placeholders such as acct_1NvDentalEnamelDemo
  if (/demo|mock|placeholder|example/i.test(trimmed)) return false;
  return true;
}

/**
 * Resolves per-clinic Stripe Connect account ID (`acct_*`) or isolated per-clinic Stripe secret key
 * from the encrypted ClinicProfileService registry so clinic funds are never commingled.
 */
export function resolveClinicStripeRouting(clinicId?: string): {
  stripeAccountId?: string;
  stripeSecretKeyOverride?: string;
} {
  const effectiveClinicId = clinicId?.trim() || getRequestClinicId()?.trim();
  if (!effectiveClinicId) return {};
  const profile = clinicProfileService.getClinicById(effectiveClinicId);
  if (!profile?.billing) return {};

  const stripeAccountId = isLiveStripeConnectAccountId(profile.billing.stripeAccountId)
    ? profile.billing.stripeAccountId.trim()
    : undefined;
  const rawSecret = profile.billing.stripeSecretKey?.trim();
  const stripeSecretKeyOverride =
    rawSecret && /^(sk|rk)_(live|test)_/i.test(rawSecret) ? rawSecret : undefined;

  return { stripeAccountId, stripeSecretKeyOverride };
}

export async function getValidatedStripeClient(secretKeyOverride?: string): Promise<Stripe> {
  const baseUrl = getStripeApiBaseUrl();
  await SsrfGuard.validateUrl(baseUrl);

  const secretKey = (secretKeyOverride || getStripeSecretKey()).trim();
  if (!secretKey) {
    throw new StripeIntegrationError(
      503,
      'StripeNotConfigured',
      'STRIPE_SECRET_KEY is not configured and PAYMENTS_SIMULATION_MODE is false.'
    );
  }

  const cacheKey = crypto.createHash('sha256').update(`${secretKey}|${baseUrl}`).digest('hex');
  const existing = stripeClientCache.get(cacheKey);
  if (existing) return existing;

  const parsed = new URL(baseUrl);
  const clientOptions: Stripe.StripeConfig = {};
  if (baseUrl !== DEFAULT_STRIPE_API_BASE_URL) {
    clientOptions.host = parsed.hostname;
    clientOptions.protocol = parsed.protocol === 'http:' ? 'http' : 'https';
    if (parsed.port) {
      clientOptions.port = Number(parsed.port);
    }
  }

  const client = new Stripe(secretKey, clientOptions);
  stripeClientCache.set(cacheKey, client);
  return client;
}

export function verifyStripeWebhookEvent(
  rawBody: Buffer | string,
  signatureHeader: string,
  secretOverride?: string
): Stripe.Event {
  const webhookSecret = (secretOverride !== undefined ? secretOverride : getStripeWebhookSecret()).trim();
  if (!webhookSecret) {
    throw new StripeIntegrationError(
      503,
      'StripeWebhookSecretMissing',
      'STRIPE_WEBHOOK_SECRET is not configured for webhook signature verification.'
    );
  }
  if (!signatureHeader || !signatureHeader.trim()) {
    throw new StripeIntegrationError(400, 'MissingStripeSignature', 'Stripe-Signature header is required.');
  }

  try {
    return Stripe.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret);
  } catch (err: any) {
    throw new StripeIntegrationError(
      400,
      'InvalidStripeSignature',
      `Stripe webhook signature verification failed: ${err?.message || 'Invalid signature'}`
    );
  }
}

export function sanitizeRedirectUrl(candidate: string | undefined, fallback: string): string {
  if (!candidate || typeof candidate !== 'string') return fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Ignore invalid URL
  }
  return fallback;
}

export function mapStripeError(err: any, operation: string): StripeIntegrationError {
  if (err instanceof StripeIntegrationError) return err;
  const status = typeof err?.statusCode === 'number' ? err.statusCode : 502;
  const code = typeof err?.code === 'string' ? err.code : 'StripeApiError';
  SafeLogger.warn('StripeBilling', `Stripe ${operation} failed (${status})`, { code, message: err?.message });
  return new StripeIntegrationError(status, code, err?.message || `Stripe ${operation} failed.`);
}

export function normalizeStripePaymentMethod(
  methodType?: string | null,
  walletType?: string | null
): 'apple_pay' | 'google_pay' | 'credit_card' | 'link' | 'us_bank_account' {
  if (walletType === 'apple_pay') return 'apple_pay';
  if (walletType === 'google_pay') return 'google_pay';
  if (methodType === 'link') return 'link';
  if (methodType === 'us_bank_account') return 'us_bank_account';
  return 'credit_card';
}

export const GENERIC_STRIPE_LINE_ITEM_NAME = 'Dental Practice Payment';

export async function createStripeCheckoutSession(params: {
  amountUsd: number;
  opaqueRef: string;
  clinicId?: string;
  stripeAccountId?: string;
  captureMethod?: 'automatic' | 'manual';
  successUrl?: string;
  cancelUrl?: string;
}): Promise<{
  sessionId: string;
  url: string;
  paymentIntentId?: string;
  stripeAccountId?: string;
  paymentStatus: string;
  paymentMethodTypes: string[];
}> {
  const amountCents = Math.round(Number(params.amountUsd) * 100);
  if (!Number.isFinite(amountCents) || amountCents < 50) {
    throw new StripeIntegrationError(400, 'InvalidAmount', 'Stripe Checkout amount must be at least $0.50 USD.');
  }

  const opaqueRef = typeof params.opaqueRef === 'string' ? params.opaqueRef.trim() : '';
  if (!/^pay_ref_[a-f0-9]{16,64}$/i.test(opaqueRef)) {
    throw new StripeIntegrationError(
      400,
      'InvalidPaymentReference',
      'A cryptographically random pay_ref_* opaque reference is required for Stripe Checkout.'
    );
  }

  const appOrigin = (process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
  const successUrl = sanitizeRedirectUrl(
    params.successUrl,
    `${appOrigin}/billing/success?session_id={CHECKOUT_SESSION_ID}`
  );
  const cancelUrl = sanitizeRedirectUrl(params.cancelUrl, `${appOrigin}/billing/cancel`);

  // Strictly opaque metadata only — ZERO patientId, invoiceId, transactionId, clinicId,
  // descriptions, customer fields, or clinical line items may ever leave EnamelSoft to Stripe.
  const metadata: Record<string, string> = {
    opaque_ref: opaqueRef,
  };

  const clinicRouting = resolveClinicStripeRouting(params.clinicId);
  const effectiveConnectAccount =
    (isLiveStripeConnectAccountId(params.stripeAccountId) ? params.stripeAccountId.trim() : undefined) ||
    clinicRouting.stripeAccountId;
  const stripe = await getValidatedStripeClient(clinicRouting.stripeSecretKeyOverride);
  const requestOptions: Stripe.RequestOptions | undefined = effectiveConnectAccount
    ? { stripeAccount: effectiveConnectAccount }
    : undefined;

  try {
    // Omitting fixed payment_method_types enables Stripe dynamic Checkout payment methods
    // (Cards, Apple Pay, Google Pay, Link, etc. configured on the merchant account).
    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        line_items: [
          {
            price_data: {
              currency: 'usd',
              unit_amount: amountCents,
              product_data: {
                name: GENERIC_STRIPE_LINE_ITEM_NAME,
              },
            },
            quantity: 1,
          },
        ],
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata,
        payment_intent_data: {
          metadata,
          ...(params.captureMethod === 'manual' ? { capture_method: 'manual' } : {}),
        },
      },
      requestOptions
    );

    const piId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id;

    return {
      sessionId: session.id,
      url: session.url || '',
      paymentIntentId: piId,
      stripeAccountId: effectiveConnectAccount,
      paymentStatus: session.payment_status || 'unpaid',
      paymentMethodTypes: Array.isArray(session.payment_method_types) ? session.payment_method_types : ['card'],
    };
  } catch (err: any) {
    throw mapStripeError(err, 'checkout.sessions.create');
  }
}

export async function createStripePaymentIntent(params: {
  amountUsd: number;
  opaqueRef: string;
  clinicId?: string;
  stripeAccountId?: string;
  captureMethod?: 'automatic' | 'manual';
  paymentMethodId?: string;
}): Promise<{
  paymentIntentId: string;
  stripeAccountId?: string;
  status: string;
  clientSecret?: string | null;
}> {
  const amountCents = Math.round(Number(params.amountUsd) * 100);
  if (!Number.isFinite(amountCents) || amountCents < 50) {
    throw new StripeIntegrationError(400, 'InvalidAmount', 'Stripe PaymentIntent amount must be at least $0.50 USD.');
  }

  const opaqueRef = typeof params.opaqueRef === 'string' ? params.opaqueRef.trim() : '';
  if (!/^pay_ref_[a-f0-9]{16,64}$/i.test(opaqueRef)) {
    throw new StripeIntegrationError(
      400,
      'InvalidPaymentReference',
      'A cryptographically random pay_ref_* opaque reference is required for Stripe PaymentIntents.'
    );
  }

  // Strictly opaque metadata only — ZERO patientId, transactionId, invoiceId, customer, or description.
  const metadata: Record<string, string> = {
    opaque_ref: opaqueRef,
  };

  const clinicRouting = resolveClinicStripeRouting(params.clinicId);
  const effectiveConnectAccount =
    (isLiveStripeConnectAccountId(params.stripeAccountId) ? params.stripeAccountId.trim() : undefined) ||
    clinicRouting.stripeAccountId;
  const stripe = await getValidatedStripeClient(clinicRouting.stripeSecretKeyOverride);
  const requestOptions: Stripe.RequestOptions | undefined = effectiveConnectAccount
    ? { stripeAccount: effectiveConnectAccount }
    : undefined;

  try {
    const createParams: Stripe.PaymentIntentCreateParams = {
      amount: amountCents,
      currency: 'usd',
      capture_method: params.captureMethod || 'manual',
      metadata,
    };

    const hasRealPm = Boolean(params.paymentMethodId && !params.paymentMethodId.includes('_mock'));
    if (hasRealPm) {
      createParams.payment_method = params.paymentMethodId;
      createParams.confirm = true;
      createParams.automatic_payment_methods = { enabled: true, allow_redirects: 'never' };
    } else {
      createParams.automatic_payment_methods = { enabled: true };
    }

    const pi = await stripe.paymentIntents.create(createParams, requestOptions);
    return {
      paymentIntentId: pi.id,
      stripeAccountId: effectiveConnectAccount,
      status: pi.status,
      clientSecret: pi.client_secret,
    };
  } catch (err: any) {
    throw mapStripeError(err, 'paymentIntents.create');
  }
}
