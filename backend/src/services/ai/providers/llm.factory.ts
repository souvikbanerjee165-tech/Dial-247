import { ILLMProvider, SupportedLLMProvider } from './llm.provider.interface.js';
import { DeepSeekLLMProvider } from './deepseek.provider.js';
import { GeminiLLMProvider } from './gemini.provider.js';
import { OpenAILLMProvider } from './openai.provider.js';
import { AIConversationTurnResponse, ConversationTurnInput } from '../ai.types.js';
import {
  anonymizeConversationTurnInput,
  detokenizeConversationTurnResponse,
  detectPatientContextInConversation,
  isHipaaStrictMode,
  isOpenAiBaaApproved,
  isProviderHipaaAllowed,
} from '../../security/hipaa-llm-guard.service.js';
import { SafeLogger } from '../../../utils/safe-logger.js';

export class LLMFactory {
  private static deepseekProvider = new DeepSeekLLMProvider();
  private static geminiProvider = new GeminiLLMProvider();
  private static openaiProvider = new OpenAILLMProvider();

  /**
   * Retrieves the configured primary provider (Respects HIPAA_STRICT_MODE BAA policy)
   */
  static getPrimaryProvider(preferred?: SupportedLLMProvider): ILLMProvider {
    const strict = isHipaaStrictMode();
    const defaultTarget: SupportedLLMProvider = strict
      ? this.geminiProvider.isAvailable()
        ? 'gemini'
        : this.openaiProvider.isAvailable() && isOpenAiBaaApproved()
          ? 'openai'
          : 'gemini'
      : this.openaiProvider.isAvailable()
        ? 'openai'
        : 'deepseek';

    const target = preferred || (process.env.LLM_PROVIDER as SupportedLLMProvider) || defaultTarget;

    if (target === 'openai' && this.openaiProvider.isAvailable() && (!strict || isOpenAiBaaApproved())) {
      return this.openaiProvider;
    }
    if (target === 'deepseek' && this.deepseekProvider.isAvailable() && !strict) {
      return this.deepseekProvider;
    }
    if (target === 'gemini' && this.geminiProvider.isAvailable()) {
      return this.geminiProvider;
    }

    // Fallback priority respecting BAA readiness
    if (this.geminiProvider.isAvailable() && strict) return this.geminiProvider;
    if (this.openaiProvider.isAvailable() && (!strict || isOpenAiBaaApproved())) return this.openaiProvider;
    if (this.deepseekProvider.isAvailable() && !strict) return this.deepseekProvider;
    if (this.geminiProvider.isAvailable()) return this.geminiProvider;

    return strict ? this.geminiProvider : this.deepseekProvider;
  }

  /**
   * Executes conversation turn following the high-speed Failover Ladder:
   * 1. Enforces HIPAA_STRICT_MODE BAA restrictions when patient context is detected
   * 2. Tokenizes all outbound prompts/history/leadData through phiAnonymizerService
   * 3. Detokenizes response in local memory
   * 4. Deterministic Medical Safety Fallback
   */
  static async executeWithFailover(
    input: ConversationTurnInput,
    preferred?: SupportedLLMProvider
  ): Promise<AIConversationTurnResponse> {
    const hasPatientContext = detectPatientContextInConversation(input);
    const ladder: ILLMProvider[] = [
      this.getPrimaryProvider(preferred),
      this.openaiProvider,
      this.deepseekProvider,
      this.geminiProvider,
    ].filter((provider, index, self) =>
      self.findIndex((p) => p.providerName === provider.providerName) === index
    );

    for (const provider of ladder) {
      if (!isProviderHipaaAllowed(provider.providerName, hasPatientContext)) {
        SafeLogger.warn('LLMFactory', `Blocked non-BAA provider "${provider.providerName}" under HIPAA_STRICT_MODE`);
        continue;
      }
      if (!provider.isAvailable()) continue;

      try {
        if (provider.providerName === 'gemini') {
          // GeminiConversationService tokenizes immediately before remote API send & preserves local fallback fidelity
          const result = await provider.generateReply(input);
          if (this.validateResponse(result)) {
            return result;
          }
        } else {
          const { tokenizedInput, vault } = anonymizeConversationTurnInput(input);
          const rawResult = await provider.generateReply(tokenizedInput);
          const restored = detokenizeConversationTurnResponse(rawResult, vault);
          if (this.validateResponse(restored)) {
            return restored;
          }
        }
      } catch (err: any) {
        SafeLogger.warn(
          'LLMFailover',
          `${provider.providerName} (${provider.modelName}) notice: ${SafeLogger.redactClinicalText(err?.message || 'error')}`
        );
      }
    }

    // --- FINAL STEP: Deterministic Clinical Fallback (lives locally inside geminiProvider.generateReply fallback) ---
    SafeLogger.info('LLMFactory', 'Returning deterministic clinical response.');
    return this.geminiProvider.generateReply(input);
  }

  private static validateResponse(res: AIConversationTurnResponse): boolean {
    return Boolean(res && typeof res.reply === 'string' && res.reply.length > 0);
  }
}
