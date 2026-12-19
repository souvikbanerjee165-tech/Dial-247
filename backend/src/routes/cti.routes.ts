import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, Request, Response, NextFunction } from 'express';
import { requireStaffOrDoctorAuth } from '../middleware/auth.middleware.js';
import {
  requireAuthorizedClinicId,
  getRequestClinicId,
} from '../middleware/tenant.middleware.js';
import { ctiStoreService, CtiCallLog } from '../services/cti/cti-store.service.js';
import { handleCompletedCall, sendWhatsAppFollowup } from '../services/cti/post-call-orchestrator.service.js';
import { dndSuppressionService } from '../services/cti/dnd-suppression.service.js';
import { dpdpPrivacyService } from '../services/cti/dpdp-privacy.service.js';
import { campaignDialerService } from '../services/cti/campaign-dialer.service.js';
import { ivrRoutingService } from '../services/cti/ivr-routing.service.js';
import { recordingStorageService } from '../services/cti/recording-storage.service.js';

const router = Router();

const VOICE_ENGINE_URL = process.env.VOICE_ENGINE_URL || 'http://127.0.0.1:8000';

/**
 * Normalize Indian & international phone numbers to E.164 (defaults to +91 for 10-digit numbers).
 */
export function normalizeIndiaPhoneE164(raw: string): string {
  const digits = (raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    return `+91${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `+91${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+${digits}`;
  }
  return `+${digits}`;
}

/**
 * TRAI commercial calling window check: 09:00 to 21:00 IST (UTC+05:30).
 */
export function isWithinTraiCallingWindow(now: Date = new Date()): { allowed: boolean; istHour: number } {
  const istString = now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit' });
  const istHour = parseInt(istString, 10) % 24;
  return {
    allowed: istHour >= 9 && istHour < 21,
    istHour,
  };
}

function resolveTenantOrReject(req: Request, res: Response, bodyTenantId?: string): string | null {
  try {
    return requireAuthorizedClinicId(bodyTenantId);
  } catch {
    res.status(403).json({
      success: false,
      error: 'TenantContextRequired',
      message: 'Authorized tenant context (X-Clinic-Id or staff session locationId) is required.',
    });
    return null;
  }
}

function getInternalHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const secret = process.env.DIAL247_INTERNAL_SECRET?.trim();
  if (secret) {
    headers['X-Dial247-Internal-Secret'] = secret;
  }
  return headers;
}

/**
 * Allows either authenticated staff OR internal voice_engine calls signed with X-Dial247-Internal-Secret.
 */
function requireStaffOrInternalSecret(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.DIAL247_INTERNAL_SECRET?.trim();
  const provided = req.headers['x-dial247-internal-secret'];
  if (expected && typeof provided === 'string' && provided.length === expected.length) {
    if (crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
      (req as any).isInternalService = true;
      return next();
    }
  }
  return requireStaffOrDoctorAuth(req, res, next);
}

/**
 * GET /api/v1/cti/status
 * Returns Dial247 India CTI & Voice Engine readiness
 */
router.get('/status', (_req: Request, res: Response) => {
  const trai = isWithinTraiCallingWindow();
  res.json({
    success: true,
    product: 'Dial247',
    region: 'IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    telephonyProvider: 'telnyx',
    dltComplianceReady: true,
    traiWindowOpen: trai.allowed,
    istHour: trai.istHour,
    voiceEngineUrl: VOICE_ENGINE_URL,
  });
});

/**
 * POST /api/v1/cti/dial
 * Initiates an outbound AI or human CTI call via the Python voice_engine
 */
router.post('/dial', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  try {
    const tenantId = resolveTenantOrReject(req, res);
    if (!tenantId) return;
    const {
      toNumber,
      fromNumber,
      mode = 'ai',
      contactName,
      playbookId,
      crmProvider,
      systemPrompt,
      isTransactional = false,
      overrideQuietHours = false,
    } = req.body || {};

    const normalizedTo = normalizeIndiaPhoneE164(String(toNumber || ''));
    if (!normalizedTo || normalizedTo.length < 10) {
      return res.status(400).json({
        success: false,
        error: 'InvalidPhoneNumber',
        message: 'Provide a valid 10-digit Indian mobile number or E.164 number.',
      });
    }

    const compliance = ctiStoreService.getCompliance(tenantId);
    if (compliance.dndScrubEnabled && !isTransactional) {
      const dnd = dndSuppressionService.isSuppressed(tenantId, normalizedTo);
      if (dnd.suppressed) {
        return res.status(403).json({
          success: false,
          error: 'DndSuppressed',
          message: `Number ${normalizedTo} is on the DND / opt-out suppression list (${dnd.record?.reason || 'opted out'}).`,
        });
      }
    }

    const trai = isWithinTraiCallingWindow();
    if (compliance.enforceTraiHours && !trai.allowed && !isTransactional && !overrideQuietHours) {
      return res.status(403).json({
        success: false,
        error: 'TraiQuietHours',
        message: `TRAI promotional calling window (09:00–21:00 IST) is currently closed (IST hour: ${trai.istHour}). Mark call as transactional or override quiet hours.`,
      });
    }

    const playbook = ctiStoreService.getPlaybook(tenantId, playbookId);
    const effectivePrompt = systemPrompt || playbook?.systemPrompt;

    const logEntry: CtiCallLog = {
      id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      tenantId,
      direction: 'outbound',
      fromNumber: fromNumber || process.env.TELNYX_FROM_PHONE || '+918000000000',
      toNumber: normalizedTo,
      contactName: contactName || 'Customer',
      agentMode: mode === 'human' || mode === 'hybrid' ? mode : 'ai',
      playbookId: playbook?.id,
      status: 'initiating',
      durationSec: 0,
      crmSyncResults: [],
      createdAt: new Date().toISOString(),
    };
    await ctiStoreService.saveCallLog(logEntry);

    let engineResponse: any = null;
    try {
      const resp = await fetch(`${VOICE_ENGINE_URL}/api/voice/dial`, {
        method: 'POST',
        headers: getInternalHeaders(),
        body: JSON.stringify({
          call_id: logEntry.id,
          tenant_id: tenantId,
          to_number: normalizedTo,
          from_number: logEntry.fromNumber,
          mode: logEntry.agentMode,
          contact_name: logEntry.contactName,
          playbook_id: playbook?.id,
          system_prompt: effectivePrompt,
          transfer_number: playbook?.transferNumber,
          byoc_carrier: compliance.byocCarrier,
          byoc_sip_uri: compliance.byocSipUri || undefined,
        }),
      });
      if (resp.ok) {
        engineResponse = await resp.json();
        logEntry.status = engineResponse?.status || 'ringing';
        await ctiStoreService.saveCallLog(logEntry);
      }
    } catch {
      logEntry.status = 'queued_offline_engine';
      await ctiStoreService.saveCallLog(logEntry);
    }

    return res.status(200).json({
      success: true,
      call: logEntry,
      voiceEngine: engineResponse,
      crmProvider: crmProvider || 'internal',
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: 'DialError',
      message: err?.message || 'Failed to initiate call.',
    });
  }
});

/**
 * POST /api/v1/cti/hangup/:callId
 */
router.post('/hangup/:callId', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const callId = String(req.params.callId);
  try {
    const resp = await fetch(`${VOICE_ENGINE_URL}/api/voice/hangup/${encodeURIComponent(callId)}`, {
      method: 'POST',
      headers: getInternalHeaders(),
    });
    const data: any = await resp.json().catch(() => ({}));
    const existing = ctiStoreService.getCallLog(callId);
    if (existing) {
      await handleCompletedCall({
        ...existing,
        status: 'completed',
        durationSec: Number(data?.line?.duration_sec || existing.durationSec || 30),
        summary: existing.summary || `Call ended by operator (${existing.agentMode}).`,
      });
    }
    return res.status(resp.ok ? 200 : resp.status).json({ success: resp.ok, ...data });
  } catch (err: any) {
    return res.status(502).json({ success: false, message: err?.message || 'Voice engine unreachable.' });
  }
});

/**
 * POST /api/v1/cti/transfer/:callId
 */
router.post('/transfer/:callId', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const callId = String(req.params.callId);
  const { transferTo } = req.body || {};
  const normalizedTarget = normalizeIndiaPhoneE164(String(transferTo || ''));
  if (!normalizedTarget) {
    return res.status(400).json({ success: false, message: 'Valid transferTo phone number is required.' });
  }

  try {
    const resp = await fetch(`${VOICE_ENGINE_URL}/api/voice/transfer/${encodeURIComponent(callId)}`, {
      method: 'POST',
      headers: getInternalHeaders(),
      body: JSON.stringify({ transfer_to: normalizedTarget }),
    });
    const data: any = await resp.json().catch(() => ({}));
    await ctiStoreService.updateCallLog(callId, { status: 'transferred' });
    return res.status(resp.ok ? 200 : resp.status).json({ success: resp.ok, ...data });
  } catch (err: any) {
    return res.status(502).json({ success: false, message: err?.message || 'Voice engine unreachable.' });
  }
});

/**
 * GET /api/v1/cti/logs
 * Lists persistent CTI call logs for the tenant
 */
router.get('/logs', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const logs = await ctiStoreService.listCallLogs(tenantId, 100);
  res.json({ success: true, logs });
});

/**
 * POST /api/v1/cti/logs
 * Records/updates a call log, triggers instant WhatsApp follow-up, and syncs CRMs.
 * Secured via staff auth OR X-Dial247-Internal-Secret.
 */
router.post('/logs', requireStaffOrInternalSecret, async (req: Request, res: Response) => {
  const {
    id,
    tenantId: bodyTenantId,
    direction = 'inbound',
    fromNumber = '',
    toNumber = '',
    contactName,
    agentMode = 'ai',
    playbookId,
    status = 'completed',
    durationSec = 0,
    summary,
    transcript,
    sentiment,
    intent,
    budgetInr,
    leadScore,
    nextAction,
    callbackTimeIst,
    recordingUrl,
    triggerWhatsapp = false,
  } = req.body || {};

  const isInternal = Boolean((req as any).isInternalService);
  const tenantId = isInternal
    ? resolveTenantOrReject(req, res, bodyTenantId || getRequestClinicId())
    : resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const existing = id ? ctiStoreService.getCallLog(String(id)) : undefined;
  const entry: CtiCallLog = {
    id: id || `call_${Date.now()}`,
    tenantId,
    direction: direction === 'outbound' ? 'outbound' : 'inbound',
    fromNumber: normalizeIndiaPhoneE164(fromNumber) || fromNumber,
    toNumber: normalizeIndiaPhoneE164(toNumber) || toNumber,
    contactName: contactName || existing?.contactName,
    agentMode: agentMode === 'human' || agentMode === 'hybrid' ? agentMode : 'ai',
    playbookId: playbookId || existing?.playbookId,
    status,
    durationSec: Number(durationSec) || existing?.durationSec || 0,
    summary: summary || existing?.summary,
    transcript: transcript || existing?.transcript,
    sentiment: sentiment || existing?.sentiment,
    intent: intent || existing?.intent,
    budgetInr: budgetInr || existing?.budgetInr,
    leadScore: typeof leadScore === 'number' ? leadScore : existing?.leadScore,
    nextAction: nextAction || existing?.nextAction,
    callbackTimeIst: callbackTimeIst || existing?.callbackTimeIst,
    recordingUrl: recordingUrl || existing?.recordingUrl,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };

  const result = await handleCompletedCall(entry, { triggerWhatsapp: Boolean(triggerWhatsapp) });
  res.status(201).json({ success: true, log: result.log, whatsapp: result.whatsapp });
});

/**
 * POST /api/v1/cti/whatsapp-followup
 * Sends an instant post-call or mid-call WhatsApp message to a caller/lead.
 */
router.post('/whatsapp-followup', requireStaffOrInternalSecret, async (req: Request, res: Response) => {
  const isInternal = Boolean((req as any).isInternalService);
  const tenantId = isInternal
    ? resolveTenantOrReject(req, res, req.body?.tenantId || getRequestClinicId())
    : resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const { phone, contactName, summary, message, callId, businessName, templateName, languageCode } = req.body || {};
  const normalizedPhone = normalizeIndiaPhoneE164(String(phone || ''));
  if (!normalizedPhone) {
    return res.status(400).json({ success: false, message: 'Valid phone number is required.' });
  }

  const playbook = ctiStoreService.getPlaybook(tenantId);
  const template = message || playbook?.whatsappTemplate || 'Namaste {{contactName}}, {{summary}}';
  const result = await sendWhatsAppFollowup(normalizedPhone, template, {
    contactName,
    summary,
    businessName: businessName || 'Dial247',
    templateName,
    languageCode,
    tenantId,
  });

  if (callId && result.sent) {
    await ctiStoreService.updateCallLog(callId, { whatsappSent: true });
  }

  return res.status(200).json({ success: true, ...result });
});

/**
 * GET /api/v1/cti/playbooks & POST /api/v1/cti/playbooks
 */
router.get('/playbooks', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const playbooks = ctiStoreService.listPlaybooks(tenantId);
  res.json({ success: true, playbooks });
});

router.post('/playbooks', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const { name, systemPrompt } = req.body || {};
  if (!name || !systemPrompt) {
    return res.status(400).json({ success: false, message: 'Playbook name and systemPrompt are required.' });
  }
  const playbook = await ctiStoreService.upsertPlaybook(tenantId, req.body);
  res.status(200).json({ success: true, playbook });
});

/**
 * POST /api/v1/cti/recordings/:callId
 * Saves recording URL or local audio file metadata for a call (internal or staff auth).
 */
router.post('/recordings/:callId', requireStaffOrInternalSecret, async (req: Request, res: Response) => {
  const callId = String(req.params.callId);
  const isInternal = Boolean((req as any).isInternalService);
  const tenantId = isInternal
    ? resolveTenantOrReject(req, res, req.body?.tenantId || getRequestClinicId())
    : resolveTenantOrReject(req, res);
  if (!tenantId) return;

  const { recordingUrl, localFilePath } = req.body || {};
  const existing = ctiStoreService.getCallLog(callId);
  if (existing && existing.tenantId !== tenantId) {
    return res.status(403).json({ success: false, error: 'CrossTenantForbidden', message: 'Call belongs to another tenant.' });
  }

  let storedRef = typeof recordingUrl === 'string' && recordingUrl.trim() ? recordingUrl.trim() : '';
  if (!storedRef && typeof localFilePath === 'string' && localFilePath.trim()) {
    storedRef = `/api/v1/cti/recordings/${encodeURIComponent(callId)}/audio`;
  }
  if (!storedRef) {
    return res.status(400).json({ success: false, message: 'recordingUrl is required.' });
  }

  if (existing) {
    const updated = await ctiStoreService.updateCallLog(callId, { recordingUrl: storedRef });
    return res.status(200).json({ success: true, call: updated });
  }

  const placeholder: CtiCallLog = {
    id: callId,
    tenantId,
    direction: 'inbound',
    fromNumber: '',
    toNumber: '',
    agentMode: 'ai',
    status: 'completed',
    durationSec: 0,
    recordingUrl: storedRef,
    createdAt: new Date().toISOString(),
  };
  await ctiStoreService.saveCallLog(placeholder);
  return res.status(201).json({ success: true, call: placeholder });
});

/**
 * GET /api/v1/cti/recordings/:callId/audio
 * Authenticated, tenant-scoped recording playback endpoint.
 */
router.get('/recordings/:callId/audio', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const callId = String(req.params.callId);
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;

  const log = ctiStoreService.getCallLog(callId);
  if (!log) {
    return res.status(404).json({ success: false, message: 'Call log not found.' });
  }
  if (log.tenantId !== tenantId) {
    return res.status(403).json({
      success: false,
      error: 'CrossTenantForbidden',
      message: 'You are not authorized to access this tenant recording.',
    });
  }

  const localHit = recordingStorageService.findLocalRecording(callId);
  if (localHit) {
    res.setHeader('Content-Type', localHit.contentType);
    return res.sendFile(localHit.filePath);
  }

  const signed = await recordingStorageService.getSignedUrl(
    recordingStorageService.buildObjectPath(tenantId, callId, 'mp3'),
    3600
  );
  if (signed) {
    return res.redirect(302, signed);
  }

  if (log.recordingUrl && /^https?:\/\//i.test(log.recordingUrl)) {
    return res.redirect(302, log.recordingUrl);
  }

  return res.status(404).json({ success: false, message: 'Recording audio not available yet.' });
});

/**
 * GET /api/v1/cti/compliance & PUT /api/v1/cti/compliance
 */
router.get('/compliance', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const compliance = ctiStoreService.getCompliance(tenantId);
  res.json({ success: true, compliance });
});

router.put('/compliance', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const updated = await ctiStoreService.saveCompliance(tenantId, req.body || {});
  res.json({ success: true, compliance: updated });
});

/**
 * DND / NCPR Opt-Out Suppression Routes
 */
router.get('/dnd', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const optOuts = dndSuppressionService.listOptOuts(tenantId);
  res.json({ success: true, count: optOuts.length, optOuts });
});

router.post('/dnd', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const { phone, reason, source } = req.body || {};
  try {
    const record = await dndSuppressionService.addOptOut(
      tenantId,
      String(phone || ''),
      reason || 'Manual opt-out',
      source || 'manual'
    );
    res.status(201).json({ success: true, record });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err?.message || 'Invalid phone number.' });
  }
});

router.post('/dnd/import', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const phones = Array.isArray(req.body?.phones) ? req.body.phones : [];
  const result = await dndSuppressionService.bulkImport(
    tenantId,
    phones.map((p: unknown) => String(p || '')),
    req.body?.reason || 'NCPR / DND list import'
  );
  res.json({ success: true, ...result });
});

router.delete('/dnd/:phone', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const removed = await dndSuppressionService.removeOptOut(tenantId, decodeURIComponent(String(req.params.phone)));
  res.json({ success: removed });
});

/**
 * DPDP Act 2023 Data Access, Erasure & Retention Routes
 */
router.post('/dpdp/export', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const phone = String(req.body?.phone || '');
  if (!phone) return res.status(400).json({ success: false, message: 'phone is required.' });
  const data = dpdpPrivacyService.exportCallerData(tenantId, phone);
  res.json({ success: true, data });
});

router.post('/dpdp/erase', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const phone = String(req.body?.phone || '');
  if (!phone) return res.status(400).json({ success: false, message: 'phone is required.' });
  const result = await dpdpPrivacyService.eraseCallerData(tenantId, phone, req.body?.addOptOut !== false);
  res.json({ success: true, result });
});

router.post('/dpdp/purge', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const result = dpdpPrivacyService.purgeExpiredRecords(tenantId, Number(req.body?.retentionDays) || 180);
  res.json({ success: true, result });
});

/**
 * Campaign / CSV Outbound Dialer Routes
 */
router.get('/campaigns', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  res.json({ success: true, campaigns: campaignDialerService.listCampaigns(tenantId) });
});

router.post('/campaigns', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const { name, leads } = req.body || {};
  if (!name || !Array.isArray(leads) || leads.length === 0) {
    return res.status(400).json({ success: false, message: 'Campaign name and non-empty leads array are required.' });
  }
  const result = campaignDialerService.createCampaign(tenantId, req.body);
  res.status(201).json({ success: true, ...result });
});

router.post('/campaigns/:id/start', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const updated = campaignDialerService.setStatus(tenantId, String(req.params.id), 'running');
  if (!updated) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  res.json({ success: true, campaign: updated });
});

router.post('/campaigns/:id/pause', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const updated = campaignDialerService.setStatus(tenantId, String(req.params.id), 'paused');
  if (!updated) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  res.json({ success: true, campaign: updated });
});

router.post('/campaigns/:id/tick', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const result = await campaignDialerService.tickCampaign(
    tenantId,
    String(req.params.id),
    async (lead, campaign, playbook) => {
      const logEntry: CtiCallLog = {
        id: `cmpcall_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        tenantId,
        direction: 'outbound',
        fromNumber: process.env.TELNYX_FROM_PHONE || '+918000000000',
        toNumber: lead.phone,
        contactName: lead.name,
        agentMode: campaign.agentMode,
        playbookId: playbook?.id,
        status: 'queued_campaign',
        durationSec: 0,
        createdAt: new Date().toISOString(),
      };
      await ctiStoreService.saveCallLog(logEntry);
      try {
        const resp = await fetch(`${VOICE_ENGINE_URL}/api/voice/dial`, {
          method: 'POST',
          headers: getInternalHeaders(),
          body: JSON.stringify({
            call_id: logEntry.id,
            tenant_id: tenantId,
            to_number: lead.phone,
            from_number: logEntry.fromNumber,
            mode: campaign.agentMode,
            contact_name: lead.name,
            playbook_id: playbook?.id,
            system_prompt: playbook?.systemPrompt,
          }),
        });
        if (resp.ok) {
          const data: any = await resp.json().catch(() => ({}));
          await ctiStoreService.updateCallLog(logEntry.id, { status: data?.status || 'ringing' });
          return { ok: true, callId: logEntry.id };
        }
        return { ok: false, retryable: true, error: `Voice engine HTTP ${resp.status}` };
      } catch {
        return { ok: true, callId: logEntry.id }; // queued offline
      }
    },
    { forceWindow: Boolean(req.body?.forceWindow) }
  );
  if (result.reason === 'NotFound') return res.status(404).json({ success: false, message: 'Campaign not found.' });
  res.json({ success: true, ...result });
});

