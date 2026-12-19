import { campaignDialerService } from './campaign-dialer.service.js';
import { ctiStoreService, CtiCallLog } from './cti-store.service.js';
import { dpdpPrivacyService } from './dpdp-privacy.service.js';

const VOICE_ENGINE_URL = process.env.VOICE_ENGINE_URL || 'http://127.0.0.1:8000';

class BackgroundSchedulerService {
  private campaignTimer: ReturnType<typeof setInterval> | null = null;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private runningTick = false;

  public start(options: { campaignIntervalMs?: number; retentionIntervalMs?: number } = {}): void {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_BACKGROUND_SCHEDULER === 'true') {
      return;
    }

    const campaignMs = options.campaignIntervalMs ?? Number(process.env.CAMPAIGN_TICK_MS || 60_000);
    const retentionMs = options.retentionIntervalMs ?? Number(process.env.DPDP_PURGE_INTERVAL_MS || 24 * 60 * 60 * 1000);

    if (!this.campaignTimer) {
      this.campaignTimer = setInterval(() => {
        void this.runCampaignSweep();
      }, campaignMs);
      this.campaignTimer.unref?.();
    }

    if (!this.retentionTimer) {
      this.retentionTimer = setInterval(() => {
        this.runRetentionSweep();
      }, retentionMs);
      this.retentionTimer.unref?.();
    }
  }

  public stop(): void {
    if (this.campaignTimer) {
      clearInterval(this.campaignTimer);
      this.campaignTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
  }

  public async runCampaignSweep(): Promise<{ tenantsScanned: number; dispatched: number }> {
    if (this.runningTick) return { tenantsScanned: 0, dispatched: 0 };
    this.runningTick = true;
    let dispatched = 0;

    try {
      const allRunning = campaignDialerService.listAllRunningCampaigns();
      const tenants = new Set(allRunning.map((c) => c.tenantId));
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const secret = process.env.DIAL247_INTERNAL_SECRET?.trim();
      if (secret) headers['X-Dial247-Internal-Secret'] = secret;

      for (const cmp of allRunning) {
        const res = await campaignDialerService.tickCampaign(cmp.tenantId, cmp.id, async (lead, campaign, playbook) => {
          const logEntry: CtiCallLog = {
            id: `auto_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            tenantId: cmp.tenantId,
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
              headers,
              body: JSON.stringify({
                call_id: logEntry.id,
                tenant_id: cmp.tenantId,
                to_number: lead.phone,
                from_number: logEntry.fromNumber,
                mode: campaign.agentMode,
                contact_name: lead.name,
                playbook_id: playbook?.id,
                system_prompt: playbook?.systemPrompt,
              }),
            });
            if (resp.ok) return { ok: true, callId: logEntry.id };
            return { ok: false, retryable: true, error: `Voice engine HTTP ${resp.status}` };
          } catch {
            return { ok: false, retryable: true, error: 'Voice engine unreachable' };
          }
        });
        dispatched += res.dispatched;
      }
      return { tenantsScanned: tenants.size, dispatched };
    } finally {
      this.runningTick = false;
    }
  }

  public runRetentionSweep(defaultRetentionDays = Number(process.env.DPDP_RETENTION_DAYS || 180)): number {
    const tenantIds = ctiStoreService.listKnownTenantIds();
    let purged = 0;
    for (const tenantId of tenantIds) {
      purged += dpdpPrivacyService.purgeExpiredRecords(tenantId, defaultRetentionDays).purgedCalls;
    }
    return purged;
  }
}

export const backgroundScheduler = new BackgroundSchedulerService();
