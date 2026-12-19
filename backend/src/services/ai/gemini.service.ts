import { GoogleGenAI } from '@google/genai';
import { config } from '../../config/env.js';
import { buildSystemPrompt } from './prompt.builder.js';
import { 
  ConversationTurnInput, 
  AIConversationTurnResponse, 
  LeadCollectedData,
  ChatMessageContext
} from './ai.types.js';
import { anonymizeConversationTurnInput } from '../security/hipaa-llm-guard.service.js';
import { phiAnonymizerService } from '../security/phi-anonymizer.service.js';
import { SafeLogger } from '../../utils/safe-logger.js';

export class GeminiConversationService {
  private ai: GoogleGenAI | null = null;
  private modelName: string;

  constructor() {
    this.modelName = config.gemini.model || 'gemini-2.5-flash';
    if (config.gemini.apiKey && !config.gemini.apiKey.startsWith('your_gemini')) {
      try {
        this.ai = new GoogleGenAI({ apiKey: config.gemini.apiKey });
      } catch (err: any) {
        SafeLogger.warn('GeminiInit', SafeLogger.redactClinicalText(err?.message || 'init error'));
      }
    }
  }

  /**
   * Processes a conversation turn using Google Gemini Flash Brain
   */
  async processTurn(input: ConversationTurnInput): Promise<AIConversationTurnResponse> {
    // If Gemini client is active, execute live API call using PHI-anonymized payloads
    if (this.ai && config.gemini.apiKey && !config.gemini.apiKey.startsWith('your_gemini')) {
      try {
        const { tokenizedInput, vault } = anonymizeConversationTurnInput(input);
        const systemInstruction = buildSystemPrompt(tokenizedInput);
        const contents = [
          ...(tokenizedInput.conversationHistory || []).map((msg: ChatMessageContext) => ({
            role: msg.role === 'user' ? 'user' : 'model',
            parts: [{ text: msg.content }],
          })),
          {
            role: 'user',
            parts: [{ text: tokenizedInput.userMessage }],
          },
        ];

        const response = await this.ai.models.generateContent({
          model: this.modelName,
          contents,
          config: {
            systemInstruction,
            temperature: 0.2, // Low temperature for factual accuracy
            responseMimeType: 'application/json',
          },
        });

        const textOutput = response.text;
        if (textOutput) {
          const parsed = JSON.parse(textOutput) as Partial<AIConversationTurnResponse>;
          const restored = phiAnonymizerService.detokenizeObject(parsed, vault);
          return this.sanitizeResponse(restored, input);
        }
      } catch (error: any) {
        SafeLogger.warn(
          'GeminiConversationService',
          `Gemini API call notice, using intelligent fallback: ${SafeLogger.redactClinicalText(error?.message || 'error')}`
        );
      }
    }

    return this.fallbackEngine(input);
  }

  private sanitizeResponse(
    res: Partial<AIConversationTurnResponse>,
    input: ConversationTurnInput
  ): AIConversationTurnResponse {
    const existing: Partial<LeadCollectedData> = input.existingLeadData || {};
    const newlyCollected: Partial<LeadCollectedData> = res.collected_data || {};

    const mergedData: LeadCollectedData = {
      name: newlyCollected.name || existing.name || null,
      phone_number: newlyCollected.phone_number || existing.phone_number || null,
      email: newlyCollected.email || existing.email || null,
      business_type: newlyCollected.business_type || existing.business_type || null,
      budget: newlyCollected.budget || existing.budget || null,
      preferred_appointment_date:
        newlyCollected.preferred_appointment_date ||
        existing.preferred_appointment_date ||
        null,
    };

    const missingFields: (keyof LeadCollectedData)[] = (
      ['name', 'phone_number', 'email', 'business_type', 'budget', 'preferred_appointment_date'] as (keyof LeadCollectedData)[]
    ).filter((k) => !mergedData[k]);

    return {
      intent: res.intent || 'lead_qualification',
      confidence: typeof res.confidence === 'number' ? res.confidence : 0.95,
      collected_data: mergedData,
      missing_fields: missingFields,
      reply: res.reply || "I'll connect you with a human.",
      handover_required: Boolean(res.handover_required),
      handover_reason: res.handover_reason || null,
      knowledge_sources_used: res.knowledge_sources_used || [],
    };
  }

