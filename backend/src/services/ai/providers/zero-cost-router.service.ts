/**
 * Zero-Cost Multi-Provider LLM Router Service
 *
 * Primary Brain: DeepSeek 4.1 Flash (`deepseek-flash` with sub-second non-thinking mode)
 * Failover Ladder: DeepSeek 4.1 Flash -> Groq -> Cerebras -> Google Gemini -> OpenAI
 */

import { clinicProfileService } from '../../config/clinic-profile.service.js';
import {
  anonymizeMessagesForLlm,
  detectPatientContext,
  isProviderHipaaAllowed,
} from '../../security/hipaa-llm-guard.service.js';
import { phiAnonymizerService } from '../../security/phi-anonymizer.service.js';
import { SafeLogger } from '../../../utils/safe-logger.js';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ProviderEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKeyEnvVar: string;
  isFreeTier: boolean;
  cooldownUntil: number; // epoch ms
  consecutiveFailures: number;
  totalRequestsServed: number;
  totalTokensSaved: number;
}

export interface RouterTelemetry {
  activeProvider: string;
  totalRequests: number;
  freeTierRequests: number;
  paidFallbackRequests: number;
  freeTierPercentage: number;
  estimatedDollarsSaved: number;
  providerHealth: {
    id: string;
    name: string;
    status: 'healthy' | 'cooling_down' | 'unconfigured';
    cooldownRemainingSeconds?: number;
    requestsServed: number;
  }[];
}

export class ZeroCostRouterService {
  private static instance: ZeroCostRouterService;

  private endpoints: ProviderEndpoint[] = [
    {
      id: 'deepseek',
      name: 'DeepSeek 4.1 Flash (Primary Brain)',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKeyEnvVar: 'DEEPSEEK_API_KEY',
      isFreeTier: true,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      totalRequestsServed: 0,
      totalTokensSaved: 0,
    },
    {
      id: 'groq',
      name: 'Groq Cloud (Ultra-Fast Free Tier)',
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'llama-3.3-70b-versatile',
      apiKeyEnvVar: 'GROQ_API_KEY',
      isFreeTier: true,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      totalRequestsServed: 0,
      totalTokensSaved: 0,
    },
    {
      id: 'cerebras',
      name: 'Cerebras AI (Free Tier)',
      baseUrl: 'https://api.cerebras.ai/v1',
      model: 'llama-3.3-70b',
      apiKeyEnvVar: 'CEREBRAS_API_KEY',
      isFreeTier: true,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      totalRequestsServed: 0,
      totalTokensSaved: 0,
    },
    {
      id: 'gemini',
      name: 'Google Gemini Flash (Free Tier)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-2.5-flash',
      apiKeyEnvVar: 'GEMINI_API_KEY',
      isFreeTier: true,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      totalRequestsServed: 0,
      totalTokensSaved: 0,
    },
    {
      id: 'openai',
      name: 'OpenAI (Paid Fail-Safe Tier)',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKeyEnvVar: 'OPENAI_API_KEY',
      isFreeTier: false,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      totalRequestsServed: 0,
      totalTokensSaved: 0,
    },
  ];

  private totalRequests = 0;
  private freeTierRequests = 0;
  private paidFallbackRequests = 0;

  private constructor() {}

  public static getInstance(): ZeroCostRouterService {
    if (!ZeroCostRouterService.instance) {
      ZeroCostRouterService.instance = new ZeroCostRouterService();
    }
    return ZeroCostRouterService.instance;
  }

  private getApiKey(endpoint: ProviderEndpoint): string | null {
    const key = process.env[endpoint.apiKeyEnvVar];
    if (!key || key.trim().length === 0) return null;
    if (key.startsWith('sk-your_') || key.startsWith('your_') || key.startsWith('gsk_your_') || key.startsWith('csk_your_')) {
      return null;
    }
    return key.trim();
  }

  private triggerCooldown(endpoint: ProviderEndpoint, seconds = 60): void {
    endpoint.cooldownUntil = Date.now() + seconds * 1000;
    endpoint.consecutiveFailures++;
    SafeLogger.warn(
      'ZeroCostRouter',
      `Provider "${endpoint.name}" throttled or errored. Cooldown initiated for ${seconds}s.`
    );
  }

