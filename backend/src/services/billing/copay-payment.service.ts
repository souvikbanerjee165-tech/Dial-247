import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { requireAuthorizedClinicId } from '../../middleware/tenant.middleware.js';
import { SafeLogger } from '../../utils/safe-logger.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';
import {
  generateOpaquePaymentRef,
  paymentReferenceStore,
} from './payment-reference.store.js';
import {
  createStripeCheckoutSession,
  createStripePaymentIntent,
  getValidatedStripeClient,
  isPaymentsSimulationMode,
  mapStripeError,
  StripeIntegrationError,
} from './stripe-client.helper.js';

const CARD_ON_FILE_PHI_CONFIG: PhiStorePathConfig<CardOnFile> = {
  storeName: 'patient_copays_cards',
  getScope: (c, key) => `${c.clinicId || key || '__quarantine_unassigned__'}:${c.id}`,
  paths: ['cardholderName', 'stripePaymentMethodId'],
};

const COPAY_TX_PHI_CONFIG: PhiStorePathConfig<CopayTransaction> = {
  storeName: 'patient_copays_tx',
  getScope: (t) => `${t.clinicId || '__quarantine_unassigned__'}:${t.transactionId}`,
  paths: [
    'treatmentName',
    'receiptNumber',
    'authCode',
    'opaquePaymentRef',
    'stripeSessionId',
    'stripePaymentIntentId',
    'checkoutUrl',
    'failureReason',
  ],
};

const SYNTHETIC_DEMO_CLINICS = new Set(['clinic-demo-sandbox', 'demo-sandbox']);
const QUARANTINE_CLINIC_ID = '__quarantine_unassigned__';

export interface CardOnFile {
  id: string;
  clinicId?: string;
  patientId: string;
  cardBrand: 'Visa' | 'Mastercard' | 'Amex' | 'Discover';
  last4: string;
  expMonth: number;
  expYear: number;
  isDefault: boolean;
  stripePaymentMethodId: string;
  cardholderName: string;
  addedAtIso: string;
}

export interface CopayTransaction {
  transactionId: string;
  clinicId?: string;
  patientId: string;
  treatmentName: string;
  amount: number;
  currency: 'USD';
  status:
    | 'requires_payment'
    | 'processing'
    | 'pre_authorized'
    | 'captured'
    | 'paid'
    | 'failed'
    | 'refunded'
    | 'cancelled';
  mode?: 'live' | 'simulation';
  cardUsed: {
    brand: string;
    last4: string;
  };
  authCode: string;
  opaquePaymentRef?: string;
  stripePaymentIntentId?: string;
  stripeSessionId?: string;
  stripePaymentStatus?: string;
  checkoutUrl?: string;
  failureReason?: string;
  receiptNumber: string;
  timestampIso: string;
  refundedAtIso?: string;
  cancelledAtIso?: string;
  refundAmountUsd?: number;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PAYMENTS_STORE_FILE = path.join(DATA_DIR, 'patient_copays_store.json');

export class CopayPaymentService {
  private static instance: CopayPaymentService;
  private cardsByClinic: Map<string, Map<string, CardOnFile[]>> = new Map();
  private transactionsByClinic: Map<string, CopayTransaction[]> = new Map();
  private quarantinedCards: Record<string, CardOnFile[]> = {};
  private quarantinedTransactions: CopayTransaction[] = [];

  private constructor() {
    this.ensureDataDir();
    this.loadData();
    this.decryptLoadedCopaysAndMigrate();
  }

  public static getInstance(): CopayPaymentService {
    if (!CopayPaymentService.instance) {
      CopayPaymentService.instance = new CopayPaymentService();
    }
    return CopayPaymentService.instance;
  }