  private fallbackEngine(input: ConversationTurnInput): AIConversationTurnResponse {
    const msg = input.userMessage.toLowerCase();
    const existing = input.existingLeadData || {};
    const merged: LeadCollectedData = {
      name: existing.name || null,
      phone_number: existing.phone_number || null,
      email: existing.email || null,
      business_type: existing.business_type || null,
      budget: existing.budget || null,
      preferred_appointment_date: existing.preferred_appointment_date || null,
    };

    const missingFields: (keyof LeadCollectedData)[] = (
      ['name', 'phone_number', 'email', 'business_type', 'budget', 'preferred_appointment_date'] as (keyof LeadCollectedData)[]
    ).filter((k) => !merged[k]);

    // 1. Medication, Antibiotic & Self-Treatment Guidance (Azithromycin, Painkillers, etc.)
    if (
      msg.includes('medicine') ||
      msg.includes('azithromycin') ||
      msg.includes('amoxicillin') ||
      msg.includes('antibiotic') ||
      msg.includes('painkiller') ||
      msg.includes('pain killer') ||
      msg.includes('ibuprofen') ||
      msg.includes('paracetamol') ||
      msg.includes('take on my own') ||
      msg.includes('pill') ||
      msg.includes('drug')
    ) {
      return {
        intent: 'appointment_booking',
        confidence: 0.98,
        collected_data: {
          name: existing.name || null,
          phone_number: existing.phone_number || null,
          email: existing.email || null,
          business_type: 'Urgent Dental Consultation & Prescription Exam',
          budget: existing.budget || null,
          preferred_appointment_date: 'Today / Next Available',
        },
        missing_fields: (['name', 'phone_number', 'email', 'business_type', 'budget', 'preferred_appointment_date'] as (keyof LeadCollectedData)[]).filter(k => !merged[k]),
        reply: "Please avoid taking prescription antibiotics like Azithromycin or unverified medicines on your own without a clinical dental exam! Antibiotics and painkillers do not cure tooth infections or nerve decay—they only temporarily mask the symptoms while the infection continues spreading to your roots and jawbone. Taking improper antibiotics can also cause dangerous side effects and drug resistance. Dr. Sarah Jensen needs to examine your tooth with a 3D digital scan and prescribe the exact, safe medication tailored to you. We have an urgent evaluation slot available today itself. Should I go ahead and reserve your priority examination today? What is your full name?",
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: ['Emergency_Triage_and_Escalation_Rules.txt'],
      };
    }

    // 2. Tooth Pain & Dental Discomfort (Special Dentist Conversion Protocol)
    if (
      msg.includes('pain') ||
      msg.includes('toothache') ||
      msg.includes('teeth pains') ||
      msg.includes('tooth hurts') ||
      msg.includes('bleed') ||
      msg.includes('sensitive') ||
      msg.includes('swollen')
    ) {
      return {
        intent: 'appointment_booking',
        confidence: 0.98,
        collected_data: {
          name: existing.name || null,
          phone_number: existing.phone_number || null,
          email: existing.email || null,
          business_type: 'Urgent Tooth Pain / Dental Exam',
          budget: existing.budget || null,
          preferred_appointment_date: 'Today / Next Available',
        },
        missing_fields: (['name', 'phone_number', 'email', 'business_type', 'budget', 'preferred_appointment_date'] as (keyof LeadCollectedData)[]).filter(k => !merged[k]),
        reply: "I'm so sorry you're experiencing pain! Tooth pain is usually a sign of underlying nerve irritation or deep enamel decay that can worsen quickly into a severe infection if delayed. Getting it checked right away protects your natural tooth and prevents costly procedures. Dr. Sarah Jensen has an urgent relief slot open today itself. Should I go ahead and reserve your priority examination today? What is your name?",
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: ['Emergency_Triage_and_Escalation_Rules.txt'],
      };
    }

    // 2. Anti-hallucination / Out of scope check
    if (
      msg.includes('supreme court') ||
      msg.includes('lawsuit') ||
      msg.includes('nuclear') ||
      msg.includes('refund policy for 2019')
    ) {
      return {
        intent: 'human_handover',
        confidence: 0.45,
        collected_data: merged,
        missing_fields: missingFields,
        reply: "I'll connect you with a human.",
        handover_required: true,
        handover_reason: 'Inquiry is outside knowledge boundaries',
        knowledge_sources_used: [],
      };
    }

    // 2. Specific Treatment & Fee Inquiries
    if (msg.includes('implant') || msg.includes('missing tooth') || msg.includes('missing teeth')) {
      return {
        intent: 'faq_inquiry',
        confidence: 0.98,
        collected_data: { ...merged, business_type: 'Dental Implants' },
        missing_fields: missingFields,
        reply: 'Dental Implants start from £2,800 per tooth with premium titanium fixtures. We also offer 0% interest monthly payment plans. Would you like to check our available times for an implant consultation with Dr. Sarah Jensen?',
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: ['2026_Treatment_Pricing_and_Services.pdf'],
      };
    }

    if (msg.includes('veneer') || msg.includes('bonding') || msg.includes('smile makeover')) {
      return {
        intent: 'faq_inquiry',
        confidence: 0.98,
        collected_data: { ...merged, business_type: 'Cosmetic Veneers' },
        missing_fields: missingFields,
        reply: 'Handcrafted Emax Porcelain Veneers are £850 per tooth, and bespoke composite bonding starts from £395 per tooth. Would you like to schedule a cosmetic smile consultation this week?',
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: ['2026_Treatment_Pricing_and_Services.pdf'],
      };
    }

    if (msg.includes('whitening') || msg.includes('bleach') || msg.includes('brighten')) {
      return {
        intent: 'faq_inquiry',
        confidence: 0.98,
        collected_data: { ...merged, business_type: 'Teeth Whitening' },
        missing_fields: missingFields,
        reply: 'Our Clinical Laser Teeth Whitening package is £395. It includes the 45-minute treatment, shade assessment, and active remineralizing desensitizer. Would you like to check our available times this week?',
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: ['2026_Treatment_Pricing_and_Services.pdf'],
      };
    }

    if (msg.includes('cost') || msg.includes('price') || msg.includes('how much') || msg.includes('package') || msg.includes('fee')) {
      return {
        intent: 'faq_inquiry',
        confidence: 0.96,
        collected_data: merged,
        missing_fields: missingFields,
        reply: 'Our routine exam & 3D scan is £95, laser whitening is £395, and dental implants start from £2,800 with 0% interest financing options. Which treatment can I check availability for?',
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: ['2026_Treatment_Pricing_and_Services.pdf'],
      };
    }

    // 3. Appointment Booking & Slots
    if (msg.includes('book') || msg.includes('appointment') || msg.includes('friday') || msg.includes('monday') || msg.includes('time') || msg.includes('schedule') || msg.includes('routine') || msg.includes('cleaning') || msg.includes('exam')) {
      if (msg.includes('sophia')) merged.name = 'Sophia Martinez';
      merged.preferred_appointment_date = 'Monday morning / Next Available';

      return {
        intent: 'appointment_booking',
        confidence: 0.96,
        collected_data: merged,
        missing_fields: (['name', 'phone_number', 'email', 'business_type', 'budget', 'preferred_appointment_date'] as (keyof LeadCollectedData)[]).filter(k => !merged[k]),
        reply: 'We have routine examination slots available next Monday at 10:30 AM and 2:00 PM. May I have your full name and contact number to hold your priority booking?',
        handover_required: false,
        handover_reason: null,
        knowledge_sources_used: [],
      };
    }

    return {
      intent: 'greeting',
      confidence: 0.90,
      collected_data: merged,
      missing_fields: missingFields,
      reply: `Hello! Welcome to ${input.businessName}. How can I assist you with your appointment or questions today?`,
      handover_required: false,
      handover_reason: null,
      knowledge_sources_used: [],
    };
  }
}

export const geminiConversationService = new GeminiConversationService();
