import crypto from 'node:crypto';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';
import { JsonCollection } from '../storage/json-store.js';

export const OPAQUE_PAYMENT_REF_PREFIX = 'pay_ref_';

export type PaymentReferenceFlow = 'text_to_pay' | 'copay_preauth' | 'copay_collection';

export interface StripePaymentReferenceRecord {
  /** Primary key — cryptographically random opaque reference (e.g. pay_ref_<32-hex>) */
  id: string;
  opaqueRef: string;
  clinicId: string;
  patientId: string;
  invoiceId?: string;
  transactionId?: string;
  flow: PaymentReferenceFlow;
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  stripeAccountId?: string;
  createdAtIso: string;
  updatedAtIso: string;
}

const PAYMENT_REFERENCE_PHI_CONFIG: PhiStorePathConfig<StripePaymentReferenceRecord> = {
  storeName: 'stripe_payment_references',
  getScope: (record, fallbackKey) => record.id || fallbackKey || 'default',
  paths: [
    'clinicId',
    'patientId',
    'invoiceId',
    'transactionId',
    'stripeSessionId',
    'stripePaymentIntentId',
    'stripeAccountId',
  ],
};

export function generateOpaquePaymentRef(): string {
  return `${OPAQUE_PAYMENT_REF_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
}

export function isOpaquePaymentRef(value: unknown): value is string {
  return typeof value === 'string' && /^pay_ref_[a-f0-9]{16,64}$/i.test(value.trim());
}

export class PaymentReferenceStore {
  private collection: JsonCollection<StripePaymentReferenceRecord>;

  constructor(storeName: string = 'stripe_payment_references') {
    this.collection = new JsonCollection<StripePaymentReferenceRecord>(storeName, {
      maxItems: 50000,
      beforePersist: (item) => encryptRecordPaths(item, PAYMENT_REFERENCE_PHI_CONFIG, item.id),
      afterLoad: (item) => decryptRecordPaths(item, PAYMENT_REFERENCE_PHI_CONFIG, item.id).value,
    });
  }

  createReference(params: {
    clinicId: string;
    patientId: string;
    invoiceId?: string;
    transactionId?: string;
    flow: PaymentReferenceFlow;
    opaqueRef?: string;
  }): StripePaymentReferenceRecord {
    const clinicId = params.clinicId?.trim();
    const patientId = params.patientId?.trim();
    const invoiceId = params.invoiceId?.trim() || undefined;
    const transactionId = params.transactionId?.trim() || undefined;

    if (!clinicId || !patientId) {
      throw new Error('PaymentReferenceStore.createReference requires non-empty clinicId and patientId.');
    }
    if (!invoiceId && !transactionId) {
      throw new Error('PaymentReferenceStore.createReference requires invoiceId or transactionId.');
    }

    const opaqueRef =
      params.opaqueRef && isOpaquePaymentRef(params.opaqueRef)
        ? params.opaqueRef.trim()
        : generateOpaquePaymentRef();

    const nowIso = new Date().toISOString();
    const record: StripePaymentReferenceRecord = {
      id: opaqueRef,
      opaqueRef,
      clinicId,
      patientId,
      invoiceId,
      transactionId,
      flow: params.flow,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    this.collection.set(record);
    this.collection.flushNow();
    return record;
  }

  attachStripeIds(
    opaqueRef: string,
    ids: { stripeSessionId?: string; stripePaymentIntentId?: string; stripeAccountId?: string }
  ): StripePaymentReferenceRecord | undefined {
    const existing = this.collection.get(opaqueRef);
    if (!existing) return undefined;

    const updated: StripePaymentReferenceRecord = {
      ...existing,
      stripeSessionId: ids.stripeSessionId?.trim() || existing.stripeSessionId,
      stripePaymentIntentId: ids.stripePaymentIntentId?.trim() || existing.stripePaymentIntentId,
      stripeAccountId: ids.stripeAccountId?.trim() || existing.stripeAccountId,
      updatedAtIso: new Date().toISOString(),
    };
    this.collection.set(updated);
    this.collection.flushNow();
    return updated;
  }

  resolveByOpaqueRef(
    opaqueRef: string | undefined | null,
    expectedClinicId?: string
  ): StripePaymentReferenceRecord | undefined {
    if (!opaqueRef || !opaqueRef.trim()) return undefined;
    const record = this.collection.get(opaqueRef.trim());
    if (!record) return undefined;
    if (expectedClinicId && record.clinicId !== expectedClinicId) {
      return undefined;
    }
    return record;
  }

  findByStripeIds(
    ids: { stripeSessionId?: string; stripePaymentIntentId?: string },
    expectedClinicId?: string
  ): StripePaymentReferenceRecord | undefined {
    const sessionId = ids.stripeSessionId?.trim();
    const piId = ids.stripePaymentIntentId?.trim();
    if (!sessionId && !piId) return undefined;

    const matches = this.collection.filter((record) => {
      if (expectedClinicId && record.clinicId !== expectedClinicId) return false;
      if (sessionId && record.stripeSessionId === sessionId) return true;
      if (piId && record.stripePaymentIntentId === piId) return true;
      return false;
    });

    if (matches.length === 0) return undefined;
    return matches.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso))[0];
  }

  listByTarget(params: { clinicId?: string; invoiceId?: string; transactionId?: string }): StripePaymentReferenceRecord[] {
    return this.collection.filter((record) => {
      if (params.clinicId && record.clinicId !== params.clinicId) return false;
      if (params.invoiceId && record.invoiceId !== params.invoiceId) return false;
      if (params.transactionId && record.transactionId !== params.transactionId) return false;
      return true;
    });
  }

  deleteReference(opaqueRef: string): boolean {
    const deleted = this.collection.delete(opaqueRef);
    if (deleted) this.collection.flushNow();
    return deleted;
  }

  reload(): void {
    this.collection.reload();
  }
}

export const paymentReferenceStore = new PaymentReferenceStore();
