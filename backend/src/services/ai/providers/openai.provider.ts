import OpenAI from 'openai';
import { config } from '../../../config/env.js';
import { AIConversationTurnResponse, ConversationTurnInput } from '../ai.types.js';
import { ILLMProvider, SupportedLLMProvider } from './llm.provider.interface.js';
import { buildSystemPrompt } from '../prompt.builder.js';
import {
  anonymizeConversationTurnInput,
  assertConversationProviderAllowedForHipaa,
  detokenizeConversationTurnResponse,
} from '../../security/hipaa-llm-guard.service.js';

export class OpenAILLMProvider implements ILLMProvider {
  readonly providerName: SupportedLLMProvider = 'openai';
  readonly modelName: string;
  private openai: OpenAI | null = null;

  constructor() {
    this.modelName = config.openai.model || 'gpt-4o-mini';
    if (this.isAvailable()) {
      this.openai = new OpenAI({
        apiKey: config.openai.apiKey,
      });
    }
  }

  isAvailable(): boolean {
    const key = process.env.OPENAI_API_KEY || config.openai.apiKey || '';
    return Boolean(key && !key.startsWith('sk-your_'));
  }

  async generateReply(input: ConversationTurnInput): Promise<AIConversationTurnResponse> {
    assertConversationProviderAllowedForHipaa(this.providerName, input);

    if (!this.openai) {
      throw new Error('OpenAI client is not configured or missing API key.');
    }

    const { tokenizedInput, vault } = anonymizeConversationTurnInput(input);
    const systemPrompt = buildSystemPrompt(tokenizedInput);
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      ...(tokenizedInput.conversationHistory || []).map((h) => ({
        role: h.role as 'user' | 'assistant' | 'system',
        content: h.content,
      })),
      { role: 'user', content: tokenizedInput.userMessage },
    ];

    const completion = await this.openai.chat.completions.create({
      model: this.modelName,
      messages,
      temperature: 0.2,
      response_format: { type: 'json_object' },
    });

    const content = completion.choices[0]?.message?.content;
    if (!content) {
      throw new Error('OpenAI returned empty response payload.');
    }

    const parsed = JSON.parse(content) as AIConversationTurnResponse;
    return detokenizeConversationTurnResponse(parsed, vault);
  }
}
