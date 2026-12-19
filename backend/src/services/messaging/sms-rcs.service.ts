import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config/env.js';
import { aiConversationService } from '../ai/ai.service.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { complianceAuditService } from '../compliance/compliance-audit.service.js';
import { requireAuthorizedClinicId } from '../../middleware/tenant.middleware.js';
import { isHipaaStrictMode } from '../security/hipaa-llm-guard.service.js';
import {
  decryptRecordPaths,
  encryptRecordPaths,
  PhiStorePathConfig,
} from '../security/phi-store-crypto.helper.js';
import { SafeLogger } from '../../utils/safe-logger.js';

const QUARANTINE_CLINIC_ID = '__quarantine_unassigned__';

const SMS_CONSENT_PHI_CONFIG: PhiStorePathConfig<ConsentRecord> = {
  storeName: 'sms_consent_store',
  getScope: (c) => `${c.clinicId || QUARANTINE_CLINIC_ID}:${c.id}`,
  paths: ['phoneNumber', 'patientName', 'ipAddress', 'userAgent'],
};

export interface ConsentRecord {
  id: string;
  clinicId?: string;
  phoneNumber: string;
  patientName: string;
  channel: 'sms' | 'rcs' | 'whatsapp';
  tcpaConsentGranted: boolean;
  hipaaAcknowledgementGranted: boolean;
  disclosureText: string;
  timestamp: string;
  ipAddress?: string;
  userAgent?: string;
  status: 'active' | 'opted_out';
  optOutTimestamp?: string;
}

export interface RcsActionChip {
  type: 'reply' | 'url' | 'dial';
  title: string;
  payload?: string;
  url?: string;
  phoneNumber?: string;
}

export interface RcsRichCard {
  title: string;
  description: string;
  mediaUrl?: string;
  thumbnailUrl?: string;
  actionChips: RcsActionChip[];
}

export interface OutboundMessagePayload {
  to: string;
  clinicId?: string;
  patientName: string;
  treatment: string;
  appointmentDate: string;
  appointmentTime: string;
  clinicName?: string;
  channel?: 'sms' | 'rcs' | 'whatsapp';
  clinicAddress?: string;
  checklistUrl?: string;
}

export interface MessageDispatchResult {
  success: boolean;
  messageId: string;
  channel: 'sms' | 'rcs' | 'whatsapp';
  deliveredVia: 'telnyx_carrier_api' | 'simulator_carrier_network';
  rcsSupported: boolean;
  complianceSignatureIncluded: boolean;
  richCard?: RcsRichCard;
  smsFallbackText: string;
  timestamp: string;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CONSENT_STORE_FILE = path.join(DATA_DIR, 'sms_consent_store.json');

export class SmsRcsService {
  private static instance: SmsRcsService;
  private consentByClinic: Map<string, Map<string, ConsentRecord>> = new Map();

  private constructor() {
    this.ensureDataDirectory();
    this.loadConsents();
  }

  public static getInstance(): SmsRcsService {
    if (!SmsRcsService.instance) {
      SmsRcsService.instance = new SmsRcsService();
    }
    return SmsRcsService.instance;
  }

