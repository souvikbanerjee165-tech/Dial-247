import fs from 'node:fs';
import path from 'node:path';
import { complianceAuditService } from '../compliance/compliance-audit.service.js';
import { ctiStoreService } from './cti-store.service.js';
import { dndSuppressionService } from './dnd-suppression.service.js';

function normalizeE164(raw: string): string {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return `+${digits}`;
}

function matchesPhone(logPhone: string, targetE164: string): boolean {
  return normalizeE164(logPhone) === targetE164;
}

class DpdpPrivacyService {
  /**
   * DPDP Act 2023: Right to Access / Data Export scoped strictly to tenantId.
   */
  public exportCallerData(tenantId: string, phone: string) {
    const target = normalizeE164(phone);
    const logs = ctiStoreService
      .allCallLogsForTenant(tenantId)
      .filter((c) => matchesPhone(c.fromNumber, target) || matchesPhone(c.toNumber, target));
    const dnd = dndSuppressionService.isSuppressed(tenantId, target);

    complianceAuditService.logEvent({
      clinicId: tenantId,
      action: 'PHI_EXPORT',
      actorId: 'dpdp-service',
      actorRole: 'system',
      ipAddress: '127.0.0.1',
      details: `DPDP data export generated for ${target.slice(0, 4)}****${target.slice(-4)} (${logs.length} calls).`,
    });

    return {
      exportedAt: new Date().toISOString(),
      regulation: 'DPDP Act 2023 (India)',
      tenantId,
      phone: target,
      dndSuppressed: dnd.suppressed,
      dndRecord: dnd.record || null,
      callCount: logs.length,
      calls: logs,
    };
  }

  /**
   * DPDP Act 2023: Right to Erasure — removes call logs, transcripts, and local recording files for a phone within tenantId.
   */
  public async eraseCallerData(tenantId: string, phone: string, addOptOut = true) {
    const target = normalizeE164(phone);
    const logs = ctiStoreService
      .allCallLogsForTenant(tenantId)
      .filter((c) => matchesPhone(c.fromNumber, target) || matchesPhone(c.toNumber, target));

    const recordingsDir = path.resolve(process.cwd(), 'data', 'cti_recordings');
    let deletedCalls = 0;
    let deletedRecordings = 0;

    for (const log of logs) {
      const safeId = log.id.replace(/[^a-zA-Z0-9_-]/g, '');
      for (const ext of ['mp3', 'wav', 'ogg']) {
        const filePath = path.join(recordingsDir, `${safeId}.${ext}`);
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
            deletedRecordings++;
          } catch {}
        }
      }
      if (ctiStoreService.deleteCallLog(log.id)) {
        deletedCalls++;
      }
    }

    if (addOptOut && target) {
      await dndSuppressionService.addOptOut(tenantId, target, 'DPDP erasure & do-not-call', 'caller_request');
    }

    complianceAuditService.logEvent({
      clinicId: tenantId,
      action: 'TCPA_CONSENT_REVOKED',
      actorId: 'dpdp-service',
      actorRole: 'system',
      ipAddress: '127.0.0.1',
      details: `DPDP erasure completed for ****${target.slice(-4)} (${deletedCalls} calls, ${deletedRecordings} recordings).`,
    });

    return {
      erasedAt: new Date().toISOString(),
      tenantId,
      phone: target,
      deletedCalls,
      deletedRecordings,
      addedToDnd: addOptOut,
    };
  }

  /**
   * Data retention purge: deletes tenant call logs older than retentionDays.
   */
  public purgeExpiredRecords(tenantId: string, retentionDays = 180) {
    const days = Math.max(1, Number(retentionDays) || 180);
    const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
    const logs = ctiStoreService.allCallLogsForTenant(tenantId);
    const recordingsDir = path.resolve(process.cwd(), 'data', 'cti_recordings');
    let purgedCalls = 0;

    for (const log of logs) {
      const ts = Date.parse(log.createdAt);
      if (Number.isFinite(ts) && ts < cutoffMs) {
        const safeId = log.id.replace(/[^a-zA-Z0-9_-]/g, '');
        for (const ext of ['mp3', 'wav', 'ogg']) {
          const filePath = path.join(recordingsDir, `${safeId}.${ext}`);
          if (fs.existsSync(filePath)) {
            try {
              fs.unlinkSync(filePath);
            } catch {}
          }
        }
        if (ctiStoreService.deleteCallLog(log.id)) purgedCalls++;
      }
    }

    return { purgedCalls, retentionDays: days, tenantId };
  }
}

export const dpdpPrivacyService = new DpdpPrivacyService();
