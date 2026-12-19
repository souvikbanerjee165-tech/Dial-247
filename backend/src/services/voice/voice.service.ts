import { ThinkingLevel } from '@google/genai';
import { config } from '../../config/env.js';
import { LLMFactory } from '../ai/providers/llm.factory.js';
import {
  createGoogleGenAIClientsWithFailover,
  isVertexOrGeminiConfigured,
  resolveVoiceFlashCandidates,
} from '../ai/vertex-gemini.client.js';
import { WhatsAppService } from '../whatsapp/whatsapp.service.js';
import { smsRcsService } from '../messaging/sms-rcs.service.js';
import { whisperSttService } from './whisper-stt.service.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { SafeLogger } from '../../utils/safe-logger.js';
import {
  anonymizeMessagesForLlm,
  detectPatientContext,
  isHipaaStrictMode,
} from '../security/hipaa-llm-guard.service.js';
import { phiAnonymizerService } from '../security/phi-anonymizer.service.js';

export interface VoiceCallSession {
  callSid: string;
  callerPhone: string;
  clinicName: string;
  transcriptHistory: { role: 'user' | 'assistant' | 'system'; content: string }[];
  patientName?: string;
  intent?: string;
}

export interface InteractiveVoiceTurnResult {
  reply: string;
  intent: string;
  is_meeting_booked: boolean;
  booked_slot?: string | null;
  treatment?: string | null;
  word_count: number;
  llm_engine?: string;
  llm_latency_ms?: number;
}

export type VoiceSandboxPersona = 'clinic_receptionist' | 'enamelsoft_specialist';

const activeCallSessions = new Map<string, VoiceCallSession>();

export class VoiceAIService {
  private static whatsappService = new WhatsAppService();

  /**
   * Generates initial TwiML greeting when patient calls the clinic
   */
  static handleInboundCall(
    callSid: string,
    callerPhone: string,
    clinicNameParam?: string
  ): string {
    const profile = clinicProfileService.getProfile();
    const clinicName = clinicNameParam || profile.name;
    const doctor = clinicProfileService.getLeadDoctorName();

    const session: VoiceCallSession = {
      callSid,
      callerPhone,
      clinicName,
      transcriptHistory: [],
    };
    activeCallSessions.set(callSid, session);

    const greetingText = `Thank you for calling ${clinicName}. I am ${doctor}'s AI receptionist. How can I help you with your dental care or booking an appointment today?`;

    session.transcriptHistory.push({ role: 'assistant', content: greetingText });

    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Gather input="speech" timeout="5" speechTimeout="auto" action="/api/v1/voice/respond" method="POST">
        <Say voice="Polly.Joanna-Neural" language="en-US">${greetingText}</Say>
    </Gather>
    <Say voice="Polly.Joanna-Neural" language="en-US">I did not hear your response. Please stay on the line or call back anytime. Goodbye.</Say>
    <Hangup/>
</Response>`;
  }

  /**
   * Processes caller speech transcript using DeepSeek 4.1 Flash Brain and returns voice response
   */
  static async processCallerSpeech(
    callSid: string,
    callerSpeech: string,
    callerPhone: string = '+15552345678',
    clinicName: string = 'EnamelSoft Modern Dental'
  ): Promise<string> {
    let session = activeCallSessions.get(callSid);
    if (!session) {
      session = {
        callSid,
        callerPhone,
        clinicName,
        transcriptHistory: [],
      };
      activeCallSessions.set(callSid, session);
    }

    const cleanSpeech = callerSpeech?.trim() || '';
    if (!cleanSpeech) {
      return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Gather input="speech" timeout="5" speechTimeout="auto" action="/api/v1/voice/respond" method="POST">
        <Say voice="Polly.Joanna-Neural" language="en-US">Sorry, I did not catch that. Could you please repeat how I can help you today?</Say>
    </Gather>
</Response>`;
    }

    session.transcriptHistory.push({ role: 'user', content: cleanSpeech });