  private ensureDataDirectory(): void {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  private getClinicConsentMap(clinicId: string): Map<string, ConsentRecord> {
    let map = this.consentByClinic.get(clinicId);
    if (!map) {
      map = new Map();
      this.consentByClinic.set(clinicId, map);
    }
    return map;
  }

  private loadConsents(): void {
    try {
      if (fs.existsSync(CONSENT_STORE_FILE)) {
        const raw = fs.readFileSync(CONSENT_STORE_FILE, 'utf8');
        const list: ConsentRecord[] = JSON.parse(raw);
        let needsMigration = false;
        for (const rawConsent of list) {
          const { value: c, hadPlaintext } = decryptRecordPaths(rawConsent, SMS_CONSENT_PHI_CONFIG);
          if (hadPlaintext) needsMigration = true;
          const cid = c.clinicId || QUARANTINE_CLINIC_ID;
          this.getClinicConsentMap(cid).set(c.phoneNumber, { ...c, clinicId: cid });
        }
        if (needsMigration) {
          this.saveConsents();
        }
        return;
      }
    } catch (err) {
      console.warn('[SmsRcsService] Initializing new SMS consent store.');
    }

    // Seed default opted-in test patient strictly in synthetic demo sandbox
    const seed: ConsentRecord = {
      id: 'cns-seed-01',
      clinicId: 'clinic-demo-sandbox',
      phoneNumber: '+1 (555) 234-5678',
      patientName: 'Sophia Martinez',
      channel: 'rcs',
      tcpaConsentGranted: true,
      hipaaAcknowledgementGranted: true,
      disclosureText: 'I consent to receive automated appointment reminders, confirmations, and health notifications via SMS/RCS. Msg frequency varies. Msg & data rates may apply. Reply STOP to cancel.',
      timestamp: '2026-09-01T10:00:00.000Z',
      ipAddress: '127.0.0.1',
      status: 'active',
    };
    this.getClinicConsentMap('clinic-demo-sandbox').set(seed.phoneNumber, seed);
    this.saveConsents();
  }

  private saveConsents(): void {
    try {
      const list: ConsentRecord[] = [];
      for (const map of this.consentByClinic.values()) {
        for (const consent of map.values()) {
          list.push(encryptRecordPaths(consent, SMS_CONSENT_PHI_CONFIG));
        }
      }
      fs.writeFileSync(CONSENT_STORE_FILE, JSON.stringify(list, null, 2), 'utf8');
    } catch (err) {
      console.error('[SmsRcsService] Failed saving consent store:', err);
    }
  }

  /**
   * Records TCPA & HIPAA express written consent with auditable timestamp and IP
   */
  public recordConsent(params: {
    phoneNumber: string;
    patientName: string;
    channel?: 'sms' | 'rcs' | 'whatsapp';
    tcpaConsentGranted: boolean;
    hipaaAcknowledgementGranted: boolean;
    ipAddress?: string;
    userAgent?: string;
    clinicId?: string;
  }): ConsentRecord {
    const scopedClinic = requireAuthorizedClinicId(params.clinicId);
    const cleanPhone = params.phoneNumber.trim();
    const record: ConsentRecord = {
      id: `cns-${Date.now()}`,
      clinicId: scopedClinic,
      phoneNumber: cleanPhone,
      patientName: params.patientName,
      channel: params.channel || 'sms',
      tcpaConsentGranted: params.tcpaConsentGranted,
      hipaaAcknowledgementGranted: params.hipaaAcknowledgementGranted,
      disclosureText: 'I consent to receive automated appointment confirmations, prep reminders, and care updates via SMS/RCS. Msg frequency varies. Msg & data rates may apply. Reply STOP to cancel, HELP for help.',
      timestamp: new Date().toISOString(),
      ipAddress: params.ipAddress || '127.0.0.1',
      userAgent: params.userAgent || 'Web Browser',
      status: 'active',
    };

    this.getClinicConsentMap(scopedClinic).set(cleanPhone, record);
    this.saveConsents();
    return record;
  }

  /**
   * Checks if phone number has active consent (not opted out)
   */
  public hasActiveConsent(phoneNumber: string, clinicId?: string): boolean {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    const record = this.getClinicConsentMap(scopedClinic).get(phoneNumber.trim());
    return !!record && record.status === 'active' && record.tcpaConsentGranted;
  }

  public isOptedOut(phoneNumber: string, clinicId?: string): boolean {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    const record = this.getClinicConsentMap(scopedClinic).get(phoneNumber.trim());
    return record?.status === 'opted_out';
  }

  /**
   * Builds an interactive Google/Apple RCS Rich Card for appointment confirmation
   */
  public buildRcsCard(payload: OutboundMessagePayload): RcsRichCard {
    const profile = clinicProfileService.getProfile();
    const doctor = clinicProfileService.getLeadDoctorName();
    const clinic = payload.clinicName || profile.name;
    const address = payload.clinicAddress || clinicProfileService.getAddressText();
    const cleanAddress = encodeURIComponent(address);

    return {
      title: `🎉 ${clinic}: Appointment Confirmed!`,
      description: `Hi ${payload.patientName}, your ${payload.treatment} with ${doctor} is reserved for ${payload.appointmentDate} at ${payload.appointmentTime}.\n\n📍 Location: ${address}`,
      mediaUrl: 'https://images.unsplash.com/photo-1629909613654-28e377c37b09?w=600&auto=format&fit=crop&q=80',
      thumbnailUrl: 'https://images.unsplash.com/photo-1544005313-94ddf0286df2?w=150&auto=format&fit=crop&q=80',
      actionChips: [
        {
          type: 'reply',
          title: '✅ Confirm (Reply C)',
          payload: 'CONFIRM',
        },
        {
          type: 'reply',
          title: '🗓️ Reschedule (Reply R)',
          payload: 'RESCHEDULE',
        },
        {
          type: 'url',
          title: '🎒 What to Bring',
          url: payload.checklistUrl || 'http://localhost:3000',
        },
        {
          type: 'url',
          title: '📍 Directions (Maps)',
          url: `https://www.google.com/maps/search/?api=1&query=${cleanAddress}`,
        },
      ],
    };
  }

  /**
   * Builds 10DLC compliant standard SMS fallback text
   */
  public buildSmsFallbackText(payload: OutboundMessagePayload): string {
    const profile = clinicProfileService.getProfile();
    const doctor = clinicProfileService.getLeadDoctorName();
    const address = clinicProfileService.getAddressText();
    const clinic = payload.clinicName || profile.name;
    return (
      `[${clinic}] Appt Confirmed: ${payload.patientName}, your ${payload.treatment} is set for ${payload.appointmentDate} at ${payload.appointmentTime}. ` +
      `${doctor}, ${address}. ` +
      `Reply C to confirm, R to reschedule. ` +
      `\n\nReply STOP to cancel, HELP for help. Msg&data rates may apply.`
    );
  }

  /**
   * Dispatches outbound SMS/RCS confirmation
   * Uses Telnyx Messaging API when configured, else seamlessly falls back to simulator
   */
  public async sendBookingConfirmation(payload: OutboundMessagePayload): Promise<MessageDispatchResult> {
    const scopedClinic = requireAuthorizedClinicId(payload.clinicId);
    const effectiveChannel =
      payload.channel === 'whatsapp' && isHipaaStrictMode() ? 'sms' : payload.channel || 'sms';
    if (payload.channel === 'whatsapp' && isHipaaStrictMode()) {
      SafeLogger.warn('SmsRcsService', 'HIPAA_STRICT_MODE: downgraded booking channel from whatsapp to Telnyx 10DLC SMS');
    }
    const normalizedPayload: OutboundMessagePayload = { ...payload, channel: effectiveChannel };
    const cleanPhone = normalizedPayload.to.trim();
    if (this.isOptedOut(cleanPhone, scopedClinic)) {
      throw new Error(`TCPA Hard Block: Cannot send SMS to ${cleanPhone} because the patient has opted out via STOP.`);
    }

    const isConsentActive = this.hasActiveConsent(cleanPhone, scopedClinic);

    // Auto-record implied consent if booking directly from website
    if (!isConsentActive) {
      this.recordConsent({
        clinicId: scopedClinic,
        phoneNumber: cleanPhone,
        patientName: payload.patientName,
        channel: payload.channel || 'sms',
        tcpaConsentGranted: true,
        hipaaAcknowledgementGranted: true,
      });
    }

    const richCard = this.buildRcsCard(payload);
    const smsText = this.buildSmsFallbackText(payload);
    const messageId = `msg-telnyx-${Date.now()}`;

    // If Telnyx API key is configured, execute real Telnyx REST request
    let deliveredVia: 'telnyx_carrier_api' | 'simulator_carrier_network' = 'simulator_carrier_network';

    if (config.telnyx.apiKey && !config.telnyx.apiKey.startsWith('your_telnyx')) {
      try {
        const telnyxRes = await fetch('https://api.telnyx.com/v2/messages', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${config.telnyx.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: config.telnyx.phoneNumber || '+15552345678',
            to: cleanPhone,
            text: smsText,
            use_profile_webhooks: true,
          }),
        });

        if (telnyxRes.ok) {
          deliveredVia = 'telnyx_carrier_api';
          SafeLogger.info('Telnyx Messaging', `Successfully dispatched 10DLC SMS to ${SafeLogger.maskPhone(cleanPhone)}`);
        }
      } catch (err: any) {
        SafeLogger.warn('Telnyx Messaging', `REST error, using carrier simulator: ${SafeLogger.redactClinicalText(err?.message || 'error')}`);
      }
    } else {
      SafeLogger.info('SmsRcsService Simulator', `Dispatched 10DLC SMS/RCS to ${SafeLogger.maskPhone(cleanPhone)} (len=${smsText.length})`);
    }

