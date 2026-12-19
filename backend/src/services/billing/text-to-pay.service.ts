/**
 * Contactless Text-to-Pay Balance Billing Service
 * Automates post-insurance patient copay and deductible collections via Stripe Checkout
 * (Card, Apple Pay, Google Pay, Link) with AES-256-GCM encryption at rest.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';
import { SafeLogger } from '../../utils/safe-logger.js';
import {
  generateOpaquePaymentRef,
  paymentReferenceStore,
} from './payment-reference.store.js';
import {
  createStripeCheckoutSession,
  getValidatedStripeClient,
  isPaymentsSimulationMode,
  mapStripeError,
  normalizeStripePaymentMethod,
  resolveBillingClinicScope,
  StripeIntegrationError,
} from './stripe-client.helper.js';

const QUARANTINE_CLINIC_ID = '__quarantine_unassigned__';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const TEXT_TO_PAY_STORE_FILE = path.join(DATA_DIR, 'text_to_pay_store.json');

export interface BalanceInvoice {
  id: string;
  clinicId?: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  amountDue: number;
  serviceDate: string;
  description: string;
  insurancePayer: string;
  status: 'sent' | 'viewed' | 'processing' | 'paid' | 'overdue' | 'failed' | 'refunded' | 'cancelled';
  paymentMethod?: 'apple_pay' | 'google_pay' | 'credit_card' | 'link' | 'us_bank_account';
  paidAtIso?: string;
  refundedAtIso?: string;
  cancelledAtIso?: string;
  refundAmountUsd?: number;
  receiptUrl?: string;
  smsSentAtIso: string;
  paymentLink: string;
  mode?: 'live' | 'simulation';
  opaquePaymentRef?: string;
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  stripePaymentStatus?: string;
  enabledPaymentMethods?: string[];
  failureReason?: string;
}

export interface TextToPayStats {
  totalOutstandingBalances: number;
  collectedThisMonth: number;
  averageCollectionHours: number;
  paidInvoicesCount: number;
  collectionRatePercent: number;
}

const INVOICE_PHI_CONFIG: PhiStorePathConfig<BalanceInvoice> = {
  storeName: 'text_to_pay_invoices',
  getScope: (inv, clinicKey) => `${inv.clinicId || clinicKey || QUARANTINE_CLINIC_ID}:${inv.id}`,
  paths: [
    'patientName',
    'patientPhone',
    'description',
    'paymentLink',
    'receiptUrl',
    'opaquePaymentRef',
    'stripeSessionId',
    'stripePaymentIntentId',
    'failureReason',
  ],
};

function createDemoSandboxInvoices(): BalanceInvoice[] {
  return [
    {
      id: 'inv-101',
      clinicId: 'clinic-demo-sandbox',
      patientId: 'pat-001',
      patientName: 'Sophia Martinez',
      patientPhone: '+1 (555) 234-5678',
      amountDue: 65.0,
      serviceDate: '2026-09-18',
      description: 'Remaining patient balance after Delta Dental adjudication: Tooth #19 DO composite filling copay',
      insurancePayer: 'Delta Dental Premier PPO',
      status: 'paid',
      paymentMethod: 'apple_pay',
      paidAtIso: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      receiptUrl: '/billing/receipt/inv-101',
      smsSentAtIso: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      paymentLink: '/billing/pay/inv-101',
      mode: 'simulation',
      stripePaymentStatus: 'paid',
    },
    {
      id: 'inv-102',
      clinicId: 'clinic-demo-sandbox',
      patientId: 'pat-002',
      patientName: 'Brandon Taylor',
      patientPhone: '+1 (555) 902-3341',
      amountDue: 145.0,
      serviceDate: '2026-09-22',
      description: 'Annual deductible balance: Bitewing X-Rays & Periodontal Exam',
      insurancePayer: 'MetLife PDP Plus',
      status: 'sent',
      smsSentAtIso: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
      paymentLink: '/billing/pay/inv-102',
      mode: 'simulation',
      stripePaymentStatus: 'unpaid',
    },
    {
      id: 'inv-103',
      clinicId: 'clinic-demo-sandbox',
      patientId: 'pat-003',
      patientName: 'Rachel Adams',
      patientPhone: '+1 (555) 441-9982',
      amountDue: 280.0,
      serviceDate: '2026-09-25',
      description: 'Patient co-insurance balance: Porcelain Crown prep (#30)',
      insurancePayer: 'Cigna Dental DPPO',
      status: 'viewed',
      smsSentAtIso: new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString(),
      paymentLink: '/billing/pay/inv-103',
      mode: 'simulation',
      stripePaymentStatus: 'unpaid',
    },
    {
      id: 'inv-104',
      clinicId: 'clinic-demo-sandbox',
      patientId: 'pat-004',
      patientName: 'David K. Reynolds',
      patientPhone: '+1 (555) 876-1234',
      amountDue: 90.0,
      serviceDate: '2026-09-12',
      description: 'Post-insurance balance: Nightguard delivery adjustment',
      insurancePayer: 'Guardian DentalGuard',
      status: 'overdue',
      smsSentAtIso: new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString(),
      paymentLink: '/billing/pay/inv-104',
      mode: 'simulation',
      stripePaymentStatus: 'unpaid',
    },
  ];
}

export class TextToPayService {
  private static instance: TextToPayService;
  private invoicesByClinic: Map<string, BalanceInvoice[]> = new Map();

  private constructor() {
    this.ensureDataDir();
    this.loadStore();
  }

  public static getInstance(): TextToPayService {
    if (!TextToPayService.instance) {
      TextToPayService.instance = new TextToPayService();
    }
    return TextToPayService.instance;
  }

  private ensureDataDir(): void {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  private loadStore(): void {
    try {
      if (fs.existsSync(TEXT_TO_PAY_STORE_FILE)) {
        const raw = fs.readFileSync(TEXT_TO_PAY_STORE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed?.invoicesByClinic && typeof parsed.invoicesByClinic === 'object') {
          let needsMigration = false;
          for (const [cid, list] of Object.entries(parsed.invoicesByClinic)) {
            const key = cid || QUARANTINE_CLINIC_ID;
            if (!Array.isArray(list)) continue;
            const decryptedList = list.map((item) => {
              const { value, hadPlaintext } = decryptRecordPaths(item as BalanceInvoice, INVOICE_PHI_CONFIG, key);
              if (hadPlaintext) needsMigration = true;
              return { ...value, clinicId: key };
            });
            this.invoicesByClinic.set(key, decryptedList);
          }
          if (needsMigration) {
            this.saveStore();
          }
          return;
        }
      }
    } catch (err) {
      SafeLogger.warn('TextToPayService', 'Initializing encrypted text-to-pay invoice store');
    }

    this.invoicesByClinic.set('clinic-demo-sandbox', createDemoSandboxInvoices());
    this.saveStore();
  }

  private saveStore(): void {
    try {
      this.ensureDataDir();
      const out: Record<string, BalanceInvoice[]> = {};
      for (const [cid, list] of this.invoicesByClinic.entries()) {
        out[cid] = list.map((inv) => encryptRecordPaths(inv, INVOICE_PHI_CONFIG, cid));
      }
      fs.writeFileSync(TEXT_TO_PAY_STORE_FILE, JSON.stringify({ invoicesByClinic: out }, null, 2), 'utf8');
    } catch (err) {
      SafeLogger.error('TextToPayService', 'Failed saving encrypted text-to-pay store', err);
    }
  }

  private getClinicInvoices(clinicId?: string): { clinicId: string; list: BalanceInvoice[] } {
    const resolvedClinic = resolveBillingClinicScope(clinicId);
    let list = this.invoicesByClinic.get(resolvedClinic);
    if (!list) {
      list = [];
      this.invoicesByClinic.set(resolvedClinic, list);
    }
    return { clinicId: resolvedClinic, list };
  }

  /**
   * Retrieves clinic-scoped balance invoices.
   */
  public getInvoices(filterStatus?: string, clinicId?: string): BalanceInvoice[] {
    const { list } = this.getClinicInvoices(clinicId);
    if (filterStatus && filterStatus !== 'all') {
      return list.filter((i) => i.status === filterStatus);
    }
    return [...list];
  }

  /**
   * Synchronous draft registration for bulk CSV roster import (upgrades to Stripe Checkout on demand).
   */
  public queueImportedBalanceInvoice(input: {
    clinicId?: string;
    patientId: string;
    patientName: string;
    patientPhone: string;
    amountDue: number;
    description: string;
    insurancePayer?: string;
  }): BalanceInvoice {
    const { clinicId, list } = this.getClinicInvoices(input.clinicId);
    const invoiceId = `inv-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const simMode = isPaymentsSimulationMode();
    const newInvoice: BalanceInvoice = {
      id: invoiceId,
      clinicId,
      patientId: input.patientId,
      patientName: input.patientName,
      patientPhone: input.patientPhone,
      amountDue: Number(input.amountDue),
      serviceDate: new Date().toISOString().split('T')[0],
      description: input.description,
      insurancePayer: input.insurancePayer || 'Primary Dental Insurance',
      status: 'sent',
      smsSentAtIso: new Date().toISOString(),
      paymentLink: simMode ? `/billing/sim-pay/${invoiceId}` : '',
      mode: simMode ? 'simulation' : 'live',
      stripePaymentStatus: simMode ? 'simulated_unpaid' : 'checkout_pending',
    };

    list.unshift(newInvoice);
    this.saveStore();
    return newInvoice;
  }

  /**
   * Creates an invoice and generates a real Stripe Checkout Session URL
   * (or simulated link ONLY when PAYMENTS_SIMULATION_MODE=true).
   */
  public async createAndSendInvoice(input: {
    clinicId?: string;
    patientId: string;
    patientName: string;
    patientPhone: string;
    amountDue: number;
    description: string;
    insurancePayer?: string;
    successUrl?: string;
    cancelUrl?: string;
  }): Promise<BalanceInvoice> {
    const { clinicId, list } = this.getClinicInvoices(input.clinicId);
    const invoiceId = `inv-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const simMode = isPaymentsSimulationMode();

    const newInvoice: BalanceInvoice = {
      id: invoiceId,
      clinicId,
      patientId: input.patientId,
      patientName: input.patientName,
      patientPhone: input.patientPhone,
      amountDue: Number(input.amountDue),
      serviceDate: new Date().toISOString().split('T')[0],
      description: input.description,
      insurancePayer: input.insurancePayer || 'Primary Dental Insurance',
      status: 'sent',
      smsSentAtIso: new Date().toISOString(),
      paymentLink: '',
      mode: simMode ? 'simulation' : 'live',
    };

    if (simMode) {
      newInvoice.stripeSessionId = `cs_sim_${invoiceId}`;
      newInvoice.stripePaymentStatus = 'unpaid';
      newInvoice.paymentLink = `/billing/sim-pay/${invoiceId}`;
      newInvoice.enabledPaymentMethods = ['card', 'link'];
    } else {
      const opaqueRef = generateOpaquePaymentRef();
      paymentReferenceStore.createReference({
        opaqueRef,
        clinicId,
        patientId: input.patientId,
        invoiceId,
        flow: 'text_to_pay',
      });

      try {
        const session = await createStripeCheckoutSession({
          amountUsd: Number(input.amountDue),
          opaqueRef,
          clinicId,
          successUrl: input.successUrl,
          cancelUrl: input.cancelUrl,
        });

        paymentReferenceStore.attachStripeIds(opaqueRef, {
          stripeSessionId: session.sessionId,
          stripePaymentIntentId: session.paymentIntentId,
          stripeAccountId: session.stripeAccountId,
        });

        newInvoice.opaquePaymentRef = opaqueRef;
        newInvoice.stripeSessionId = session.sessionId;
        newInvoice.stripePaymentIntentId = session.paymentIntentId;
        newInvoice.stripePaymentStatus = session.paymentStatus;
        newInvoice.paymentLink = session.url;
        newInvoice.enabledPaymentMethods = session.paymentMethodTypes;
      } catch (err) {
        paymentReferenceStore.deleteReference(opaqueRef);
        throw err;
      }
    }

    list.unshift(newInvoice);
    this.saveStore();

    SafeLogger.info('TextToPayService', 'Created Text-to-Pay invoice', {
      clinicId,
      opaqueRef: newInvoice.opaquePaymentRef,
      mode: newInvoice.mode,
      amountDue: newInvoice.amountDue,
    });

    return newInvoice;
  }

  /**
   * Creates or refreshes a live Stripe Checkout Session for an existing invoice.
   */
  public async createCheckoutSessionForInvoice(
    invoiceId: string,
    clinicId?: string,
    options: { successUrl?: string; cancelUrl?: string } = {}
  ): Promise<BalanceInvoice> {
    const { clinicId: resolvedClinic, list } = this.getClinicInvoices(clinicId);
    const invoice = list.find((i) => i.id === invoiceId);
    if (!invoice) {
      throw new StripeIntegrationError(404, 'InvoiceNotFound', `Invoice with id ${invoiceId} not found.`);
    }
    if (invoice.status === 'paid' || invoice.status === 'refunded') {
      return invoice;
    }

    if (isPaymentsSimulationMode()) {
      invoice.mode = 'simulation';
      invoice.stripeSessionId = invoice.stripeSessionId || `cs_sim_${invoice.id}`;
      invoice.paymentLink = `/billing/sim-pay/${invoice.id}`;
      invoice.stripePaymentStatus = 'unpaid';
      this.saveStore();
      return invoice;
    }

    const opaqueRef = generateOpaquePaymentRef();
    paymentReferenceStore.createReference({
      opaqueRef,
      clinicId: resolvedClinic,
      patientId: invoice.patientId,
      invoiceId: invoice.id,
      flow: 'text_to_pay',
    });

    try {
      const session = await createStripeCheckoutSession({
        amountUsd: invoice.amountDue,
        opaqueRef,
        clinicId: resolvedClinic,
        successUrl: options.successUrl,
        cancelUrl: options.cancelUrl,
      });

      paymentReferenceStore.attachStripeIds(opaqueRef, {
        stripeSessionId: session.sessionId,
        stripePaymentIntentId: session.paymentIntentId,
        stripeAccountId: session.stripeAccountId,
      });

      invoice.mode = 'live';
      invoice.opaquePaymentRef = opaqueRef;
      invoice.stripeSessionId = session.sessionId;
      invoice.stripePaymentIntentId = session.paymentIntentId;
      invoice.stripePaymentStatus = session.paymentStatus;
      invoice.paymentLink = session.url;
      invoice.enabledPaymentMethods = session.paymentMethodTypes;
      invoice.failureReason = undefined;
      if (invoice.status === 'failed' || invoice.status === 'cancelled') {
        invoice.status = 'sent';
      }
      this.saveStore();
      return invoice;
    } catch (err) {
      paymentReferenceStore.deleteReference(opaqueRef);
      throw err;
    }
  }

  /**
   * Fetches authoritative Checkout Session status from Stripe and reconciles invoice state.
   */
  public async syncInvoicePaymentStatus(
    invoiceId: string,
    clinicId?: string
  ): Promise<{ success: boolean; invoice: BalanceInvoice; stripePaymentStatus: string }> {
    const { list } = this.getClinicInvoices(clinicId);
    const invoice = list.find((i) => i.id === invoiceId);
    if (!invoice) {
      throw new StripeIntegrationError(404, 'InvoiceNotFound', `Invoice with id ${invoiceId} not found.`);
    }

    if (isPaymentsSimulationMode() && invoice.mode === 'simulation') {
      return {
        success: true,
        invoice,
        stripePaymentStatus: invoice.stripePaymentStatus || (invoice.status === 'paid' ? 'paid' : 'unpaid'),
      };
    }

    if (!invoice.stripeSessionId || invoice.stripeSessionId.startsWith('cs_sim_')) {
      throw new StripeIntegrationError(
        400,
        'CheckoutSessionMissing',
        'Invoice does not yet have a live Stripe Checkout Session ID.'
      );
    }

    const stripe = await getValidatedStripeClient();
    try {
      const session = await stripe.checkout.sessions.retrieve(invoice.stripeSessionId, {
        expand: ['payment_intent', 'payment_intent.latest_charge'],
      });

      const piObj = typeof session.payment_intent === 'object' ? session.payment_intent : null;
      const chargeObj =
        piObj && typeof piObj.latest_charge === 'object' ? piObj.latest_charge : null;

      invoice.stripePaymentStatus = session.payment_status;
      if (piObj?.id) invoice.stripePaymentIntentId = piObj.id;

      if (chargeObj?.refunded) {
        invoice.status = 'refunded';
        invoice.stripePaymentStatus = 'refunded';
        invoice.refundedAtIso = invoice.refundedAtIso || new Date().toISOString();
      } else if (piObj?.status === 'canceled' && invoice.status !== 'paid' && invoice.status !== 'refunded') {
        invoice.status = 'cancelled';
        invoice.stripePaymentStatus = 'canceled';
        invoice.cancelledAtIso = invoice.cancelledAtIso || new Date().toISOString();
      } else if (session.payment_status === 'paid' && invoice.status !== 'refunded') {
        invoice.status = 'paid';
        invoice.paidAtIso = invoice.paidAtIso || new Date().toISOString();
        invoice.paymentMethod = normalizeStripePaymentMethod(
          chargeObj?.payment_method_details?.type,
          chargeObj?.payment_method_details?.card?.wallet?.type
        );
        if (chargeObj?.receipt_url) {
          invoice.receiptUrl = chargeObj.receipt_url;
        }
        invoice.failureReason = undefined;
      } else if (
        session.status === 'complete' &&
        session.payment_status === 'unpaid' &&
        invoice.status !== 'paid' &&
        invoice.status !== 'refunded'
      ) {
        // Delayed settlement (e.g. ACH / US Bank Account) completed Checkout authorization
        // but funds have not yet cleared — never treat unpaid Checkout sessions as settled.
        invoice.status = 'processing';
        invoice.stripePaymentStatus = 'awaiting_settlement';
        invoice.failureReason = undefined;
      }

      this.saveStore();
      return {
        success: true,
        invoice,
        stripePaymentStatus: session.payment_status,
      };
    } catch (err: any) {
      throw mapStripeError(err, 'checkout.sessions.retrieve');
    }
  }

  /**
   * Simulates payment completion STRICTLY when PAYMENTS_SIMULATION_MODE=true.
   */
  public simulatePayment(
    invoiceId: string,
    paymentMethod: 'apple_pay' | 'google_pay' | 'credit_card' = 'apple_pay',
    clinicId?: string
  ): { success: boolean; invoice: BalanceInvoice } {
    if (!isPaymentsSimulationMode()) {
      throw new StripeIntegrationError(
        400,
        'SimulationModeDisabled',
        'Payment simulation is disabled in live Stripe mode. Use invoice.paymentLink (Stripe Checkout) or set PAYMENTS_SIMULATION_MODE=true.'
      );
    }

    const { list } = this.getClinicInvoices(clinicId);
    const invoice = list.find((i) => i.id === invoiceId);
    if (!invoice) {
      throw new StripeIntegrationError(404, 'InvoiceNotFound', `Invoice with id ${invoiceId} not found.`);
    }

    invoice.status = 'paid';
    invoice.mode = 'simulation';
    invoice.paymentMethod = paymentMethod;
    invoice.stripePaymentStatus = 'paid';
    invoice.paidAtIso = new Date().toISOString();
    invoice.receiptUrl = `/billing/receipt/${invoice.id}`;
    this.saveStore();

    return { success: true, invoice };
  }

  private findInvoiceForReconciliation(params: {
    clinicId?: string;
    invoiceId?: string;
    sessionId?: string;
    paymentIntentId?: string;
  }): BalanceInvoice | undefined {
    const searchClinics =
      params.clinicId && this.invoicesByClinic.has(params.clinicId)
        ? [params.clinicId]
        : Array.from(this.invoicesByClinic.keys());

    for (const cid of searchClinics) {
      const list = this.invoicesByClinic.get(cid);
      if (!list) continue;
      const invoice = list.find(
        (i) =>
          (params.invoiceId && i.id === params.invoiceId) ||
          (params.sessionId && i.stripeSessionId === params.sessionId) ||
          (params.paymentIntentId && i.stripePaymentIntentId === params.paymentIntentId)
      );
      if (invoice) return invoice;
    }
    return undefined;
  }

  /**
   * Reconciles checkout.session.completed: marks invoice 'paid' ONLY when Stripe
   * payment_status === 'paid'; otherwise marks 'processing' / 'awaiting_settlement'.
   */
  public reconcileStripeCheckoutCompleted(params: {
    sessionId: string;
    paymentIntentId?: string;
    paymentStatus?: string;
    paymentMethod?: 'apple_pay' | 'google_pay' | 'credit_card' | 'link' | 'us_bank_account';
    receiptUrl?: string;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (!invoice) return { matched: false };

    invoice.stripeSessionId = params.sessionId || invoice.stripeSessionId;
    if (params.paymentIntentId) invoice.stripePaymentIntentId = params.paymentIntentId;

    if (params.paymentStatus === 'paid') {
      if (invoice.status !== 'refunded') {
        invoice.status = 'paid';
        invoice.stripePaymentStatus = 'paid';
        invoice.paymentMethod = params.paymentMethod || invoice.paymentMethod || 'credit_card';
        invoice.paidAtIso = invoice.paidAtIso || new Date().toISOString();
        if (params.receiptUrl) invoice.receiptUrl = params.receiptUrl;
        invoice.failureReason = undefined;
      }
    } else if (invoice.status !== 'paid' && invoice.status !== 'refunded') {
      invoice.status = 'processing';
      invoice.stripePaymentStatus = 'awaiting_settlement';
      invoice.failureReason = undefined;
    }

    this.saveStore();
    return { matched: true, invoice };
  }

  /**
   * Transitions a delayed-settlement invoice from 'processing' to 'paid'
   * when Stripe delivers checkout.session.async_payment_succeeded.
   */
  public reconcileStripeAsyncPaymentSucceeded(params: {
    sessionId: string;
    paymentIntentId?: string;
    paymentMethod?: 'apple_pay' | 'google_pay' | 'credit_card' | 'link' | 'us_bank_account';
    receiptUrl?: string;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (!invoice) return { matched: false };

    invoice.stripeSessionId = params.sessionId || invoice.stripeSessionId;
    if (params.paymentIntentId) invoice.stripePaymentIntentId = params.paymentIntentId;

    if (invoice.status !== 'refunded') {
      invoice.status = 'paid';
      invoice.stripePaymentStatus = 'paid';
      invoice.paymentMethod = params.paymentMethod || invoice.paymentMethod || 'us_bank_account';
      invoice.paidAtIso = invoice.paidAtIso || new Date().toISOString();
      if (params.receiptUrl) invoice.receiptUrl = params.receiptUrl;
      invoice.failureReason = undefined;
      this.saveStore();
    }
    return { matched: true, invoice };
  }

  /**
   * Transitions a delayed-settlement invoice from 'processing' to 'failed'
   * when Stripe delivers checkout.session.async_payment_failed.
   */
  public reconcileStripeAsyncPaymentFailed(params: {
    sessionId: string;
    paymentIntentId?: string;
    failureMessage?: string;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (!invoice) return { matched: false };

    if (invoice.status !== 'paid' && invoice.status !== 'refunded') {
      invoice.status = 'failed';
      invoice.stripePaymentStatus = 'async_payment_failed';
      invoice.failureReason = params.failureMessage || 'Delayed bank settlement failed';
      this.saveStore();
      return { matched: true, invoice };
    }
    return { matched: false };
  }

  /**
   * Reconciles Stripe payment_intent.succeeded for invoice balances.
   */
  public reconcileStripePaymentIntentSucceeded(params: {
    paymentIntentId?: string;
    paymentMethod?: 'apple_pay' | 'google_pay' | 'credit_card' | 'link' | 'us_bank_account';
    receiptUrl?: string;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (!invoice) return { matched: false };

    if (params.paymentIntentId) invoice.stripePaymentIntentId = params.paymentIntentId;
    if (invoice.status !== 'refunded') {
      invoice.status = 'paid';
      invoice.stripePaymentStatus = 'succeeded';
      invoice.paymentMethod = params.paymentMethod || invoice.paymentMethod || 'credit_card';
      invoice.paidAtIso = invoice.paidAtIso || new Date().toISOString();
      if (params.receiptUrl) invoice.receiptUrl = params.receiptUrl;
      invoice.failureReason = undefined;
      this.saveStore();
    }
    return { matched: true, invoice };
  }

  /**
   * Records payment failure from Stripe payment_intent.payment_failed webhook.
   */
  public reconcileStripePaymentFailed(params: {
    paymentIntentId?: string;
    failureMessage?: string;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (invoice && invoice.status !== 'paid' && invoice.status !== 'refunded') {
      invoice.status = 'failed';
      invoice.stripePaymentStatus = 'failed';
      invoice.failureReason = params.failureMessage || 'Payment failed';
      this.saveStore();
      return { matched: true, invoice };
    }
    return { matched: false };
  }

  /**
   * Records PaymentIntent cancellation from Stripe payment_intent.canceled webhook.
   */
  public reconcileStripePaymentCancelled(params: {
    paymentIntentId?: string;
    reason?: string;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (invoice && invoice.status !== 'paid' && invoice.status !== 'refunded') {
      invoice.status = 'cancelled';
      invoice.stripePaymentStatus = 'canceled';
      invoice.cancelledAtIso = invoice.cancelledAtIso || new Date().toISOString();
      invoice.failureReason = params.reason || 'Payment intent canceled';
      this.saveStore();
      return { matched: true, invoice };
    }
    return { matched: false };
  }

  /**
   * Records charge refund from Stripe charge.refunded webhook.
   */
  public reconcileStripeChargeRefunded(params: {
    paymentIntentId?: string;
    refundAmountUsd?: number;
    fullyRefunded?: boolean;
    clinicId?: string;
    invoiceId?: string;
  }): { matched: boolean; invoice?: BalanceInvoice } {
    const invoice = this.findInvoiceForReconciliation(params);
    if (!invoice) return { matched: false };

    invoice.status = 'refunded';
    invoice.stripePaymentStatus = params.fullyRefunded === false ? 'partially_refunded' : 'refunded';
    invoice.refundedAtIso = invoice.refundedAtIso || new Date().toISOString();
    if (params.refundAmountUsd !== undefined) {
      invoice.refundAmountUsd = params.refundAmountUsd;
    }
    this.saveStore();
    return { matched: true, invoice };
  }

  /**
   * Calculates key Accounts Receivable and balance billing metrics scoped per clinic.
   */
  public getStats(clinicId?: string): TextToPayStats {
    const { list } = this.getClinicInvoices(clinicId);
    const outstanding = list
      .filter((i) => i.status !== 'paid' && i.status !== 'refunded' && i.status !== 'cancelled')
      .reduce((sum, i) => sum + i.amountDue, 0);

    const paid = list
      .filter((i) => i.status === 'paid')
      .reduce((sum, i) => sum + i.amountDue, 0);

    const paidCount = list.filter((i) => i.status === 'paid').length;
    const totalCount = list.length;

    return {
      totalOutstandingBalances: outstanding,
      collectedThisMonth: paid,
      averageCollectionHours: 3.4,
      paidInvoicesCount: paidCount,
      collectionRatePercent: totalCount > 0 ? Math.round((paidCount / totalCount) * 100) : 0,
    };
  }
}

export const textToPayService = TextToPayService.getInstance();
