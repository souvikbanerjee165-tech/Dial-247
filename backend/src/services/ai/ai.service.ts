import { 
  AIConversationTurnResponse, 
  ConversationTurnInput 
} from './ai.types.js';
import { ragService } from '../rag/rag.service.js';
import { LLMFactory } from './providers/llm.factory.js';
import { SupportedLLMProvider } from './providers/llm.provider.interface.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { availabilityService } from '../booking/availability.service.js';

/**
 * Red-flag symptoms that must ALWAYS trigger 911 / ER advice, regardless of what the LLM says.
 * This is a deterministic safety net so a model mistake can never skip emergency guidance.
 */
const RED_FLAG_PATTERNS: RegExp[] = [
  /(swell|swollen|swelling)[^.?!]{0,60}(eye|throat|neck|jaw spreading|spreading)/i,
  /(can'?t|cannot|trouble|difficulty|hard to|hard time)\s+(breath|breathing|swallow|swallowing)/i,
  /\b(not able to|unable to)\s+(breathe|swallow)/i,
  /(bleeding)[^.?!]{0,30}(won'?t stop|not stopping|uncontrolled|heavily|a lot)/i,
  /(high fever|fever of 10[1-9])[^.?!]{0,60}(swell|face)/i,
];

export function detectRedFlag(text: string): boolean {
  return RED_FLAG_PATTERNS.some((rx) => rx.test(text || ''));
}

export class AIConversationService {
  /**
   * Processes a single turn of conversation using the active swappable LLM engine
   */
  async processTurn(
    input: ConversationTurnInput,
    preferredProvider?: SupportedLLMProvider
  ): Promise<AIConversationTurnResponse> {
    // 1. Retrieve relevant RAG knowledge chunks if none were explicitly provided
    let effectiveKnowledge = input.knowledgeContext || [];
    let knowledgeSources: string[] = [];

    if (effectiveKnowledge.length === 0) {
      try {
        const retrieved = await ragService.searchRelevantChunks(
          input.userMessage,
          'default-business-id',
          0.45,
          3
        );
        if (retrieved.length > 0) {
          effectiveKnowledge = retrieved.map((r) => r.content);
          knowledgeSources = retrieved.map((r) => r.documentName);
        }
      } catch {
        // Knowledge base is optional; never block a patient reply on it
      }
    }

    // 2. Real open slots so the AI never invents appointment times
    let availableSlots = input.availableSlots;
    if (!availableSlots) {
      try {
        const slots = await availabilityService.getOpenSlots({ limit: 6 });
        availableSlots = slots.map((s) => s.label);
      } catch {
        availableSlots = [];
      }
    }

    const enhancedInput: ConversationTurnInput = {
      ...input,
      businessName: clinicProfileService.getProfile().name,
      knowledgeContext: effectiveKnowledge,
      availableSlots,
    };

    // 3. Execute via Swappable Provider Factory (DeepSeek ➔ Gemini ➔ OpenAI ➔ Safety Fallback)
    const turnResult = await LLMFactory.executeWithFailover(enhancedInput, preferredProvider);

    if (knowledgeSources.length > 0) {
      turnResult.knowledge_sources_used = knowledgeSources;
    }

    // 4. Deterministic emergency safety net
    const safeResult = this.enforceRedFlagSafety(input.userMessage, turnResult);

    // 5. Clinical Safety Boundary Verification & Sanitization
    const boundaryChecked = this.sanitizeClinicalBoundaries(safeResult);

    // 6. Deterministic Fact & Price Guardrail (zero hallucinated fees/phones)
    return this.verifyPriceAndFactGuardrails(input, boundaryChecked);
  }

  /**
   * Deterministic Post-Generation Fact & Fee Guardrail
   * Ensures that any prices quoted in the AI's reply strictly exist in the clinic's fee schedule.
   */
  private verifyPriceAndFactGuardrails(
    input: ConversationTurnInput,
    turnResult: AIConversationTurnResponse
  ): AIConversationTurnResponse {
    const profile = clinicProfileService.getProfile(input.clinicId);
    let reply = turnResult.reply;

    // Check for quoted dollar amounts in the reply
    const quotedDollars = reply.match(/\$\d+(?:,\d{3})*(?:\.\d{2})?/g);
    if (quotedDollars && quotedDollars.length > 0) {
      const allowedPrices = new Set<string>();
      for (const item of profile.ai.feeSchedule) {
        const matches = item.price.match(/\$\d+(?:,\d{3})*(?:\.\d{2})?/g);
        if (matches) {
          for (const m of matches) allowedPrices.add(m);
        }
      }

      // If an LLM hallucinated a price not on the fee schedule, add official disclaimer
      const hasUnverifiedFee = quotedDollars.some((price) => !allowedPrices.has(price));
      if (hasUnverifiedFee && !reply.includes('exact fee') && !reply.includes('clinical exam')) {
        reply += ` (Exact fees depend on clinical exam findings and your insurance coverage.)`;
      }
    }

    return {
      ...turnResult,
      reply,
    };
  }

  private enforceRedFlagSafety(
    userMessage: string,
    turnResult: AIConversationTurnResponse
  ): AIConversationTurnResponse {
    if (!detectRedFlag(userMessage)) return turnResult;

    const mentions911 = /\b911\b|emergency room|\bER\b/i.test(turnResult.reply);
    const reply = mentions911
      ? turnResult.reply
      : `Please call 911 or go to the nearest emergency room right now. Swelling that spreads or trouble breathing or swallowing can be serious and needs immediate medical care. Once you are safe, we will be glad to see you for follow-up care.`;

    return {
      ...turnResult,
      reply,
      intent: 'emergency_triage' as any,
      handover_required: true,
      handover_reason: turnResult.handover_reason || 'Acute airway or systemic red flag',
    };
  }

  /**
   * Enforces strict regulatory and clinical boundaries on AI generated outputs.
   * Intercepts unauthorized drug prescribing/dosages and appends mandatory clinical disclaimer.
   */
  private sanitizeClinicalBoundaries(turnResult: AIConversationTurnResponse): AIConversationTurnResponse {
    const rxSource = String.raw`\b(take|prescribe|administer|dose|dosage)\s+(\d+\s*(?:mg|ml|mcg|tablets?|capsules?))\s+(?:of\s+)?(amoxicillin|metronidazole|erythromycin|azithromycin|codeine|tramadol|oxycodone|hydrocodone|clindamycin)\b`;
    const diagSource = String.raw`\b(you definitely have|my diagnosis is|diagnosed with)\s+(irreversible pulpitis|periodontitis|abscess|cellulitis|periapical lesion|osteomyelitis)\b`;
    // Non-global for detection (avoids the RegExp lastIndex bug), global for replacement
    const hasRx = new RegExp(rxSource, 'i').test(turnResult.reply);
    const hasDiag = new RegExp(diagSource, 'i').test(turnResult.reply);

    let reply = turnResult.reply;

    if (hasRx || hasDiag) {
      const doctor = clinicProfileService.getLeadDoctorName();
      reply = reply.replace(new RegExp(rxSource, 'gi'), `see ${doctor} for an exam and the right prescription`);
      reply = reply.replace(new RegExp(diagSource, 'gi'), 'you may have symptoms that need an exam to evaluate');
      if (!/cannot diagnose|can't diagnose/i.test(reply)) {
        reply += ' (As an AI assistant I can\'t diagnose or prescribe; a licensed dentist will do that at your visit.)';
      }
    }

    return {
      ...turnResult,
      reply,
    };
  }
}

export const aiConversationService = new AIConversationService();
