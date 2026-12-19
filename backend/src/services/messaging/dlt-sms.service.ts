export interface DltSmsRequest {
  toPhone: string;
  message: string;
  entityId?: string;
  header?: string;
  templateId?: string;
}

export interface DltSmsResult {
  sent: boolean;
  provider: 'msg91' | 'webhook' | 'sandbox';
  statusCode?: number;
  messageId?: string;
  dltMeta: { entityId?: string; header?: string; templateId?: string };
  error?: string;
}

function normalizeIndiaDigits(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

/**
 * India DLT-compliant SMS gateway dispatcher.
 * Supports MSG91 Flow API (MSG91_AUTH_KEY) or any custom HTTP SMS webhook (DLT_SMS_WEBHOOK_URL).
 */
class DltSmsService {
  public async sendDltSms(req: DltSmsRequest): Promise<DltSmsResult> {
    const dltMeta = {
      entityId: req.entityId || undefined,
      header: req.header || undefined,
      templateId: req.templateId || undefined,
    };

    const mobile = normalizeIndiaDigits(req.toPhone);
    if (!mobile || mobile.length < 10) {
      return { sent: false, provider: 'sandbox', dltMeta, error: 'Invalid Indian mobile number.' };
    }

    const msg91Key = (process.env.MSG91_AUTH_KEY || '').trim();
    if (msg91Key && req.templateId) {
      try {
        const resp = await fetch('https://control.msg91.com/api/v5/flow/', {
          method: 'POST',
          headers: {
            authkey: msg91Key,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            template_id: req.templateId,
            sender: req.header || 'DIALIN',
            short_url: '0',
            mobiles: mobile,
            message: req.message,
            ...(req.entityId ? { PE_ID: req.entityId } : {}),
          }),
        });
        const data: any = await resp.json().catch(() => ({}));
        return {
          sent: resp.ok,
          provider: 'msg91',
          statusCode: resp.status,
          messageId: data?.request_id || data?.message,
          dltMeta,
          error: resp.ok ? undefined : data?.message || `MSG91 HTTP ${resp.status}`,
        };
      } catch (err: any) {
        return { sent: false, provider: 'msg91', dltMeta, error: err?.message || 'MSG91 network error' };
      }
    }

    const webhookUrl = (process.env.DLT_SMS_WEBHOOK_URL || '').trim();
    if (webhookUrl) {
      try {
        const resp = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: `+${mobile}`,
            message: req.message,
            ...dltMeta,
          }),
        });
        return {
          sent: resp.ok,
          provider: 'webhook',
          statusCode: resp.status,
          dltMeta,
          error: resp.ok ? undefined : `DLT SMS webhook HTTP ${resp.status}`,
        };
      } catch (err: any) {
        return { sent: false, provider: 'webhook', dltMeta, error: err?.message || 'Webhook error' };
      }
    }

    return {
      sent: false,
      provider: 'sandbox',
      dltMeta,
      error: 'MSG91_AUTH_KEY or DLT_SMS_WEBHOOK_URL not configured; DLT SMS queued in sandbox.',
    };
  }
}

export const dltSmsService = new DltSmsService();