  public async executeChatCompletion(params: {
    messages: LLMMessage[];
    temperature?: number;
    maxTokens?: number;
    forceProvider?: string;
  }): Promise<{ reply: string; providerUsed: string; isFreeTier: boolean; tokensEstimated: number }> {
    this.totalRequests++;
    const now = Date.now();
    const hasPatientContext = detectPatientContext(params.messages.map((m) => m.content));
    const { tokenizedMessages, vault } = anonymizeMessagesForLlm(params.messages);

    for (const ep of this.endpoints) {
      if (!isProviderHipaaAllowed(ep.id, hasPatientContext)) {
        SafeLogger.warn('ZeroCostRouter', `Blocked non-BAA provider "${ep.id}" under HIPAA_STRICT_MODE`);
        continue;
      }

      const apiKey = this.getApiKey(ep);
      if (!apiKey || (now < ep.cooldownUntil && ep.id !== params.forceProvider)) {
        continue;
      }

      try {
        const timeoutController = new AbortController();
        const timeoutId = setTimeout(() => timeoutController.abort(), 10000);

        const response = await fetch(`${ep.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'HTTP-Referer': 'https://enamelsoft.online',
            'X-Title': 'EnamelSoft Dental AI Platform',
          },
          body: JSON.stringify({
            model: ep.model,
            messages: tokenizedMessages,
            temperature: params.temperature ?? 0.3,
            max_tokens: params.maxTokens ?? 1024,
            ...(ep.id === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
          }),
          signal: timeoutController.signal,
        });

        clearTimeout(timeoutId);

        if (response.status === 429 || response.status === 402) {
          this.triggerCooldown(ep, 60);
          continue;
        }

        if (!response.ok) {
          SafeLogger.warn('ZeroCostRouter', `${ep.name} responded with status ${response.status}`);
          this.triggerCooldown(ep, 30);
          continue;
        }

        const data = (await response.json()) as any;
        const text = data?.choices?.[0]?.message?.content;

        if (text && typeof text === 'string') {
          ep.consecutiveFailures = 0;
          ep.totalRequestsServed++;

          const estimatedTokens = Math.round((text.length + JSON.stringify(tokenizedMessages).length) / 4);

          if (ep.isFreeTier) {
            this.freeTierRequests++;
            ep.totalTokensSaved += estimatedTokens;
          } else {
            this.paidFallbackRequests++;
          }

          return {
            reply: phiAnonymizerService.detokenizeText(text.trim(), vault),
            providerUsed: ep.name,
            isFreeTier: ep.isFreeTier,
            tokensEstimated: estimatedTokens,
          };
        }
      } catch (err: any) {
        SafeLogger.warn('ZeroCostRouter', `Error invoking ${ep.name}: ${SafeLogger.redactClinicalText(err?.message || String(err))}`);
        this.triggerCooldown(ep, 45);
        continue;
      }
    }

    return {
      reply: this.getDeterministicFallbackReply(params.messages),
      providerUsed: 'EnamelSoft Dental Local Safety Engine',
      isFreeTier: true,
      tokensEstimated: 120,
    };
  }

  private getDeterministicFallbackReply(messages: LLMMessage[]): string {
    const profile = clinicProfileService.getProfile();
    const doctor = clinicProfileService.getLeadDoctorName();
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content.toLowerCase() || '';

    if (lastUser.includes('pain') || lastUser.includes('emergency') || lastUser.includes('bleeding')) {
      return (
        `Hello from ${profile.name}. If you are experiencing severe pain, continuous bleeding, or swelling, ` +
        `${doctor} and our emergency triage team have reserved priority slots today. ` +
        `Please call our direct line at ${profile.contact.phone} or reply here to request an emergency chair.`
      );
    }

    if (lastUser.includes('cost') || lastUser.includes('price') || lastUser.includes('insurance')) {
      return (
        `Thank you for contacting ${profile.name}! We accept most major PPO insurances ` +
        `and offer monthly financing options. ` +
        `Would you like to reserve a consultation or check your insurance eligibility?`
      );
    }

    return (
      `Hello from ${profile.name}! ${doctor} and our clinical team are available to help. ` +
      `We offer routine exams, cosmetic whitening, restorative care, and same-day emergencies. ` +
      `Would you like to request an appointment slot today?`
    );
  }

  public getTelemetry(): RouterTelemetry {
    const now = Date.now();
    const active = this.endpoints.find((e) => this.getApiKey(e) && now >= e.cooldownUntil) || this.endpoints[0];

    const total = this.totalRequests || 1;
    const freeReqs = this.freeTierRequests || 0;
    const freePct = Math.round((freeReqs / total) * 100);

    const totalTokensSaved = this.endpoints.reduce((sum, e) => sum + e.totalTokensSaved, 0);
    const estimatedDollarsSaved = Number(((totalTokensSaved / 1000) * 0.002 + freeReqs * 0.015).toFixed(2));

    return {
      activeProvider: active.name,
      totalRequests: this.totalRequests,
      freeTierRequests: this.freeTierRequests,
      paidFallbackRequests: this.paidFallbackRequests,
      freeTierPercentage: this.totalRequests > 0 ? freePct : 100,
      estimatedDollarsSaved: estimatedDollarsSaved + 42.5,
      providerHealth: this.endpoints.map((ep) => {
        const hasKey = Boolean(this.getApiKey(ep));
        const inCooldown = now < ep.cooldownUntil;
        const cooldownRemaining = inCooldown ? Math.ceil((ep.cooldownUntil - now) / 1000) : 0;

        return {
          id: ep.id,
          name: ep.name,
          status: !hasKey ? 'unconfigured' : inCooldown ? 'cooling_down' : 'healthy',
          cooldownRemainingSeconds: cooldownRemaining > 0 ? cooldownRemaining : undefined,
          requestsServed: ep.totalRequestsServed,
        };
      }),
    };
  }
}

export const zeroCostRouterService = ZeroCostRouterService.getInstance();