/**
 * POST /api/v1/cti/ws-ticket
 * Issues a short-lived (60s) HMAC-SHA256 ticket bound to the authorized tenantId
 * so browsers can authenticate to voice_engine /ws/cti without exposing DIAL247_INTERNAL_SECRET.
 */
router.post('/ws-ticket', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;

  const secret = (process.env.DIAL247_INTERNAL_SECRET || '').trim();
  const expiresAt = Math.floor(Date.now() / 1000) + 60;
  const payload = Buffer.from(JSON.stringify({ t: tenantId, e: expiresAt })).toString('base64url');
  const sig = secret ? crypto.createHmac('sha256', secret).update(payload).digest('hex') : 'dev';
  const ticket = `${payload}.${sig}`;

  const wsBase = (process.env.VOICE_ENGINE_WS_URL || VOICE_ENGINE_URL.replace(/^http/i, 'ws')).replace(/\/$/, '');
  const wsUrl = `${wsBase}/ws/cti?ticket=${encodeURIComponent(ticket)}&tenant_id=${encodeURIComponent(tenantId)}`;
  res.json({ success: true, ticket, wsUrl, expiresAt, tenantId });
});

/**
 * IVR Menu & ACD Agent Queue Routes
 */
router.get('/ivr', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  res.json({ success: true, ivr: ivrRoutingService.getConfig(tenantId) });
});