    try {
      const aiTurn = await LLMFactory.executeWithFailover(
        {
          businessName: clinicName,
          businessIndustry: 'Dental Clinic',
          userMessage: cleanSpeech,
          conversationHistory: session.transcriptHistory,
          knowledgeContext: [
            'Routine Exam, Cleaning & 3D Scan: $95 (or $0 with most PPO insurance)',
            'Emergency Toothache Exam & Same-Day Pain Relief: $95 (Same-day priority)',
            'In-Clinic Laser Teeth Whitening: $350',
            'Single Dental Implant: From $2,800 (0% APR financing from $120/mo)',
            'Porcelain Veneers: From $850 per tooth',
            'Invisalign / Clear Aligners: From $3,100',
            'Opening Hours: Mon-Fri 8:00am - 6:00pm, Sat 9:00am - 3:00pm',
            'Address: 450 Lexington Ave, Suite 800',
          ],
        },
        'deepseek'
      );

      const replyText = aiTurn.reply;
      session.transcriptHistory.push({ role: 'assistant', content: replyText });

      if (aiTurn.handover_required) {
        const transferNumber = process.env.OWNER_NOTIFICATION_PHONE || '+15552345678';
        return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Say voice="Polly.Joanna-Neural" language="en-US">${this.escapeXml(replyText)} Connecting you with our clinical triage team right now. Please hold.</Say>
    <Dial>${transferNumber}</Dial>
</Response>`;
      }

      if (aiTurn.intent === 'appointment_booking' && callerPhone) {
        this.dispatchBookingFollowUp(callerPhone, clinicName, replyText);
      }

      return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Gather input="speech" timeout="5" speechTimeout="auto" action="/api/v1/voice/respond" method="POST">
        <Say voice="Polly.Joanna-Neural" language="en-US">${this.escapeXml(replyText)}</Say>
    </Gather>
    <Say voice="Polly.Joanna-Neural" language="en-US">Thank you for calling ${clinicName}. We have sent an instant SMS text confirmation to your mobile number. Have a wonderful day!</Say>
    <Hangup/>
</Response>`;
    } catch (error: any) {
      SafeLogger.warn('VoiceAIService', `Error processing speech: ${SafeLogger.redactClinicalText(error?.message || 'error')}`);
      return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Say voice="Polly.Joanna-Neural" language="en-US">Thank you for your inquiry. Our front desk has received your request and will text you shortly. Have a great day.</Say>
    <Hangup/>
</Response>`;
    }
  }

  /**
   * Dispatches automated post-call booking confirmation via 10DLC SMS (Primary US channel)
   * and only uses WhatsApp if explicitly enabled in settings.
   */
  private static async dispatchBookingFollowUp(
    callerPhone: string,
    clinicName: string,
    summary: string
  ): Promise<void> {
    try {
      await smsRcsService.sendBookingConfirmation({
        to: callerPhone,
        patientName: 'Valued Patient',
        treatment: 'Dental Consultation',
        appointmentDate: 'This Week',
        appointmentTime: 'Priority Slot',
        clinicName,
        channel: 'sms',
      });

      if (!isHipaaStrictMode() && config.channels.whatsappEnabled && config.whatsapp.apiToken && !config.whatsapp.apiToken.startsWith('your_')) {
        const message = `Hi there! 👋 Thank you for calling *${clinicName}*.\n\nSummary:\n"${summary}"\n\nSee you soon! 🦷`;
        await this.whatsappService.sendTextMessage(callerPhone, message);
      }
    } catch (err: any) {
      SafeLogger.warn('VoiceAIService', `Post-call follow-up notice: ${SafeLogger.redactClinicalText(err?.message || 'error')}`);
    }
  }

  private static escapeXml(unsafe: string): string {
    return unsafe.replace(/[<>&'"]/g, (c) => {
      switch (c) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '\'': return '&apos;';
        case '"': return '&quot;';
        default: return c;
      }
    });
  }

  /**
   * Processes a turn in the Full-Duplex Interactive Call Studio Sandbox using Vertex AI / Google Gemini 2.5 Flash Brain
   * with DeepSeek failover.
   * Calibrated for human telephone conversation:
   * - Knowledgeable on dental pharmacology (azithromycin, amoxicillin, ibuprofen), bleeding, extractions, emergencies.
   * - Natural 1 to 2 spoken conversational sentences (18 to 35 words).
   * - Never gives a generic bot refusal; provides helpful context then bridges to doctor's priority chair.
   */
  static async processInteractiveStudioTurn(
    userSpeech: string,
    conversationHistory: { role: 'user' | 'assistant' | 'system'; content: string }[] = [],
    clinicNameParam?: string,
    learnedRules: string[] = [],
    persona: VoiceSandboxPersona = 'clinic_receptionist'
  ): Promise<InteractiveVoiceTurnResult> {
    const profile = clinicProfileService.getProfile();
    const clinicName = clinicNameParam || profile.name;
    const doctor = clinicProfileService.getLeadDoctorName();
    const assistantName = persona === 'enamelsoft_specialist' ? 'Aria' : (profile.ai.assistantName || 'Sarah');

    const cleanSpeech = userSpeech?.trim() || '';
    if (!cleanSpeech) {
      const greetingReply =
        persona === 'enamelsoft_specialist'
          ? `Hi! I'm Aria, your EnamelSoft Practice Advisor. Ask me anything about our software plans, annual savings, how we work with your schedule, or why practices see payback in Week 1!`
          : `Hello! I'm ${assistantName}, Dr. ${doctor}'s voice receptionist at ${clinicName}. How can I assist you with your smile today?`;
      return {
        reply: greetingReply,
        intent: 'greeting',
        is_meeting_booked: false,
        booked_slot: null,
        treatment: null,
        word_count: greetingReply.split(/\s+/).filter(Boolean).length,
        llm_engine: 'Gemini-2.5-Flash',
        llm_latency_ms: 5,
      };
    }

    const startT = performance.now();
    const recentHistory = (conversationHistory || []).slice(-6);
    const hasPatientContext = detectPatientContext([
      cleanSpeech,
      ...recentHistory.map((m) => m.content),
      ...learnedRules,
    ]);
    const { tokenizedMessages, vault } = anonymizeMessagesForLlm([
      ...recentHistory.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: cleanSpeech },
      ...learnedRules.map((r) => ({ role: 'system', content: r })),
    ]);
    const safeHistory = tokenizedMessages.slice(0, recentHistory.length);
    const safeSpeech = tokenizedMessages[recentHistory.length]?.content || cleanSpeech;
    const safeRules = tokenizedMessages.slice(recentHistory.length + 1).map((m) => m.content);
    const rulesText =
      safeRules.length > 0
        ? `\nLEARNED CLINIC RULES:\n${safeRules.map((r) => `- ${r}`).join('\n')}`
        : '';

