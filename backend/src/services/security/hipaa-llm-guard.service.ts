import { AIConversationTurnResponse, ConversationTurnInput } from '../ai/ai.types.js';
import { clinicProfileService } from '../config/clinic-profile.service.js';
import { phiAnonymizerService, PhiVault } from './phi-anonymizer.service.js';

export class HipaaStrictModeError extends Error {
  public readonly providerName: string;

  constructor(providerName: string, detail?: string) {
    super(
      detail ||
        `HIPAA_STRICT_MODE=true blocked outbound PHI transmission to non-BAA provider "${providerName}".`
    );
    this.name = 'HipaaStrictModeError';
    this.providerName = providerName;
  }
}

export function isHipaaStrictMode(): boolean {
  return process.env.HIPAA_STRICT_MODE === 'true';
}

export function isOpenAiBaaApproved(): boolean {
  return process.env.OPENAI_BAA_ENABLED === 'true' || process.env.HIPAA_OPENAI_BAA_SIGNED === 'true';
}

export function isProviderHipaaAllowed(providerName: string, hasPatientContext: boolean): boolean {
  if (!isHipaaStrictMode() || !hasPatientContext) {
    return true;
  }

  const normalized = (providerName || '').toLowerCase();
  if (
    normalized.includes('gemini') ||
    normalized.includes('google') ||
    normalized.includes('local') ||
    normalized.includes('deterministic') ||
    normalized.includes('fallback')
  ) {
    return true;
  }

  if (normalized.includes('openai')) {
    return isOpenAiBaaApproved();
  }

  // DeepSeek, OpenRouter, Groq, Cerebras, etc. do not have BAA coverage
  return false;
}

const NON_NAME_STOPWORDS = new Set([
  'calling',
  'having',
  'looking',
  'asking',
  'trying',
  'booked',
  'sorry',
  'fine',
  'good',
  'great',
  'urgent',
  'here',
  'pain',
  'hurting',
  'bleeding',
  'today',
  'tomorrow',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'morning',
  'afternoon',
  'evening',
  'dr',
  'doctor',
  'dentist',
  'clinic',
  'dental',
  'hello',
  'hi',
  'valued patient',
]);