  private ensureDataDir(): void {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  private loadData(): void {
    try {
      if (fs.existsSync(PAYMENTS_STORE_FILE)) {
        const raw = fs.readFileSync(PAYMENTS_STORE_FILE, 'utf8');
        const data = JSON.parse(raw);
        if (data.cards) {
          for (const [k, v] of Object.entries(data.cards)) {
            const list = v as CardOnFile[];
            for (const card of list) {
              const cId =
                card.clinicId && typeof card.clinicId === 'string' && card.clinicId.trim()
                  ? card.clinicId.trim()
                  : QUARANTINE_CLINIC_ID;
              if (cId === QUARANTINE_CLINIC_ID) {
                this.quarantinedCards[k] = this.quarantinedCards[k] || [];
                this.quarantinedCards[k].push(card);
                continue;
              }
              const patId = k.includes(':') ? k.split(':').pop()! : k;
              let map = this.cardsByClinic.get(cId);
              if (!map) {
                map = new Map();
                this.cardsByClinic.set(cId, map);
              }
              const arr = map.get(patId) || [];
              arr.push({ ...card, clinicId: cId });
              map.set(patId, arr);
            }
          }
        }
        if (Array.isArray(data.transactions)) {
          for (const txn of data.transactions as CopayTransaction[]) {
            const cId =
              txn.clinicId && typeof txn.clinicId === 'string' && txn.clinicId.trim()
                ? txn.clinicId.trim()
                : QUARANTINE_CLINIC_ID;
            if (cId === QUARANTINE_CLINIC_ID) {
              this.quarantinedTransactions.push(txn);
              continue;
            }
            const list = this.transactionsByClinic.get(cId) || [];
            list.push({ ...txn, clinicId: cId });
            this.transactionsByClinic.set(cId, list);
          }
        }
        if (this.cardsByClinic.has('clinic-demo-sandbox')) {
          return;
        }
      }
    } catch {
      SafeLogger.warn('CopayPaymentService', 'Initializing copay payments store');
    }

    const seedCard: CardOnFile = {
      id: 'card-seed-01',
      clinicId: 'clinic-demo-sandbox',
      patientId: 'pat-seed-01',
      cardBrand: 'Visa',
      last4: '4242',
      expMonth: 12,
      expYear: 2028,
      isDefault: true,
      stripePaymentMethodId: 'pm_1N4seed998412_mock',
      cardholderName: 'Sophia Martinez',
      addedAtIso: '2026-08-01T10:00:00.000Z',
    };
    this.cardsByClinic.set('clinic-demo-sandbox', new Map([[seedCard.patientId, [seedCard]]]));
    this.saveData();
  }

  private getClinicCardsMap(clinicId?: string): { clinicId: string; map: Map<string, CardOnFile[]> } {
    const resolvedClinicId = requireAuthorizedClinicId(clinicId);
    let map = this.cardsByClinic.get(resolvedClinicId);
    if (!map) {
      map = new Map();
      if (SYNTHETIC_DEMO_CLINICS.has(resolvedClinicId)) {
        const seed = this.cardsByClinic.get('clinic-demo-sandbox');
        if (seed) {
          for (const [k, v] of seed.entries()) {
            map.set(k, v.map((c) => ({ ...c, clinicId: resolvedClinicId })));
          }
        }
      }
      this.cardsByClinic.set(resolvedClinicId, map);
    }
    return { clinicId: resolvedClinicId, map };
  }

  private getClinicTransactionsList(clinicId?: string): { clinicId: string; list: CopayTransaction[] } {
    const resolvedClinicId = requireAuthorizedClinicId(clinicId);
    let list = this.transactionsByClinic.get(resolvedClinicId);
    if (!list) {
      list = [];
      this.transactionsByClinic.set(resolvedClinicId, list);
    }
    return { clinicId: resolvedClinicId, list };
  }

  private decryptLoadedCopaysAndMigrate(): void {
    let needsMigration = false;
    for (const [k, list] of Object.entries(this.quarantinedCards)) {
      this.quarantinedCards[k] = list.map((card) => {
        const { value, hadPlaintext } = decryptRecordPaths(card, CARD_ON_FILE_PHI_CONFIG, k);
        if (hadPlaintext) needsMigration = true;
        return value;
      });
    }
    for (const [cId, clinicMap] of this.cardsByClinic.entries()) {
      for (const [patId, list] of clinicMap.entries()) {
        const key = `${cId}:${patId}`;
        clinicMap.set(
          patId,
          list.map((card) => {
            const { value, hadPlaintext } = decryptRecordPaths(card, CARD_ON_FILE_PHI_CONFIG, key);
            if (hadPlaintext) needsMigration = true;
            return value;
          })
        );
      }
    }
    this.quarantinedTransactions = this.quarantinedTransactions.map((tx) => {
      const { value, hadPlaintext } = decryptRecordPaths(tx, COPAY_TX_PHI_CONFIG);
      if (hadPlaintext) needsMigration = true;
      return value;
    });
    for (const [cId, list] of this.transactionsByClinic.entries()) {
      this.transactionsByClinic.set(
        cId,
        list.map((tx) => {
          const { value, hadPlaintext } = decryptRecordPaths(tx, COPAY_TX_PHI_CONFIG);
          if (hadPlaintext) needsMigration = true;
          return value;
        })
      );
    }
    if (needsMigration) {
      this.saveData();
    }
  }

  private saveData(): void {
    try {
      const cardsObj: Record<string, CardOnFile[]> = {};
      for (const [k, list] of Object.entries(this.quarantinedCards)) {
        cardsObj[k] = list.map((card) => encryptRecordPaths(card, CARD_ON_FILE_PHI_CONFIG, k));
      }
      for (const [cId, map] of this.cardsByClinic.entries()) {
        for (const [k, v] of map.entries()) {
          const compositeKey = `${cId}:${k}`;
          cardsObj[compositeKey] = v.map((card) =>
            encryptRecordPaths(card, CARD_ON_FILE_PHI_CONFIG, compositeKey)
          );
        }
      }
      const transactions: CopayTransaction[] = [
        ...this.quarantinedTransactions.map((tx) => encryptRecordPaths(tx, COPAY_TX_PHI_CONFIG)),
      ];
      for (const list of this.transactionsByClinic.values()) {
        transactions.push(...list.map((tx) => encryptRecordPaths(tx, COPAY_TX_PHI_CONFIG)));
      }
      fs.writeFileSync(
        PAYMENTS_STORE_FILE,
        JSON.stringify({ cards: cardsObj, transactions }, null, 2),
        'utf8'
      );
    } catch (err) {
      SafeLogger.error('CopayPaymentService', 'Failed saving copay store', err);
    }
  }

  public getCardsForPatient(patientId: string, clinicId?: string): CardOnFile[] {
    return this.getClinicCardsMap(clinicId).map.get(patientId) || [];
  }

  public saveCardOnFile(card: Omit<CardOnFile, 'id' | 'addedAtIso' | 'clinicId'>, clinicId?: string): CardOnFile {
    const { clinicId: resolvedClinicId, map } = this.getClinicCardsMap(clinicId);
    const anyCard = card as any;
    const full: CardOnFile = {
      ...card,
      cardBrand: card.cardBrand || anyCard.brand || 'Visa',
      stripePaymentMethodId: card.stripePaymentMethodId || '',
      cardholderName: card.cardholderName || 'Cardholder',
      clinicId: resolvedClinicId,
      id: `card-${Date.now()}`,
      addedAtIso: new Date().toISOString(),
    };
    const existing = map.get(card.patientId) || [];
    existing.push(full);
    map.set(card.patientId, existing);
    this.saveData();
    return full;
  }

  /**
   * Creates a real Stripe PaymentIntent (manual capture pre-auth) or Checkout Session
   * and persists encrypted tracking IDs/statuses in data/patient_copays_store.json.
   * Simulated mode is used ONLY when PAYMENTS_SIMULATION_MODE=true.
   */
  public async preAuthorizeCopay(params: {
    clinicId?: string;
    patientId: string;
    treatmentName: string;
    amount: number;
    cardId?: string;
    stripeCustomerId?: string;
    captureMethod?: 'automatic' | 'manual';
    createCheckoutSession?: boolean;
    successUrl?: string;
    cancelUrl?: string;
  }): Promise<CopayTransaction> {
    const { clinicId, list } = this.getClinicTransactionsList(params.clinicId);
    const cards = this.getCardsForPatient(params.patientId, clinicId);
    const selectedCard = (params.cardId ? cards.find((c) => c.id === params.cardId) : cards[0]) || {
      cardBrand: 'Visa',
      last4: '4242',
      stripePaymentMethodId: undefined,
    };

    const transactionId = `txn-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const receiptNumber = `RCP-${Date.now().toString().slice(-6)}`;

    if (isPaymentsSimulationMode()) {
      const txn: CopayTransaction = {
        transactionId,
        clinicId,
        patientId: params.patientId,
        treatmentName: params.treatmentName,
        amount: params.amount,
        currency: 'USD',
        status: 'pre_authorized',
        mode: 'simulation',
        cardUsed: {
          brand: selectedCard.cardBrand,
          last4: selectedCard.last4,
        },
        authCode: `SIM-AUTH-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        stripePaymentIntentId: `pi_sim_${transactionId}`,
        stripePaymentStatus: 'requires_capture',
        receiptNumber,
        timestampIso: new Date().toISOString(),
      };
      list.unshift(txn);
      this.saveData();
      return txn;
    }

