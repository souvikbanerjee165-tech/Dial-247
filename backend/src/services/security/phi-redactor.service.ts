import { AIConversationTurnResponse, ConversationTurnInput } from '../ai/ai.types.js';

export interface RedactionVault {
  tokenToOriginal: Map<string, string>;
  redactedCount: number;
}

const PHONE_REGEX = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/g;
const DOB_REGEX = /\b(?:0[1-9]|1[0-2])[\/\-](?:0[1-9]|[12]\d|3[01])[\/\-](?:19|20)\d{2}\b/g;

/**
 * HIPAA Safe-Harbor De-Identification Layer (45 CFR § 164.514(b)):
 * Automatically strips patient phone numbers, emails, SSNs, and DOBs before
 * any conversational payload is sent to a non-BAA fallback model (e.g., DeepSeek),
 * and re-hydrates placeholders upon return.
 */
export class PhiRedactorService {
  public static redactText(text: string, vault: RedactionVault): string {
    if (!text) return text;
    let out = text;

    const replaceWithToken = (match: string, prefix: string): string => {
      for (const [tok, orig] of vault.tokenToOriginal.entries()) {
        if (orig === match) return tok;
      }
      vault.redactedCount += 1;
      const token = `[${prefix}_${vault.redactedCount}]`;
      vault.tokenToOriginal.set(token, match);
      return token;
    };

    out = out.replace(SSN_REGEX, (m) => replaceWithToken(m, 'SSN_REDACTED'));
    out = out.replace(EMAIL_REGEX, (m) => replaceWithToken(m, 'PATIENT_EMAIL'));
    out = out.replace(DOB_REGEX, (m) => replaceWithToken(m, 'PATIENT_DOB'));
    out = out.replace(PHONE_REGEX, (m) => replaceWithToken(m, 'PATIENT_PHONE'));

    return out;
  }

  public static restoreText(text: string | null | undefined, vault: RedactionVault): string {
    if (!text) return '';
    let out = text;
    for (const [token, original] of vault.tokenToOriginal.entries()) {
      out = out.split(token).join(original);
    }
    return out;
  }

  public static redactConversationInput(input: ConversationTurnInput): {
    redactedInput: ConversationTurnInput;
    vault: RedactionVault;
  } {
    const vault: RedactionVault = {
      tokenToOriginal: new Map<string, string>(),
      redactedCount: 0,
    };

    const redactedHistory = (input.conversationHistory || []).map((msg) => ({
      ...msg,
      content: this.redactText(msg.content, vault),
    }));

    const existing = input.existingLeadData ? { ...input.existingLeadData } : undefined;
    if (existing) {
      if (existing.phone_number) existing.phone_number = this.redactText(existing.phone_number, vault);
      if (existing.email) existing.email = this.redactText(existing.email, vault);
    }

    const redactedInput: ConversationTurnInput = {
      ...input,
      userMessage: this.redactText(input.userMessage, vault),
      conversationHistory: redactedHistory,
      existingLeadData: existing,
    };

    return { redactedInput, vault };
  }

  public static restoreConversationResponse(
    response: AIConversationTurnResponse,
    vault: RedactionVault
  ): AIConversationTurnResponse {
    if (vault.redactedCount === 0) return response;

    const restoredReply = this.restoreText(response.reply, vault);
    const cd = response.collected_data ? { ...response.collected_data } : response.collected_data;
    if (cd) {
      if (cd.phone_number) cd.phone_number = this.restoreText(cd.phone_number, vault);
      if (cd.email) cd.email = this.restoreText(cd.email, vault);
      if (cd.name) cd.name = this.restoreText(cd.name, vault);
    }

    return {
      ...response,
      reply: restoredReply,
      collected_data: cd,
    };
  }
}