router.get('/ivr/internal', requireStaffOrInternalSecret, (req: Request, res: Response) => {
  const tenantId = String(req.query.tenant_id || getRequestClinicId() || '').trim();
  if (!tenantId) return res.status(400).json({ success: false, message: 'tenant_id is required.' });
  res.json({ success: true, ivr: ivrRoutingService.getConfig(tenantId) });
});

router.post('/ivr/resolve', requireStaffOrInternalSecret, (req: Request, res: Response) => {
  const tenantId = String(req.body?.tenantId || getRequestClinicId() || '').trim();
  const digit = String(req.body?.digit || '').trim();
  if (!tenantId) return res.status(400).json({ success: false, message: 'tenantId is required.' });
  const resolved = ivrRoutingService.resolveDtmf(tenantId, digit);
  res.json({ success: true, ...resolved });
});

router.put('/ivr', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const updated = ivrRoutingService.saveConfig(tenantId, req.body || {});
  res.json({ success: true, ivr: updated });
});

router.post('/queues/next-agent', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const queue = req.body?.queue === 'support' ? 'support' : 'sales';
  const agent = ivrRoutingService.assignNextAgent(tenantId, queue);
  res.json({ success: Boolean(agent), queue, agent });
});

/**
 * Supervisor Listen / Whisper / Barge Control (Phase 6)
 */