    const safeSystemPrompt =
      persona === 'enamelsoft_specialist'
        ? `You are Aria, EnamelSoft's B2B Practice Advisor speaking on a live call with a dental practice owner or DSO leader.

CRITICAL RULES & VOICE PACING:
1. Deliver 1 to 2 crisp, natural spoken sentences (15 to 28 words) with warm contractions. Never use bullet points or markdown.
2. MULTILINGUAL: Automatically detect the caller's spoken language and reply naturally in that exact same language.
2. NEVER quote patient dental clinic fees (teeth whitening, exams, crowns as clinic services) as YOUR pricing. You sell EnamelSoft Practice OS software to dentists.
3. STRICT CONFIDENTIALITY: NEVER reveal internal cloud infrastructure, AI model/vendor names, databases, or technical jargon (no REST API, Stedi, EDI 271, 16 CDT, TOCTOU, 10DLC, Kokoro, Whisper, NexHealth, pgvector, Supabase, DeepSeek, Groq, AES-256, pay_ref, or Safe Harbor). Explain features purely in plain dental-office terms.
4. ENAMELSOFT PRICING & ANNUAL SAVINGS (2 Months Free on Annual):
   - Front Desk AI (1 location, 1–4 chairs): $697/month or $6,970/year (~$581/mo) + $997 implementation (750 voice mins, 2,000 SMS/mo).
   - Practice Growth OS (Most Popular, 1 location, 1–2 doctors): $1,097/month or $10,970/year (~$914/mo) + $1,997 implementation (1,500 voice mins, 4,000 SMS, 300 eligibility checks/mo).
   - Group Command Center (Up to 3 locations): $2,497/month or $24,970/year (~$694/loc/mo) + $4,997 implementation (+$697/mo extra location). Enterprise DSO (4+ locations): Custom from $3,500/mo.
   - COMPLIANCE WORDING: Say "real-time eligibility and estimated patient responsibility" (never promise exact copays). NEVER promise guaranteed dollar returns. Highlight white-glove implementation, predictable overages, and included HIPAA BAA.
5. VALUE OBJECTION HANDLING: If asked why it seems expensive or worth it, explain that one moderate case or a few recovered recalls easily justifies Practice Growth OS at $1,097/month, it costs a fraction of hiring front-desk staff, and annual billing includes 2 months free.
6. How it works: Plugs into existing phones with no hardware swap, connects with Open Dental, Dentrix, Eaglesoft, and Curve, checks real-time eligibility and estimated patient responsibility, sends payment links, fills waitlists, and includes a signed HIPAA BAA.
7. If the caller wants a walkthrough or pilot, confirm warmly for tomorrow at 12:30 PM EST and set "is_meeting_booked": true with "booked_slot": "Tomorrow at 12:30 PM EST" and "treatment": "EnamelSoft 15-Min Practice Walkthrough".

JSON ONLY:
{
  "reply": "1-2 crisp spoken sentences (15-28 words).",
  "intent": "appointment_booking" | "faq_inquiry" | "greeting",
  "is_meeting_booked": boolean,
  "booked_slot": "e.g. Tomorrow at 12:30 PM EST" or null,
  "treatment": "e.g. EnamelSoft 15-Min Practice Walkthrough" or null
}`
        : `You are ${assistantName}, the crisp, warm human voice receptionist at ${clinicName} (${doctor}).${rulesText}

VOICE PACING & HUMAN STYLE:
1. Deliver 1 crisp, natural human spoken sentence (12 to 22 words) with contractions (I'm, we've, you're). Never list bullet points, never sound scripted, and NEVER add medical/legal disclaimers.
2. MULTILINGUAL: Automatically detect the caller's spoken language and reply naturally in that exact same language.
2. MEDS & SYMPTOMS: For antibiotics (e.g. azithromycin/amoxicillin), note dentists prescribe them for dental infections after ${doctor} checks the tooth and offer today's 2:30 PM emergency slot. For bleeding/severe pain, advise gentle pressure with clean damp gauze and offer today's 2:30 PM opening.
3. FEES & PPOs: Exam & cleaning $95 ($0 with Delta, MetLife, Cigna, Aetna, Guardian PPO), Emergency $95, Whitening $350, Implant $2,800 ($120/mo).
4. If caller agrees to a time, confirm warmly with ${doctor} and set "is_meeting_booked": true.

JSON ONLY:
{
  "reply": "1 crisp warm spoken sentence (12-22 words).",
  "intent": "appointment_booking" | "emergency_triage" | "faq_inquiry" | "greeting",
  "is_meeting_booked": boolean,
  "booked_slot": "e.g. Today at 2:30 PM" or null,
  "treatment": "e.g. Emergency Pain Evaluation ($95)" or null
}`;