    const opaqueRef = generateOpaquePaymentRef();
    paymentReferenceStore.createReference({
      opaqueRef,
      clinicId,
      patientId: params.patientId,
      transactionId,
      flow: params.createCheckoutSession ? 'copay_collection' : 'copay_preauth',
    });

    let stripeSessionId: string | undefined;
    let checkoutUrl: string | undefined;
    let stripePaymentIntentId: string | undefined;
    let stripeAccountId: string | undefined;
    let stripePaymentStatus = 'requires_payment_method';

    try {
      if (params.createCheckoutSession) {
        const session = await createStripeCheckoutSession({
          amountUsd: params.amount,
          opaqueRef,
          clinicId,
          captureMethod: params.captureMethod || 'manual',
          successUrl: params.successUrl,
          cancelUrl: params.cancelUrl,
        });
        stripeSessionId = session.sessionId;
        checkoutUrl = session.url;
        stripePaymentIntentId = session.paymentIntentId;
        stripeAccountId = session.stripeAccountId;
        stripePaymentStatus = session.paymentStatus;
      } else {
        const pi = await createStripePaymentIntent({
          amountUsd: params.amount,
          opaqueRef,
          clinicId,
          captureMethod: params.captureMethod || 'manual',
          paymentMethodId: selectedCard.stripePaymentMethodId,
        });
        stripePaymentIntentId = pi.paymentIntentId;
        stripeAccountId = pi.stripeAccountId;
        stripePaymentStatus = pi.status;
      }
    } catch (err) {
      paymentReferenceStore.deleteReference(opaqueRef);
      throw err;
    }