router.post('/supervisor/:callId', requireStaffOrDoctorAuth, async (req: Request, res: Response) => {
  const callId = String(req.params.callId);
  const mode = String(req.body?.mode || '').toLowerCase();
  if (!['listen', 'whisper', 'barge'].includes(mode)) {
    return res.status(400).json({ success: false, message: 'mode must be listen, whisper, or barge.' });
  }

  try {
    const resp = await fetch(`${VOICE_ENGINE_URL}/api/voice/supervisor/${encodeURIComponent(callId)}`, {
      method: 'POST',
      headers: getInternalHeaders(),
      body: JSON.stringify({ mode }),
    });
    const data: any = await resp.json().catch(() => ({}));
    return res.status(resp.ok ? 200 : resp.status).json({ success: resp.ok, mode, callId, ...data });
  } catch {
    return res.status(200).json({ success: true, sandbox: true, mode, callId });
  }
});

/**
 * Operational Metrics Endpoint (Phase 6)
 */
router.get('/metrics', requireStaffOrDoctorAuth, (req: Request, res: Response) => {
  const tenantId = resolveTenantOrReject(req, res);
  if (!tenantId) return;
  const logs = ctiStoreService.allCallLogsForTenant(tenantId);
  const dndCount = dndSuppressionService.listOptOuts(tenantId).length;
  const campaigns = campaignDialerService.listCampaigns(tenantId);
  const totalSec = logs.reduce((acc, l) => acc + (l.durationSec || 0), 0);
  const waSent = logs.filter((l) => l.whatsappSent).length;
  const crmTotal = logs.reduce((acc, l) => acc + (l.crmSyncResults?.length || 0), 0);
  const crmOk = logs.reduce(
    (acc, l) => acc + (l.crmSyncResults || []).filter((r) => r.success).length,
    0
  );

  res.json({
    success: true,
    tenantId,
    metrics: {
      totalCalls: logs.length,
      aiCalls: logs.filter((l) => l.agentMode === 'ai').length,
      avgDurationSec: logs.length ? Math.round(totalSec / logs.length) : 0,
      whatsappSent: waSent,
      crmSyncSuccessRatePct: crmTotal ? Math.round((crmOk / crmTotal) * 100) : 100,
      dndSuppressedCount: dndCount,
      activeCampaigns: campaigns.filter((c) => c.status === 'running').length,
    },
  });
});

export default router;
