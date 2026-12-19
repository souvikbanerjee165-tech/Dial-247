import { WhatsAppService } from '../whatsapp/whatsapp.service.js';
import { dltSmsService } from '../messaging/dlt-sms.service.js';
import { crmService } from '../crm/crm.service.js';
import { crmConnectorsService } from '../integrations/crm-connectors.service.js';
import { CtiCallLog, ctiStoreService } from './cti-store.service.js';
import { summarizeCallTranscript } from './call-summarizer.service.js';
import { dndSuppressionService } from './dnd-suppression.service.js';

const whatsappService = new WhatsAppService();

export interface WhatsAppFollowupResult {
  sent: boolean;
  channel: 'whatsapp_template' | 'whatsapp_cloud' | 'dlt_sms_queued' | 'sandbox';
  renderedMessage: string;
  templateName?: string;
  dltMeta?: { entityId?: string; header?: string; templateId?: string };
  error?: string;
}

export interface WhatsAppFollowupOptions {
  contactName?: string;
  summary?: string;
  businessName?: string;
  templateName?: string;
  languageCode?: string;
  tenantId?: string;
}

export function renderWhatsAppTemplate(
  template: string,
  vars: { contactName?: string; summary?: string; businessName?: string }
): string {
  return (template || 'Namaste {{contactName}}, thank you for connecting with {{businessName}}. {{summary}}')
    .replace(/\{\{\s*contactName\s*\}\}/g, vars.contactName || 'there')
    .replace(/\{\{\s*summary\s*\}\}/g, vars.summary || 'Our team has logged your request.')
    .replace(/\{\{\s*businessName\s*\}\}/g, vars.businessName || 'Dial247');
}

export async function sendWhatsAppFollowup(
  phone: string,
  template: string,
  vars: WhatsAppFollowupOptions
): Promise<WhatsAppFollowupResult> {
  const renderedMessage = renderWhatsAppTemplate(template, vars);
  const dlt = vars.tenantId ? ctiStoreService.getCompliance(vars.tenantId) : null;
  const dltMeta = dlt
    ? {
        entityId: dlt.dltEntityId || undefined,
        header: dlt.dltHeader || undefined,
        templateId: dlt.dltTemplateId || undefined,
      }
    : undefined;

  try {
    // 1. Prefer Meta-approved WhatsApp Template when templateName is configured (safe outside 24h window)
    if (vars.templateName) {
      const tplRes = await whatsappService.sendTemplateMessage(
        phone,
        vars.templateName,
        vars.languageCode || 'en_IN',
        [vars.contactName || 'Customer', vars.summary || renderedMessage]
      );
      if (tplRes.success) {
        return { sent: true, channel: 'whatsapp_template', renderedMessage, templateName: vars.templateName };
      }
    }

    // 2. Fallback to session text message
    const res = await whatsappService.sendTextMessage(phone, renderedMessage);
    if (res.success) {
      return { sent: true, channel: 'whatsapp_cloud', renderedMessage };
    }

    // 3. If WhatsApp unavailable and DLT template metadata exists, dispatch via Indian DLT SMS gateway
    if (dltMeta?.entityId && dltMeta?.templateId) {
      const smsRes = await dltSmsService.sendDltSms({
        toPhone: phone,
        message: renderedMessage,
        entityId: dltMeta.entityId,
        header: dltMeta.header,
        templateId: dltMeta.templateId,
      });
      return {
        sent: smsRes.sent,
        channel: 'dlt_sms_queued',
        renderedMessage,
        dltMeta,
        error: smsRes.error,
      };
    }

    return {
      sent: false,
      channel: 'sandbox',
      renderedMessage,
      dltMeta,
      error: res.error || 'WhatsApp Cloud credentials not configured or blocked',
    };
  } catch (err: any) {
    return {
      sent: false,
      channel: 'sandbox',
      renderedMessage,
      dltMeta,
      error: err?.message || 'WhatsApp dispatch failed',
    };
  }
}

export async function handleCompletedCall(
  input: CtiCallLog,
  options: { triggerWhatsapp?: boolean; businessName?: string } = {}
): Promise<{
  log: CtiCallLog;
  whatsapp: WhatsAppFollowupResult | null;
}> {
  let enriched: CtiCallLog = { ...input };

  // 0. Real AI / heuristic post-call summarization & structured extraction
  if (!enriched.summary || (enriched.transcript && enriched.transcript.trim().length >= 10 && !enriched.nextAction)) {
    const aiResult = await summarizeCallTranscript({
      transcript: enriched.transcript,
      direction: enriched.direction,
      contactName: enriched.contactName,
      durationSec: enriched.durationSec,
      agentMode: enriched.agentMode,
    });
    enriched = {
      ...enriched,
      summary: enriched.summary || aiResult.summary,
      sentiment: enriched.sentiment || aiResult.sentiment,
      intent: enriched.intent || aiResult.intent,
      budgetInr: enriched.budgetInr || aiResult.budgetInr,
      leadScore: enriched.leadScore ?? aiResult.leadScore,
      nextAction: enriched.nextAction || aiResult.nextAction,
      callbackTimeIst: enriched.callbackTimeIst || aiResult.callbackTimeIst,
    };
  }

  const saved = await ctiStoreService.saveCallLog(enriched);
  const targetPhone = saved.direction === 'inbound' ? saved.fromNumber : saved.toNumber;

  // 1. Upsert into built-in Dial247 CRM leads store
  try {
    await crmService.upsertLead({
      businessId: saved.tenantId,
      phone: targetPhone,
      name: saved.contactName || 'Caller',
      interest: saved.intent || undefined,
      budget: saved.budgetInr || undefined,
      conversationSummary: saved.summary || `Call ${saved.direction} (${saved.status}, ${saved.durationSec}s)`,
      tags: ['dial247-call', saved.agentMode, saved.direction],
    });
  } catch {
    // Non-fatal
  }

  // 1b. Auto-add caller to tenant DND suppression list if AI detected explicit opt-out request
  if (
    saved.nextAction &&
    /add number to dnd|opt-out/i.test(saved.nextAction) &&
    targetPhone
  ) {
    await dndSuppressionService.addOptOut(saved.tenantId, targetPhone, 'Caller requested opt-out on call', 'caller_request');
  }

  // 2. Post-call instant WhatsApp loop if enabled on playbook or explicitly requested
  const playbook = ctiStoreService.getPlaybook(saved.tenantId, saved.playbookId);
  const shouldSendWhatsapp =
    Boolean(options.triggerWhatsapp) ||
    (Boolean(playbook?.autoWhatsapp) && !saved.whatsappSent && saved.status === 'completed');

  let whatsappResult: WhatsAppFollowupResult | null = null;
  if (shouldSendWhatsapp && targetPhone) {
    whatsappResult = await sendWhatsAppFollowup(
      targetPhone,
      playbook?.whatsappTemplate || 'Namaste {{contactName}}, thanks for speaking with {{businessName}}. {{summary}}',
      {
        contactName: saved.contactName,
        summary: saved.summary,
        businessName: options.businessName || 'Dial247',
        tenantId: saved.tenantId,
      }
    );
    if (whatsappResult.sent) {
      saved.whatsappSent = true;
    }
  }

  // 3. Push to enabled external CRMs (Zoho, LeadSquared, Google Sheets, Webhook)
  const crmSyncResults = await crmConnectorsService.syncCallToEnabledCrms(saved.tenantId, saved);
  const finalLog = await ctiStoreService.saveCallLog({
    ...saved,
    crmSyncResults,
  });

  return { log: finalLog, whatsapp: whatsappResult };
}