    paymentReferenceStore.attachStripeIds(opaqueRef, {
      stripeSessionId,
      stripePaymentIntentId,
      stripeAccountId,
    });

    const mappedStatus: CopayTransaction['status'] =
      stripePaymentStatus === 'requires_capture'
        ? 'pre_authorized'
        : stripePaymentStatus === 'succeeded' || stripePaymentStatus === 'paid'
        ? 'paid'
        : 'requires_payment';

    const txn: CopayTransaction = {
      transactionId,
      clinicId,
      patientId: params.patientId,
      treatmentName: params.treatmentName,
      amount: params.amount,
      currency: 'USD',
      status: mappedStatus,
      mode: 'live',
      cardUsed: {
        brand: selectedCard.cardBrand,
        last4: selectedCard.last4,
      },
      authCode: stripePaymentIntentId || stripeSessionId || opaqueRef,
      opaquePaymentRef: opaqueRef,
      stripePaymentIntentId,
      stripeSessionId,
      stripePaymentStatus,
      checkoutUrl,
      receiptNumber,
      timestampIso: new Date().toISOString(),
    };

    list.unshift(txn);
    this.saveData();

    SafeLogger.info('CopayPaymentService', 'Created live Stripe copay record', {
      clinicId,
      opaqueRef,
      status: txn.status,
      hasSession: Boolean(stripeSessionId),
      hasPaymentIntent: Boolean(stripePaymentIntentId),
    });

    return txn;
  }