const PHONE_REGEX = /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}/;
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/;
const DOB_REGEX = /\b(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:19|20)\d{2}\b|\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/;
const ID_REGEX = /\b(?:MRN|DOB|SSN|CIG|MET|DLT|GRP)[-\s:#]*[A-Z0-9]{3,}\b/i;
const CLINICAL_CONTEXT_REGEX =
  /\b(toothache|tooth|molar|pain|bleeding|swelling|swollen|abscess|extraction|crown|root\s*canal|implant|veneer|whitening|cleaning|exam|appointment|patient|caller|symptoms?|amoxicillin|azithromycin|antibiotic|allergy|prescription|dob|insurance|copay|medicaid|delta\s*dental|metlife|cigna|booking|reschedule)\b/i;

export function extractCandidateNames(text?: string | null): string[] {
  if (!text || typeof text !== 'string') return [];

  const found = new Set<string>();
  const patterns = [
    /\b(?:my\s+name\s+is|this\s+is|call\s+me|speaking\s+with|patient\s+name\s+is|patient\s*:|name\s*:)\s+([a-z]{2,20}(?:\s+[a-z]{2,20}){0,2})\b/gi,
    /\b(?:i'm|i\s+am|book(?:ed)?\s+for|appointment\s+for|patient)\s+([A-Z][a-z]{1,20}\s+[A-Z][a-z]{1,20})\b/g,
  ];

  for (let idx = 0; idx < patterns.length; idx++) {
    const pattern = patterns[idx];
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const candidate = (match[1] || '').trim();
      if (!candidate) continue;
      // For the case-insensitive intro pattern, require proper-case name words so prose phrases are skipped
      if (idx === 0) {
        const words = candidate.split(/\s+/);
        if (!words.every((w) => /^[A-Z][a-z]{1,20}$/.test(w))) continue;
      }
      const lower = candidate.toLowerCase();
      if (NON_NAME_STOPWORDS.has(lower)) continue;
      const firstWord = lower.split(/\s+/)[0];
      if (NON_NAME_STOPWORDS.has(firstWord)) continue;
      found.add(candidate);
    }
  }

  return Array.from(found);
}

export function detectPatientContext(
  texts: (string | null | undefined)[],
  leadData?: Record<string, any> | null
): boolean {
  if (leadData && typeof leadData === 'object') {
    const phiKeys = [
      'name',
      'phone_number',
      'email',
      'patientName',
      'patientPhone',
      'patientEmail',
      'dob',
      'ssn',
      'memberId',
    ];
    for (const key of phiKeys) {
      const val = leadData[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return true;
      }
    }
  }

  for (const raw of texts) {
    if (!raw || typeof raw !== 'string') continue;
    if (
      PHONE_REGEX.test(raw) ||
      EMAIL_REGEX.test(raw) ||
      SSN_REGEX.test(raw) ||
      DOB_REGEX.test(raw) ||
      ID_REGEX.test(raw) ||
      extractCandidateNames(raw).length > 0 ||
      CLINICAL_CONTEXT_REGEX.test(raw)
    ) {
      return true;
    }
  }

  return false;
}

export function detectPatientContextInConversation(input: ConversationTurnInput): boolean {
  const texts: (string | undefined)[] = [
    input.userMessage,
    ...(input.conversationHistory || []).map((h) => h.content),
    ...(input.knowledgeContext || []),
  ];
  return detectPatientContext(texts, input.existingLeadData as Record<string, any> | undefined);
}

export function assertProviderAllowedForHipaa(
  providerName: string,
  texts: (string | null | undefined)[],
  leadData?: Record<string, any> | null
): void {
  const hasCtx = detectPatientContext(texts, leadData);
  if (!isProviderHipaaAllowed(providerName, hasCtx)) {
    throw new HipaaStrictModeError(providerName);
  }
}

export function assertConversationProviderAllowedForHipaa(
  providerName: string,
  input: ConversationTurnInput
): void {
  const hasCtx = detectPatientContextInConversation(input);
  if (!isProviderHipaaAllowed(providerName, hasCtx)) {
    throw new HipaaStrictModeError(providerName);
  }
}

function resolveKnownPatientNames(
  seedNames: (string | null | undefined)[],
  texts: (string | null | undefined)[],
  clinicId?: string
): string[] {
  let doctorName = '';
  let assistantName = 'Sarah';
  try {
    const profile = clinicProfileService.getProfile(clinicId);
    doctorName = clinicProfileService.getLeadDoctorName(clinicId) || '';
    assistantName = profile.ai?.assistantName || 'Sarah';
  } catch {
    // Clinic profile lookup is best-effort for exclusion
  }

  const excluded = new Set(
    [doctorName, assistantName, doctorName.replace(/^Dr\.?\s*/i, ''), 'Valued Patient']
      .filter(Boolean)
      .map((s) => s.toLowerCase())
  );

  const collected = new Set<string>();
  for (const name of seedNames) {
    if (typeof name === 'string' && name.trim().length > 1 && !excluded.has(name.trim().toLowerCase())) {
      collected.add(name.trim());
    }
  }
  for (const text of texts) {
    for (const candidate of extractCandidateNames(text)) {
      if (!excluded.has(candidate.toLowerCase())) {
        collected.add(candidate);
      }
    }
  }
  return Array.from(collected);
}

export function anonymizeConversationTurnInput(input: ConversationTurnInput): {
  tokenizedInput: ConversationTurnInput;
  vault: PhiVault;
  redactedCount: number;
} {
  const allTexts = [
    input.userMessage,
    ...(input.conversationHistory || []).map((h) => h.content),
    ...(input.knowledgeContext || []),
  ];
  const knownPatientNames = resolveKnownPatientNames(
    [input.existingLeadData?.name],
    allTexts,
    input.clinicId
  );

  const vault = phiAnonymizerService.createVault(15);
  let totalRedacted = 0;

  let tokenizedLead = input.existingLeadData;
  if (input.existingLeadData) {
    const leadRes = phiAnonymizerService.tokenizeObject(input.existingLeadData, {
      vault,
      knownPatientNames,
    });
    tokenizedLead = leadRes.tokenizedObj;
    totalRedacted += leadRes.redactedCount;
  }

  const userRes = phiAnonymizerService.tokenizeText(input.userMessage || '', {
    vault,
    knownPatientNames,
  });
  totalRedacted += userRes.redactedCount;

  const tokenizedHistory = (input.conversationHistory || []).map((msg) => {
    const histRes = phiAnonymizerService.tokenizeText(msg.content || '', {
      vault,
      knownPatientNames,
    });
    totalRedacted += histRes.redactedCount;
    return {
      ...msg,
      content: histRes.tokenizedText,
    };
  });

  const tokenizedKnowledge = input.knowledgeContext
    ? input.knowledgeContext.map((chunk) => {
        const chunkRes = phiAnonymizerService.tokenizeText(chunk, {
          vault,
          knownPatientNames,
        });
        totalRedacted += chunkRes.redactedCount;
        return chunkRes.tokenizedText;
      })
    : undefined;

  return {
    tokenizedInput: {
      ...input,
      userMessage: userRes.tokenizedText,
      conversationHistory: tokenizedHistory,
      existingLeadData: tokenizedLead,
      knowledgeContext: tokenizedKnowledge,
    },
    vault,
    redactedCount: totalRedacted,
  };
}

export function detokenizeConversationTurnResponse(
  response: AIConversationTurnResponse,
  vault: PhiVault
): AIConversationTurnResponse {
  return phiAnonymizerService.detokenizeObject(response, vault);
}

export function anonymizeMessagesForLlm<T extends { role: string; content: string }>(
  messages: T[],
  seedNames: string[] = []
): {
  tokenizedMessages: T[];
  vault: PhiVault;
  redactedCount: number;
} {
  const knownPatientNames = resolveKnownPatientNames(
    seedNames,
    messages.map((m) => m.content)
  );
  const vault = phiAnonymizerService.createVault(15);
  let redactedCount = 0;

  const tokenizedMessages = messages.map((msg) => {
    const res = phiAnonymizerService.tokenizeText(msg.content || '', {
      vault,
      knownPatientNames,
    });
    redactedCount += res.redactedCount;
    return {
      ...msg,
      content: res.tokenizedText,
    };
  });

  return {
    tokenizedMessages,
    vault,
    redactedCount,
  };
}
