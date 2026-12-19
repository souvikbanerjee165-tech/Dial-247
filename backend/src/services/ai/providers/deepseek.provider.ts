import { config } from '../../../config/env.js';
import { AIConversationTurnResponse, ConversationTurnInput, LeadCollectedData } from '../ai.types.js';
import { ILLMProvider, SupportedLLMProvider } from './llm.provider.interface.js';
import { buildSystemPrompt } from '../prompt.builder.js';
import {
  anonymizeConversationTurnInput,
  assertConversationProviderAllowedForHipaa,
  detokenizeConversationTurnResponse,
} from '../../security/hipaa-llm-guard.service.js';

/**
 * Primary Brain: DeepSeek 4.1 Flash (`deepseek-flash`)
 * Uses `thinking: { type: 'disabled' }` for sub-second (~600-850ms) real-time customer chat & voice turns.
 */
export class DeepSeekLLMProvider implements ILLMProvider {
  readonly providerName: SupportedLLMProvider = 'deepseek';
  readonly modelName: string;

  constructor() {
    this.modelName = config.deepseek.model || 'deepseek-flash';
  }

  private getApiKey(): string {
    return process.env.DEEPSEEK_API_KEY || config.deepseek.apiKey || '';
  }

  isAvailable(): boolean {
    const key = this.getApiKey();
    return Boolean(key && !key.startsWith('sk-your_'));
  }

  async generateReply(input: ConversationTurnInput): Promise<AIConversationTurnResponse> {
    assertConversationProviderAllowedForHipaa(this.providerName, input);

    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error('DeepSeek API key is not configured.');
    }

    const { tokenizedInput, vault } = anonymizeConversationTurnInput(input);
    const systemPrompt = buildSystemPrompt(tokenizedInput);
    const messages = [
      { role: 'system', content: systemPrompt },
      ...(tokenizedInput.conversationHistory || []).slice(-8).map((h) => ({
        role: h.role === 'user' ? 'user' : 'assistant',
        content: h.content,
      })),
      { role: 'user', content: tokenizedInput.userMessage },
    ];

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9500);

    try {
      const response = await fetch(`${config.deepseek.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelName,
          messages,
          temperature: 0.15,
          max_tokens: 550,
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errBody = await response.text();
        throw new Error(`DeepSeek HTTP ${response.status}: ${errBody}`);
      }

      const data = (await response.json()) as any;
      const rawContent = data?.choices?.[0]?.message?.content;

      if (!rawContent || typeof rawContent !== 'string') {
        throw new Error('DeepSeek returned empty content.');
      }

      let parsed: any;
      try {
        parsed = JSON.parse(rawContent);
      } catch (parseErr) {
        // Safe extraction if JSON boundary was clipped
        const replyMatch = rawContent.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (replyMatch && replyMatch[1]) {
          parsed = {
            reply: replyMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n'),
            intent: 'emergency_triage',
          };
        } else {
          parsed = {
            reply: 'I would be happy to help schedule your consultation with Dr. Sarah Jensen. Would today or tomorrow work best?',
            intent: 'faq_inquiry',
          };
        }
      }

      const normalized = this.normalizeResponse(parsed, tokenizedInput.existingLeadData);
      return detokenizeConversationTurnResponse(normalized, vault);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private normalizeResponse(
    parsed: any,
    existingLeadData?: Partial<LeadCollectedData>
  ): AIConversationTurnResponse {
    const collected: LeadCollectedData = {
      name: parsed?.collected_data?.name ?? existingLeadData?.name ?? null,
      phone_number: parsed?.collected_data?.phone_number ?? existingLeadData?.phone_number ?? null,
      email: parsed?.collected_data?.email ?? existingLeadData?.email ?? null,
      business_type: parsed?.collected_data?.business_type ?? existingLeadData?.business_type ?? null,
      budget: parsed?.collected_data?.budget ?? existingLeadData?.budget ?? null,
      preferred_appointment_date:
        parsed?.collected_data?.preferred_appointment_date ??
        existingLeadData?.preferred_appointment_date ??
        null,
    };

    const missingFields = (Object.keys(collected) as (keyof LeadCollectedData)[]).filter(
      (k) => !collected[k]
    );

    return {
      reply:
        typeof parsed?.reply === 'string' && parsed.reply.trim().length > 0
          ? parsed.reply.trim()
          : 'I would be happy to assist you with your dental visit with Dr. Sarah Jensen. What day works best for you?',
      intent: parsed?.intent || 'faq_inquiry',
      confidence: typeof parsed?.confidence === 'number' ? parsed.confidence : 0.95,
      collected_data: collected,
      missing_fields: Array.isArray(parsed?.missing_fields) ? parsed.missing_fields : missingFields,
      handover_required: Boolean(parsed?.handover_required),
      handover_reason: parsed?.handover_reason || null,
      knowledge_sources_used: Array.isArray(parsed?.knowledge_sources_used)
        ? parsed.knowledge_sources_used
        : [],
    };
  }
}

export const deepseekProvider = new DeepSeekLLMProvider();