  /**
   * Captures a pre-authorized Stripe PaymentIntent after dental treatment completion.
   */
  public async captureCopayPaymentIntent(transactionId: string, clinicId?: string): Promise<CopayTransaction> {
    const { list } = this.getClinicTransactionsList(clinicId);
    const txn = list.find((t) => t.transactionId === transactionId);
    if (!txn) {
      throw new StripeIntegrationError(404, 'CopayTransactionNotFound', `Transaction ${transactionId} not found.`);
    }

    if (isPaymentsSimulationMode() && txn.mode === 'simulation') {
      txn.status = 'captured';
      txn.stripePaymentStatus = 'succeeded';
      this.saveData();
      return txn;
    }

    if (!txn.stripePaymentIntentId || txn.stripePaymentIntentId.startsWith('pi_sim_')) {
      throw new StripeIntegrationError(400, 'MissingPaymentIntent', 'No live Stripe PaymentIntent ID attached to copay.');
    }

    const stripe = await getValidatedStripeClient();
    try {
      const captured = await stripe.paymentIntents.capture(txn.stripePaymentIntentId);
      txn.stripePaymentStatus = captured.status;
      txn.status = captured.status === 'succeeded' ? 'captured' : txn.status;
      this.saveData();
      return txn;
    } catch (err: any) {
      throw mapStripeError(err, 'paymentIntents.capture');
    }
  }

  private findTransactionForReconciliation(params: {
    clinicId?: string;
    transactionId?: string;
    sessionId?: string;
    paymentIntentId?: string;
  }): CopayTransaction | undefined {
    const clinicsToSearch =
      params.clinicId && this.transactionsByClinic.has(params.clinicId)
        ? [params.clinicId]
        : Array.from(this.transactionsByClinic.keys());

    for (const cid of clinicsToSearch) {
      const list = this.transactionsByClinic.get(cid);
      if (!list) continue;
      const txn = list.find(
        (t) =>
          (params.transactionId && t.transactionId === params.transactionId) ||
          (params.sessionId && t.stripeSessionId === params.sessionId) ||
          (params.paymentIntentId && t.stripePaymentIntentId === params.paymentIntentId)
      );
      if (txn) return txn;
    }

    return undefined;
  }

