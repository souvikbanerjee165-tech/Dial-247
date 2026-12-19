import { config } from '../../config/env.js';
import { isHipaaStrictMode } from '../security/hipaa-llm-guard.service.js';
import { SafeLogger } from '../../utils/safe-logger.js';
import { SendMessageResponse, WhatsAppButton } from './whatsapp.types.js';

export function isUsPhoneNumber(phone: string): boolean {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
}

export class WhatsAppService {
  private apiVersion = 'v21.0';
  private baseUrl = 'https://graph.facebook.com';

  /**
   * Sends a plain text WhatsApp message with automatic retry on failure.
   * Under HIPAA_STRICT_MODE=true, Meta Cloud API is isolated from patient PHI.
   */
  async sendTextMessage(toPhone: string, text: string): Promise<SendMessageResponse> {
    if (isHipaaStrictMode()) {
      SafeLogger.warn('WhatsAppService', 'Blocked Meta WhatsApp text dispatch under HIPAA_STRICT_MODE=true', {
        to: SafeLogger.maskPhone(toPhone),
      });
      return {
        success: false,
        blockedByHipaa: true,
        error: 'HipaaChannelIsolated: Meta WhatsApp API is blocked under HIPAA_STRICT_MODE=true. Route via Telnyx SMS (smsRcsService).',
        attemptCount: 0,
      };
    }

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: this.cleanPhoneNumber(toPhone),
      type: 'text',
      text: {
        preview_url: false,
        body: text,
      },
    };

    return this.sendWithRetry('/messages', payload);
  }

  /**
   * Sends an interactive message with Quick Reply buttons (e.g. "Book Slot", "Pricing")
   */
  async sendInteractiveButtons(
    toPhone: string,
    bodyText: string,
    buttons: WhatsAppButton[]
  ): Promise<SendMessageResponse> {
    if (isHipaaStrictMode()) {
      SafeLogger.warn('WhatsAppService', 'Blocked Meta WhatsApp interactive dispatch under HIPAA_STRICT_MODE=true', {
        to: SafeLogger.maskPhone(toPhone),
      });
      return {
        success: false,
        blockedByHipaa: true,
        error: 'HipaaChannelIsolated: Meta WhatsApp API is blocked under HIPAA_STRICT_MODE=true. Route via Telnyx SMS (smsRcsService).',
        attemptCount: 0,
      };
    }

    const formattedButtons = buttons.slice(0, 3).map((btn) => ({
      type: 'reply',
      reply: {
        id: btn.id,
        title: btn.title.slice(0, 20), // Meta 20 char limit per button title
      },
    }));

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: this.cleanPhoneNumber(toPhone),
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText },
        action: { buttons: formattedButtons },
      },
    };

    return this.sendWithRetry('/messages', payload);
  }

  /**
   * Sends a Meta-approved WhatsApp Template message (required outside the 24-hour customer session window).
   */
  async sendTemplateMessage(
    toPhone: string,
    templateName: string,
    languageCode = 'en_IN',
    bodyParams: string[] = []
  ): Promise<SendMessageResponse> {
    if (isHipaaStrictMode()) {
      SafeLogger.warn('WhatsAppService', 'Blocked Meta WhatsApp template dispatch under HIPAA_STRICT_MODE=true', {
        to: SafeLogger.maskPhone(toPhone),
      });
      return {
        success: false,
        blockedByHipaa: true,
        error: 'HipaaChannelIsolated: Meta WhatsApp API is blocked under HIPAA_STRICT_MODE=true.',
        attemptCount: 0,
      };
    }

    const components =
      bodyParams.length > 0
        ? [
            {
              type: 'body',
              parameters: bodyParams.map((text) => ({ type: 'text', text: String(text).slice(0, 1024) })),
            },
          ]
        : [];

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: this.cleanPhoneNumber(toPhone),
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        ...(components.length > 0 ? { components } : {}),
      },
    };

    return this.sendWithRetry('/messages', payload);
  }

  /**
   * Marks incoming message as read (blue ticks on WhatsApp)
   */
  async markAsRead(messageId: string): Promise<boolean> {
    if (isHipaaStrictMode()) {
      return false;
    }

    const payload = {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    };

    const res = await this.sendWithRetry('/messages', payload);
    return res.success;
  }

  /**
   * Internal dispatcher with automatic exponential backoff retry
   */
  private async sendWithRetry(
    endpoint: string,
    payload: any,
    maxRetries: number = 3,
    initialDelayMs: number = 400
  ): Promise<SendMessageResponse> {
    if (isHipaaStrictMode()) {
      return {
        success: false,
        blockedByHipaa: true,
        error: 'HipaaChannelIsolated: Outbound Meta Graph API calls are disabled under HIPAA_STRICT_MODE=true.',
        attemptCount: 0,
      };
    }

    const phoneNumberId = config.whatsapp.phoneNumberId;
    const token = config.whatsapp.apiToken;

    // Offline / Mock Mode when Meta API credentials are placeholder
    if (!token || token.startsWith('your_whatsapp') || !phoneNumberId || phoneNumberId.startsWith('your_whatsapp')) {
      return {
        success: true,
        whatsappMessageId: `wamid.mock_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        attemptCount: 1,
      };
    }

    const url = `${this.baseUrl}/${this.apiVersion}/${phoneNumberId}${endpoint}`;
    let attempt = 0;
    let delay = initialDelayMs;

    while (attempt < maxRetries) {
      attempt++;
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        if (response.ok) {
          const data = (await response.json()) as any;
          const msgId = data?.messages?.[0]?.id || `wamid_${Date.now()}`;
          return {
            success: true,
            whatsappMessageId: msgId,
            attemptCount: attempt,
          };
        }

        const errorBody = await response.text();
        SafeLogger.warn('WhatsAppService', `WhatsApp API Attempt ${attempt}/${maxRetries} failed (Status ${response.status})`);

        // If client error (4xx other than 429), do not retry
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          return {
            success: false,
            error: errorBody,
            attemptCount: attempt,
          };
        }
      } catch (networkError: any) {
        SafeLogger.warn('WhatsAppService', `WhatsApp Network Attempt ${attempt}/${maxRetries} error`, {
          message: networkError?.message,
        });
      }

      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay *= 2; // Exponential backoff (400ms -> 800ms -> 1600ms)
      }
    }

    return {
      success: false,
      error: `Failed to deliver WhatsApp message after ${maxRetries} attempts.`,
      attemptCount: attempt,
    };
  }

  /**
   * Strips formatting, spaces, and '+' characters for Meta international E.164 standard
   */
  private cleanPhoneNumber(phone: string): string {
    return phone.replace(/[^0-9]/g, '');
  }
}

export const whatsappService = new WhatsAppService();