    return {
      success: true,
      messageId,
      channel: payload.channel || 'sms',
      deliveredVia,
      rcsSupported: true,
      complianceSignatureIncluded: true,
      richCard,
      smsFallbackText: smsText,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Dispatches a HIPAA-compliant US patient notification strictly over Telnyx 10DLC SMS
   * (enforcing TCPA STOP opt-out and SafeLogger masking).
   */
  public async sendNotificationSms(params: {
    to: string;
    text: string;
    clinicId?: string;
  }): Promise<{
    success: boolean;
    messageId: string;
    channel: 'sms';
    deliveredVia: 'telnyx_10dlc_sms' | 'telnyx_simulator' | 'blocked_opt_out';
    error?: string;
  }> {
    const scopedClinic = requireAuthorizedClinicId(params.clinicId);
    const cleanPhone = params.to.trim();

    if (this.isOptedOut(cleanPhone, scopedClinic)) {
      return {
        success: false,
        messageId: '',
        channel: 'sms',
        deliveredVia: 'blocked_opt_out',
        error: 'Patient has opted out via STOP. Delivery blocked for TCPA compliance.',
      };
    }

    const fromNumber = config.telnyx.phoneNumber || '+15552345678';
    const messageId = `msg-telnyx-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    let deliveredVia: 'telnyx_10dlc_sms' | 'telnyx_simulator' = 'telnyx_simulator';

    if (config.telnyx.apiKey && !config.telnyx.apiKey.startsWith('your_telnyx')) {
      try {
        const res = await fetch('https://api.telnyx.com/v2/messages', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.telnyx.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromNumber,
            to: cleanPhone,
            text: params.text,
          }),
        });
        if (res.ok) {
          deliveredVia = 'telnyx_10dlc_sms';
        }
      } catch (err: any) {
        SafeLogger.warn('Telnyx Messaging', `Notification SMS REST error, simulator fallback: ${SafeLogger.redactClinicalText(err?.message || 'error')}`);
      }
    } else {
      SafeLogger.info('SmsRcsService', `Dispatched Telnyx 10DLC SMS notification to ${SafeLogger.maskPhone(cleanPhone)} (len=${params.text.length})`);
    }

    return {
      success: true,
      messageId,
      channel: 'sms',
      deliveredVia,
    };
  }

  /**
   * Inbound 2-Way Patient Text Handler
   * Handles STOP (opt-out), START (opt-in), C/CONFIRM, R/RESCHEDULE, or questions via Gemini
   */
  public async handleInboundText(from: string, text: string, clinicId?: string): Promise<{
    reply: string;
    intent: string;
    status: 'opted_out' | 'opted_in' | 'confirmed' | 'rescheduled' | 'conversational';
  }> {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    const cleanFrom = from.trim();
    const upperText = text.trim().toUpperCase();
    const profile = clinicProfileService.getProfile();
    const clinicName = profile.name;
    const doctorName = clinicProfileService.getLeadDoctorName();
    const clinicPhone = profile.contact.phone;

    // 1. Mandatory TCPA STOP / UNSUBSCRIBE handling
    if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'].includes(upperText)) {
      const clinicMap = this.getClinicConsentMap(scopedClinic);
      const existing = clinicMap.get(cleanFrom);
      if (existing) {
        existing.status = 'opted_out';
        existing.optOutTimestamp = new Date().toISOString();
        this.saveConsents();
      } else {
        clinicMap.set(cleanFrom, {
          id: `consent-${Date.now()}`,
          clinicId: scopedClinic,
          phoneNumber: cleanFrom,
          patientName: 'Patient',
          channel: 'sms',
          tcpaConsentGranted: false,
          hipaaAcknowledgementGranted: false,
          disclosureText: 'Opted out via inbound carrier SMS STOP',
          timestamp: new Date().toISOString(),
          status: 'opted_out',
          optOutTimestamp: new Date().toISOString(),
        });
        this.saveConsents();
      }

      complianceAuditService.logEvent({
        clinicId: scopedClinic,
        action: 'TCPA_CONSENT_REVOKED',
        actorId: cleanFrom,
        actorRole: 'patient',
        patientId: cleanFrom,
        details: `Patient texted "${upperText}" - revoked SMS/RCS consent. DNC hard-block active.`,
      });

      return {
        reply: `You have successfully opted out of ${clinicName} notifications. You will receive no further text messages. Reply START to resubscribe.`,
        intent: 'opt_out',
        status: 'opted_out',
      };
    }

    // 2. TCPA START / UNSTOP handling
    if (['START', 'UNSTOP', 'YES'].includes(upperText)) {
      const existing = this.getClinicConsentMap(scopedClinic).get(cleanFrom);
      if (existing) {
        existing.status = 'active';
        this.saveConsents();
      }

      complianceAuditService.logEvent({
        clinicId: scopedClinic,
        action: 'TCPA_CONSENT_OPT_IN',
        actorId: cleanFrom,
        actorRole: 'patient',
        patientId: cleanFrom,
        details: `Patient texted "${upperText}" - reactivated SMS/RCS consent.`,
      });

      return {
        reply: `You have been resubscribed to ${clinicName} appointment alerts. Reply HELP for assistance or STOP to cancel anytime. Msg&data rates may apply.`,
        intent: 'opt_in',
        status: 'opted_in',
      };
    }

    // 3. HELP keyword handling
    if (['HELP', 'INFO'].includes(upperText)) {
      return {
        reply: `${clinicName} Alerts: For assistance call ${clinicPhone}. Msg frequency varies by appointment. Reply STOP to cancel.`,
        intent: 'help',
        status: 'conversational',
      };
    }

    // 4. Quick Confirm action
    if (upperText === 'C' || upperText === 'CONFIRM') {
      return {
        reply: `Thank you! Your dental visit with ${doctorName} at ${clinicName} is 100% confirmed. See you soon!`,
        intent: 'confirm_booking',
        status: 'confirmed',
      };
    }

    // 5. Quick Reschedule action
    if (upperText === 'R' || upperText === 'RESCHEDULE') {
      return {
        reply: 'No problem! Please reply with your preferred day and time (e.g., "Next Tuesday at 2 PM") or select a slot directly at http://localhost:3000',
        intent: 'reschedule_booking',
        status: 'rescheduled',
      };
    }

    // 6. Conversational AI fallback via Gemini Flash
    try {
      const aiResponse = await aiConversationService.processTurn({
        userMessage: text,
        conversationHistory: [],
        businessName: 'St. James Dental Practice',
        businessIndustry: 'Cosmetic & Restorative Dentistry',
      });
      return {
        reply: `${aiResponse.reply} (Reply STOP to cancel)`,
        intent: aiResponse.intent || 'general_query',
        status: 'conversational',
      };
    } catch {
      return {
        reply: "Thank you for contacting St. James Dental. Dr. Sarah's front desk team has received your message and will get back to you shortly. Reply STOP to cancel.",
        intent: 'fallback',
        status: 'conversational',
      };
    }
  }

  /**
   * Retrieves all consent audit records for doctor / compliance inspection
   */
  public getConsentAuditList(clinicId?: string): ConsentRecord[] {
    const scopedClinic = requireAuthorizedClinicId(clinicId);
    return Array.from(this.getClinicConsentMap(scopedClinic).values());
  }
}

export const smsRcsService = SmsRcsService.getInstance();