  /**
   * Reconciles a verified Stripe checkout.session.completed webhook against copay transactions.
   * Marks copay 'paid' ONLY when session.payment_status === 'paid';
   * if 'unpaid', transitions to 'processing' / 'awaiting_settlement'.
   */
  public reconcileStripeCheckoutCompleted(params: {
    sessionId: string;
    paymentIntentId?: string;
    paymentStatus?: string;
    paymentIntentStatus?: string;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (!txn) return { matched: false };

    txn.stripeSessionId = params.sessionId || txn.stripeSessionId;
    if (params.paymentIntentId) {
      txn.stripePaymentIntentId = params.paymentIntentId;
      txn.authCode = params.paymentIntentId;
    }

    if (params.paymentStatus === 'requires_capture' || params.paymentIntentStatus === 'requires_capture') {
      if (txn.status !== 'paid' && txn.status !== 'captured' && txn.status !== 'refunded') {
        txn.status = 'pre_authorized';
        txn.stripePaymentStatus = 'requires_capture';
        txn.failureReason = undefined;
      }
    } else if (params.paymentStatus === 'paid') {
      if (txn.status !== 'refunded') {
        txn.status = 'paid';
        txn.stripePaymentStatus = 'paid';
        txn.failureReason = undefined;
      }
    } else if (txn.status !== 'paid' && txn.status !== 'captured' && txn.status !== 'refunded') {
      txn.status = 'processing';
      txn.stripePaymentStatus = 'awaiting_settlement';
      txn.failureReason = undefined;
    }

    this.saveData();
    return { matched: true, transaction: txn };
  }

  /**
   * Transitions a delayed-settlement copay transaction from 'processing' to 'paid'
   * when Stripe delivers checkout.session.async_payment_succeeded.
   */
  public reconcileStripeAsyncPaymentSucceeded(params: {
    sessionId: string;
    paymentIntentId?: string;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (!txn) return { matched: false };

    txn.stripeSessionId = params.sessionId || txn.stripeSessionId;
    if (params.paymentIntentId) {
      txn.stripePaymentIntentId = params.paymentIntentId;
      txn.authCode = params.paymentIntentId;
    }
    if (txn.status !== 'refunded') {
      txn.status = 'paid';
      txn.stripePaymentStatus = 'paid';
      txn.failureReason = undefined;
      this.saveData();
    }
    return { matched: true, transaction: txn };
  }

  /**
   * Transitions a delayed-settlement copay transaction from 'processing' to 'failed'
   * when Stripe delivers checkout.session.async_payment_failed.
   */
  public reconcileStripeAsyncPaymentFailed(params: {
    sessionId: string;
    paymentIntentId?: string;
    failureMessage?: string;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (txn && txn.status !== 'paid' && txn.status !== 'captured' && txn.status !== 'refunded') {
      txn.status = 'failed';
      txn.stripePaymentStatus = 'async_payment_failed';
      txn.failureReason = params.failureMessage || 'Delayed copay settlement failed';
      this.saveData();
      return { matched: true, transaction: txn };
    }
    return { matched: false };
  }

  /**
   * Reconciles Stripe payment_intent.succeeded for copay holds/payments.
   */
  public reconcileStripePaymentIntentSucceeded(params: {
    paymentIntentId?: string;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (!txn) return { matched: false };

    if (params.paymentIntentId) {
      txn.stripePaymentIntentId = params.paymentIntentId;
      txn.authCode = params.paymentIntentId;
    }
    if (txn.status !== 'refunded') {
      txn.status = txn.status === 'pre_authorized' ? 'captured' : 'paid';
      txn.stripePaymentStatus = 'succeeded';
      txn.failureReason = undefined;
      this.saveData();
    }
    return { matched: true, transaction: txn };
  }

  /**
   * Reconciles a verified Stripe payment_intent.payment_failed webhook against copay transactions.
   */
  public reconcileStripePaymentFailed(params: {
    paymentIntentId?: string;
    failureMessage?: string;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (txn && txn.status !== 'paid' && txn.status !== 'captured' && txn.status !== 'refunded') {
      txn.status = 'failed';
      txn.stripePaymentStatus = 'failed';
      txn.failureReason = params.failureMessage || 'Payment authorization failed';
      this.saveData();
      return { matched: true, transaction: txn };
    }
    return { matched: false };
  }

  /**
   * Reconciles Stripe payment_intent.canceled against copay pre-authorizations/payments.
   */
  public reconcileStripePaymentCancelled(params: {
    paymentIntentId?: string;
    reason?: string;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (txn && txn.status !== 'paid' && txn.status !== 'captured' && txn.status !== 'refunded') {
      txn.status = 'cancelled';
      txn.stripePaymentStatus = 'canceled';
      txn.cancelledAtIso = txn.cancelledAtIso || new Date().toISOString();
      txn.failureReason = params.reason || 'Payment authorization canceled';
      this.saveData();
      return { matched: true, transaction: txn };
    }
    return { matched: false };
  }

  /**
   * Reconciles Stripe charge.refunded against copay transactions.
   */
  public reconcileStripeChargeRefunded(params: {
    paymentIntentId?: string;
    refundAmountUsd?: number;
    fullyRefunded?: boolean;
    clinicId?: string;
    transactionId?: string;
  }): { matched: boolean; transaction?: CopayTransaction } {
    const txn = this.findTransactionForReconciliation(params);
    if (!txn) return { matched: false };

    txn.status = 'refunded';
    txn.stripePaymentStatus = params.fullyRefunded === false ? 'partially_refunded' : 'refunded';
    txn.refundedAtIso = txn.refundedAtIso || new Date().toISOString();
    if (params.refundAmountUsd !== undefined) {
      txn.refundAmountUsd = params.refundAmountUsd;
    }
    this.saveData();
    return { matched: true, transaction: txn };
  }

  public getTransactionsForPatient(patientId: string, clinicId?: string): CopayTransaction[] {
    return this.getClinicTransactionsList(clinicId).list.filter((t) => t.patientId === patientId);
  }
}

export const copayPaymentService = CopayPaymentService.getInstance();