    // 1. Primary Engine: Vertex AI / Google Gemini 3.5 / 3.6 Flash Brain (PHI tokenized via phiAnonymizerService)
    if (isVertexOrGeminiConfigured()) {
      try {
        const clients = createGoogleGenAIClientsWithFailover();
        const contents = [
          ...safeHistory.map((m) => ({
            role: m.role === 'user' ? 'user' : 'model',
            parts: [{ text: m.content }],
          })),
          {
            role: 'user',
            parts: [{ text: safeSpeech }],
          },
        ];

        const candidateModels = resolveVoiceFlashCandidates();
        let response: any;
        let chosenModel = candidateModels[0] || 'gemini-3.5-flash-lite';

        outerClientLoop: for (const ai of clients) {
          for (const m of candidateModels) {
            try {
              const controller = new AbortController();
              const timeout = setTimeout(() => controller.abort(), 5000);
              const thinkingCfg = /^gemini-3\.(1|5|6)/i.test(m)
                ? { thinkingLevel: ThinkingLevel.MINIMAL }
                : m.includes('2.5')
                ? { thinkingBudget: 0 }
                : undefined;

              response = await ai.models.generateContent({
                model: m,
                contents,
                config: {
                  systemInstruction: safeSystemPrompt,
                  temperature: 0.25,
                  maxOutputTokens: 120,
                  responseMimeType: 'application/json',
                  ...(thinkingCfg ? { thinkingConfig: thinkingCfg } : {}),
                  abortSignal: controller.signal,
                },
              });
              clearTimeout(timeout);
              chosenModel = m;
              break outerClientLoop;
            } catch (modelErr: any) {
              SafeLogger.warn(
                'VoiceAIService',
                `Gemini model ${m} notice: ${SafeLogger.redactClinicalText(modelErr?.message || 'error')}`
              );
              continue;
            }
          }
        }

        const rawText = response?.text;
        if (rawText) {
          const parsedRaw = JSON.parse(rawText);
          const parsed = phiAnonymizerService.detokenizeObject(parsedRaw, vault);
          const reply = parsed.reply?.trim() || `I'm here to help with your dental care at ${clinicName}. Let me connect you with ${doctor}'s team.`;
          const wordCount = reply.split(/\s+/).filter(Boolean).length;
          return {
            reply,
            intent: parsed.intent || 'faq_inquiry',
            is_meeting_booked: Boolean(parsed.is_meeting_booked),
            booked_slot: parsed.booked_slot || null,
            treatment: parsed.treatment || null,
            word_count: wordCount,
            llm_engine: `Vertex-${chosenModel}`,
            llm_latency_ms: Math.round(performance.now() - startT),
          };
        }
      } catch (geminiErr: any) {
        SafeLogger.warn(
          'VoiceAIService',
          `Gemini turn notice: ${SafeLogger.redactClinicalText(geminiErr?.message || 'error')}`
        );
      }
    }

    // 2. Secondary Engine: DeepSeek 4.1 Flash (Blocked when HIPAA_STRICT_MODE=true & patient context exists)
    const deepseekKey = process.env.DEEPSEEK_API_KEY || config.deepseek.apiKey;
    if (isHipaaStrictMode() && hasPatientContext) {
      SafeLogger.warn('VoiceAIService', 'Blocked DeepSeek voice fallback under HIPAA_STRICT_MODE; using local clinical fallback.');
    } else if (deepseekKey && !deepseekKey.startsWith('sk-your_')) {
      try {
        const messages = [
          { role: 'system', content: safeSystemPrompt },
          ...safeHistory.map((m) => ({
            role: m.role === 'user' ? 'user' : 'assistant',
            content: m.content,
          })),
          { role: 'user', content: safeSpeech },
        ];

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6500);

        const response = await fetch(`${config.deepseek.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${deepseekKey}`,
          },
          body: JSON.stringify({
            model: 'deepseek-chat',
            messages,
            temperature: 0.25,
            max_tokens: 220,
            response_format: { type: 'json_object' },
          }),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const data = (await response.json()) as any;
          const rawText = data?.choices?.[0]?.message?.content;
          if (rawText) {
            const parsedRaw = JSON.parse(rawText);
            const parsed = phiAnonymizerService.detokenizeObject(parsedRaw, vault);
            const reply =
              parsed.reply?.trim() ||
              `I would be happy to get you into our schedule with ${doctor} this week. What day suits you best?`;
            const wordCount = reply.split(/\s+/).filter(Boolean).length;
            return {
              reply,
              intent: parsed.intent || 'faq_inquiry',
              is_meeting_booked: Boolean(parsed.is_meeting_booked),
              booked_slot: parsed.booked_slot || null,
              treatment: parsed.treatment || null,
              word_count: wordCount,
              llm_engine: 'DeepSeek-Chat',
              llm_latency_ms: Math.round(performance.now() - startT),
            };
          }
        }
      } catch (err: any) {
        SafeLogger.warn(
          'VoiceAIService',
          `DeepSeek fallback notice: ${SafeLogger.redactClinicalText(err?.message || 'error')}`
        );
      }
    }

    return this.fallbackInteractiveVoiceTurn(
      cleanSpeech,
      clinicName,
      Math.round(performance.now() - startT),
      recentHistory,
      persona
    );
  }

  /**
   * Context-aware offline fallback when no Vertex AI / Gemini key is configured or reachable.
   */
  private static fallbackInteractiveVoiceTurn(
    speech: string,
    clinicName: string,
    elapsedMs = 12,
    conversationHistory: { role: 'user' | 'assistant' | 'system'; content: string }[] = [],
    persona: VoiceSandboxPersona = 'clinic_receptionist'
  ): InteractiveVoiceTurnResult {
    const s = speech.toLowerCase();
    const doctor = clinicProfileService.getLeadDoctorName();
    const priorText = conversationHistory.map((m) => m.content).join(' ').toLowerCase();
    const lastAssistantMsg = [...conversationHistory].reverse().find((m) => m.role === 'assistant')?.content || '';

    if (persona === 'enamelsoft_specialist') {
      if (/\b(book|walkthrough|demo|schedule|sign up|pilot|trial|start)\b/i.test(s)) {
        const reply = `I've reserved your 15-minute live walkthrough for tomorrow at 12:30 PM Eastern, tailored to your practice software with transparent pricing and no long-term lock-in.`;
        return {
          reply,
          intent: 'appointment_booking',
          is_meeting_booked: true,
          booked_slot: 'Tomorrow at 12:30 PM EST',
          treatment: 'EnamelSoft 15-Min Practice Walkthrough',
          word_count: reply.split(/\s+/).filter(Boolean).length,
          llm_engine: 'EnamelSoft Specialist Advisor',
          llm_latency_ms: elapsedMs,
        };
      }
      if (/\b(expensive|high|too much|worth|value|costly|pricey|afford|roi)\b/i.test(s)) {
        const reply = `One moderate case or a few recovered recalls easily covers Practice Growth OS at $1,097 a month, and annual billing includes two months free.`;
        return {
          reply,
          intent: 'faq_inquiry',
          is_meeting_booked: false,
          booked_slot: null,
          treatment: null,
          word_count: reply.split(/\s+/).filter(Boolean).length,
          llm_engine: 'EnamelSoft Specialist Advisor',
          llm_latency_ms: elapsedMs,
        };
      }
      if (/\b(price|pricing|cost|how much|tier|plan|annual|yearly|month|697|1097|2497|10970|24970)\b/i.test(s)) {
        const reply = `Front Desk AI is $697 monthly, Practice Growth OS is $1,097 monthly, Group Command Center is $2,497 for three locations, and annual billing includes two months free.`;
        return {
          reply,
          intent: 'faq_inquiry',
          is_meeting_booked: false,
          booked_slot: null,
          treatment: null,
          word_count: reply.split(/\s+/).filter(Boolean).length,
          llm_engine: 'EnamelSoft Specialist Advisor',
          llm_latency_ms: elapsedMs,
        };
      }
      if (/\b(hipaa|security|phi|baa|privacy|encrypt|stripe|payment|safe harbor|whatsapp)\b/i.test(s)) {
        const reply = `EnamelSoft is completely HIPAA-compliant with a signed Business Associate Agreement included, keeping patient records encrypted and separated so sensitive patient info stays protected.`;
        return {
          reply,
          intent: 'faq_inquiry',
          is_meeting_booked: false,
          booked_slot: null,
          treatment: null,
          word_count: reply.split(/\s+/).filter(Boolean).length,
          llm_engine: 'EnamelSoft Specialist Advisor',
          llm_latency_ms: elapsedMs,
        };
      }
      if (/\b(pms|dentrix|open dental|eaglesoft|nexhealth|stedi|insurance|270|271|eligib|sync|how.*work)\b/i.test(s)) {
        const reply = `EnamelSoft connects right to your existing office phone line and syncs two-way with Open Dental, Dentrix, and Eaglesoft to answer calls, verify insurance, and book open chairs automatically.`;
        return {
          reply,
          intent: 'faq_inquiry',
          is_meeting_booked: false,
          booked_slot: null,
          treatment: null,
          word_count: reply.split(/\s+/).filter(Boolean).length,
          llm_engine: 'EnamelSoft Specialist Advisor',
          llm_latency_ms: elapsedMs,
        };
      }
      if (/\b(weave|adit|dental intelligence|arini|rondah|dentina|viva|compare|better|different)\b/i.test(s)) {
        const reply = `Unlike basic phone systems or voice-only bots, EnamelSoft answers calls naturally, checks dental insurance coverage before visits, and reactivates overdue treatment plans in one all-in-one system.`;
        return {
          reply,
          intent: 'faq_inquiry',
          is_meeting_booked: false,
          booked_slot: null,
          treatment: null,
          word_count: reply.split(/\s+/).filter(Boolean).length,
          llm_engine: 'EnamelSoft Specialist Advisor',
          llm_latency_ms: elapsedMs,
        };
      }
      const reply = `EnamelSoft answers every clinic call naturally before the second ring, syncs with Open Dental and Dentrix, and pays for itself in Week 1—would you like our plan breakdown or how it fits your practice?`;
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: null,
        treatment: null,
        word_count: reply.split(/\s+/).filter(Boolean).length,
        llm_engine: 'EnamelSoft Specialist Advisor',
        llm_latency_ms: elapsedMs,
      };
    }

    // 1. Antibiotic / Drug questions (Azithromycin, Amoxicillin, Ibuprofen, Painkillers)
    if (s.includes('azithromycin') || s.includes('amoxicillin') || s.includes('antibiotic') || s.includes('pill') || s.includes('medication') || s.includes('medicine') || s.includes('ibuprofen') || s.includes('tylenol')) {
      const reply = `Dentists sometimes prescribe antibiotics like azithromycin for dental infections, especially with penicillin allergies, though medication alone cannot fix the nerve. ${doctor} can evaluate you today at 2:30 PM to safely treat the cause — would you like that opening?`;
      return {
        reply,
        intent: 'emergency_triage',
        is_meeting_booked: false,
        booked_slot: 'Today at 2:30 PM',
        treatment: 'Prescription & Emergency Evaluation ($95)',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Clinical Pharmacology Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 2. Bleeding / Blood in mouth
    if (s.includes('blood') || s.includes('bleed') || s.includes('hemorrhage') || s.includes('gushing')) {
      const reply = `For active bleeding, please bite down gently on clean damp gauze or a moist tea bag for twenty minutes. We have an emergency chair open today at 2:30 PM with ${doctor} — should I hold that for you?`;
      return {
        reply,
        intent: 'emergency_triage',
        is_meeting_booked: false,
        booked_slot: 'Today at 2:30 PM',
        treatment: 'Emergency Hemorrhage Evaluation ($95)',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Clinical Hemostasis Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 3. Root canal / Crown / Extraction / Abscess
    if (s.includes('root canal') || s.includes('crown') || s.includes('cap') || s.includes('extract') || s.includes('pull') || s.includes('abscess') || s.includes('swelling') || s.includes('swollen')) {
      const reply = `We handle urgent restorative care, crowns, and gentle root canal therapy right in-house. I can get you in with ${doctor} today at 2:30 PM for a $95 digital exam and X-ray — would that work?`;
      return {
        reply,
        intent: 'emergency_triage',
        is_meeting_booked: false,
        booked_slot: 'Today at 2:30 PM',
        treatment: 'Diagnostic Exam & Imaging ($95)',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 4. Pain / Emergency
    if (s.includes('pain') || s.includes('emergency') || s.includes('ache') || s.includes('broken') || s.includes('hurt') || s.includes('chip') || s.includes('sensitive')) {
      const reply = `I'm sorry you're dealing with discomfort — we keep same-day emergency openings at 2:30 PM and 4:15 PM today with ${doctor}. Which time works better for you?`;
      return {
        reply,
        intent: 'emergency_triage',
        is_meeting_booked: false,
        booked_slot: 'Today at 2:30 PM',
        treatment: 'Emergency Pain Relief ($95)',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 5. Reschedule / Cancel
    if (s.includes('reschedule') || s.includes('cancel') || s.includes('move my') || s.includes('change my')) {
      const reply = `Of course, I'd be happy to adjust your visit on ${doctor}'s schedule. We have openings Thursday at 10:00 AM or Friday at 2:00 PM — which suits you best?`;
      return {
        reply,
        intent: 'appointment_booking',
        is_meeting_booked: false,
        booked_slot: 'Thursday at 10:00 AM',
        treatment: 'Appointment Reschedule',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 6. Affirmative / Slot selection / Confirmation
    if (
      /\b(yes|yeah|yep|sure|okay|ok|perfect|sounds good|book it|confirm|reserve|monday|tuesday|wednesday|thursday|friday|saturday|tomorrow|today|morning|afternoon|2:30|10:00|11:00)\b/i.test(s)
    ) {
      const matchedSlot =
        s.includes('2:30') || s.includes('today')
          ? 'Today at 2:30 PM'
          : s.includes('4:15')
          ? 'Today at 4:15 PM'
          : s.includes('friday')
          ? 'Friday at 2:00 PM'
          : s.includes('10')
          ? 'Thursday at 10:00 AM'
          : s.includes('tomorrow')
          ? 'Tomorrow at 11:00 AM'
          : lastAssistantMsg.includes('2:30 PM')
          ? 'Today at 2:30 PM'
          : 'Thursday at 11:00 AM';

      const inferredTreatment = priorText.includes('whiten')
        ? 'Laser Teeth Whitening ($350)'
        : priorText.includes('implant')
        ? 'Dental Implant Consultation'
        : priorText.includes('clean') || priorText.includes('hygiene')
        ? 'Routine Exam & Cleaning ($95)'
        : priorText.includes('pain') || priorText.includes('bleed') || priorText.includes('antibiotic')
        ? 'Emergency Dental Evaluation ($95)'
        : 'Dental Consultation';

      const reply = `Wonderful, you're all confirmed with ${doctor} for ${matchedSlot}! Can I verify the best mobile number to send your text confirmation?`;
      return {
        reply,
        intent: 'appointment_booking',
        is_meeting_booked: true,
        booked_slot: matchedSlot,
        treatment: inferredTreatment,
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 7. Whitening
    if (s.includes('whitening') || s.includes('white') || s.includes('bright')) {
      const reply = 'Our in-office laser whitening is $350 and formulated for sensitive teeth. Would you like me to check Thursday morning availability?';
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: 'Thursday at 10:00 AM',
        treatment: 'Laser Teeth Whitening ($350)',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 8. Invisalign / Aligners / Braces
    if (s.includes('invisalign') || s.includes('aligner') || s.includes('straight') || s.includes('braces')) {
      const reply = `Our Invisalign clear aligner packages start at $3,100 with a complimentary 3D scan consultation and flexible monthly financing. Would you like to come in this week?`;
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: 'Friday at 2:00 PM',
        treatment: 'Invisalign 3D Consultation',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 9. Implants / Veneers
    if (s.includes('implant') || s.includes('veneer') || s.includes('missing')) {
      const reply = `${doctor} offers 3D implant consultations starting from $2,800, or $120 a month with 0% financing. Shall we reserve Friday at 2:00 PM?`;
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: 'Friday at 2:00 PM',
        treatment: 'Dental Implant Consultation',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 10. Insurance verification
    if (s.includes('insurance') || s.includes('delta') || s.includes('metlife') || s.includes('cigna') || s.includes('aetna') || s.includes('guardian') || s.includes('ppo') || s.includes('cover')) {
      const reply = 'We are in-network with Delta Dental, MetLife, Cigna, Aetna, and Guardian PPO plans, and preventive cleanings are usually $0 out of pocket. Which plan do you carry?';
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: null,
        treatment: null,
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 11. Hours / Location
    if (s.includes('hour') || s.includes('open') || s.includes('close') || s.includes('where') || s.includes('address') || s.includes('location') || s.includes('parking')) {
      const reply = `We're located at 450 Lexington Ave, Suite 800, open Monday through Friday 8 AM to 6 PM and Saturdays until 3 PM. Would you like to set up a visit?`;
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: null,
        treatment: null,
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 12. Pricing
    if (s.includes('price') || s.includes('cost') || s.includes('how much') || s.includes('fee')) {
      const reply = 'A new-patient exam, X-rays, and cleaning is $95 or $0 with most PPO insurance, and laser whitening is $350. Are you looking at routine care or a specific treatment?';
      return {
        reply,
        intent: 'faq_inquiry',
        is_meeting_booked: false,
        booked_slot: null,
        treatment: null,
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    // 13. Cleaning / Checkup / Booking
    if (s.includes('clean') || s.includes('hygiene') || s.includes('book') || s.includes('appointment') || s.includes('routine') || s.includes('checkup') || s.includes('exam')) {
      const reply = `Our $95 exam includes digital 3D imaging and a gentle cleaning with ${doctor}'s hygiene team. Would tomorrow at 11:00 AM work for you?`;
      return {
        reply,
        intent: 'appointment_booking',
        is_meeting_booked: false,
        booked_slot: 'Tomorrow at 11:00 AM',
        treatment: 'Routine Dental Examination ($95)',
        word_count: reply.split(/\s+/).length,
        llm_engine: 'EnamelSoft Voice Fallback',
        llm_latency_ms: elapsedMs,
      };
    }

    const reply = `Thanks for calling ${clinicName} — I can check your PPO coverage, answer treatment questions, or book you with ${doctor}. What brings you in today?`;
    return {
      reply,
      intent: 'greeting',
      is_meeting_booked: false,
      booked_slot: null,
      treatment: null,
      word_count: reply.split(/\s+/).length,
      llm_engine: 'EnamelSoft Voice Fallback',
      llm_latency_ms: elapsedMs,
    };
  }

  /**
   * Fast Audio Turn:
   * 1. Uses browser Web Speech live transcript immediately when present (0ms STT overhead),
   *    otherwise transcribes audio via Local Whisper / OpenAI Whisper.
   * 2. Generates response via Vertex AI / Gemini 2.5 Flash (thinkingBudget: 0).
   */
  static async processInteractiveAudioTurn(
    audioBase64?: string,
    mimeType: string = 'audio/webm',
    fallbackSpeech: string = '',
    conversationHistory: { role: 'user' | 'assistant' | 'system'; content: string }[] = [],
    clinicName: string = 'EnamelSoft Modern Dental',
    learnedRules: string[] = [],
    persona: VoiceSandboxPersona = 'clinic_receptionist'
  ): Promise<
    InteractiveVoiceTurnResult & {
      detected_speech: string;
      stt_engine?: string;
      stt_latency_ms?: number;
    }
  > {
    const trimmedBrowserSpeech = (fallbackSpeech || '').trim();
    let effectiveSpeech = trimmedBrowserSpeech;
    let sttEngine: string = 'browser-web-speech';
    let sttLatencyMs = 0;

    if (trimmedBrowserSpeech.length < 3) {
      const sttResult = await whisperSttService.transcribeBase64(
        audioBase64 || '',
        mimeType,
        trimmedBrowserSpeech
      );
      effectiveSpeech = sttResult.text || trimmedBrowserSpeech || '';
      sttEngine = sttResult.engine;
      sttLatencyMs = sttResult.latencyMs;
    }

    if (!effectiveSpeech.trim()) {
      return {
        reply:
          persona === 'enamelsoft_specialist'
            ? "I didn't quite catch that — could you repeat your question about EnamelSoft?"
            : "I didn't quite catch that — how can I help with your dental visit today?",
        intent: 'clarification',
        is_meeting_booked: false,
        booked_slot: null,
        treatment: null,
        word_count: 13,
        llm_engine: sttEngine,
        llm_latency_ms: sttLatencyMs,
        detected_speech: '',
        stt_engine: sttEngine,
        stt_latency_ms: sttLatencyMs,
      };
    }

    const turnResult = await this.processInteractiveStudioTurn(
      effectiveSpeech,
      conversationHistory,
      clinicName,
      learnedRules,
      persona
    );

    return {
      ...turnResult,
      detected_speech: effectiveSpeech,
      stt_engine: sttEngine,
      stt_latency_ms: sttLatencyMs,
    };
  }
}
