import { JsonCollection } from '../storage/json-store.js';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';
import { dndSuppressionService } from './dnd-suppression.service.js';
import { AgentPlaybook, ctiStoreService } from './cti-store.service.js';

function isSupabaseReady(): boolean {
  return Boolean(
    config.supabase.url &&
      !config.supabase.url.includes('your-project-ref') &&
      config.supabase.serviceRoleKey &&
      !config.supabase.serviceRoleKey.includes('your_supabase')
  );
}

function syncCampaignToSupabase(campaign: DialCampaign): void {
  if (!isSupabaseReady()) return;
  void supabase
    .from('dial_campaigns')
    .upsert({
      id: campaign.id,
      tenant_id: campaign.tenantId,
      name: campaign.name,
      playbook_id: campaign.playbookId || null,
      agent_mode: campaign.agentMode,
      concurrency: campaign.concurrency,
      max_retries: campaign.maxRetries,
      retry_delay_min: campaign.retryDelayMin,
      is_transactional: campaign.isTransactional,
      status: campaign.status,
      leads: campaign.leads,
      created_at: campaign.createdAt,
      updated_at: campaign.updatedAt,
    })
    .then(() => undefined, () => undefined);
}

export type CampaignLeadStatus =
  | 'queued'
  | 'dialing'
  | 'completed'
  | 'retry_scheduled'
  | 'failed'
  | 'skipped_dnd';

export interface CampaignLead {
  id: string;
  phone: string;
  name: string;
  status: CampaignLeadStatus;
  attempts: number;
  lastError?: string;
  nextAttemptAt?: string;
  lastCallId?: string;
}

export interface DialCampaign {
  id: string;
  tenantId: string;
  name: string;
  playbookId?: string;
  agentMode: 'ai' | 'human' | 'hybrid';
  concurrency: number;
  maxRetries: number;
  retryDelayMin: number;
  isTransactional: boolean;
  status: 'draft' | 'running' | 'paused' | 'completed';
  leads: CampaignLead[];
  createdAt: string;
  updatedAt: string;
}

function normalizePhone(raw: string): string {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return `+${digits}`;
}

export function isIstCallingWindowOpen(now: Date = new Date()): boolean {
  const istHour =
    parseInt(
      now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit' }),
      10
    ) % 24;
  return istHour >= 9 && istHour < 21;
}

class CampaignDialerService {
  private campaigns = new JsonCollection<DialCampaign>('dial247_campaigns', { maxItems: 500 });

  public listCampaigns(tenantId: string): DialCampaign[] {
    return this.campaigns
      .filter((c) => c.tenantId === tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public listAllRunningCampaigns(): DialCampaign[] {
    return this.campaigns.filter((c) => c.status === 'running');
  }

  public getCampaign(tenantId: string, id: string): DialCampaign | null {
    const item = this.campaigns.get(id);
    if (!item || item.tenantId !== tenantId) return null;
    return item;
  }

  public createCampaign(
    tenantId: string,
    input: {
      name: string;
      playbookId?: string;
      agentMode?: 'ai' | 'human' | 'hybrid';
      concurrency?: number;
      maxRetries?: number;
      retryDelayMin?: number;
      isTransactional?: boolean;
      leads: Array<{ phone: string; name?: string }>;
    }
  ): { campaign: DialCampaign; dndSkipped: number; duplicatesRemoved: number } {
    const compliance = ctiStoreService.getCompliance(tenantId);
    const seen = new Set<string>();
    const leads: CampaignLead[] = [];
    let dndSkipped = 0;
    let duplicatesRemoved = 0;

    for (const raw of input.leads || []) {
      const phone = normalizePhone(raw.phone);
      if (!phone || phone.length < 10) continue;
      if (seen.has(phone)) {
        duplicatesRemoved++;
        continue;
      }
      seen.add(phone);

      const suppressed =
        compliance.dndScrubEnabled &&
        !input.isTransactional &&
        dndSuppressionService.isSuppressed(tenantId, phone).suppressed;

      if (suppressed) dndSkipped++;

      leads.push({
        id: `cl_${Date.now()}_${leads.length + 1}`,
        phone,
        name: (raw.name || 'Customer').trim() || 'Customer',
        status: suppressed ? 'skipped_dnd' : 'queued',
        attempts: 0,
      });
    }

    const now = new Date().toISOString();
    const campaign: DialCampaign = {
      id: `cmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      tenantId,
      name: input.name.trim(),
      playbookId: input.playbookId,
      agentMode: input.agentMode === 'human' || input.agentMode === 'hybrid' ? input.agentMode : 'ai',
      concurrency: Math.max(1, Math.min(20, Number(input.concurrency) || 2)),
      maxRetries: Math.max(0, Math.min(5, Number(input.maxRetries) || 2)),
      retryDelayMin: Math.max(5, Number(input.retryDelayMin) || 60),
      isTransactional: Boolean(input.isTransactional),
      status: 'draft',
      leads,
      createdAt: now,
      updatedAt: now,
    };

    this.campaigns.set(campaign);
    syncCampaignToSupabase(campaign);
    return { campaign, dndSkipped, duplicatesRemoved };
  }

  public setStatus(tenantId: string, id: string, status: 'running' | 'paused'): DialCampaign | null {
    const c = this.getCampaign(tenantId, id);
    if (!c) return null;
    const updated: DialCampaign = { ...c, status, updatedAt: new Date().toISOString() };
    this.campaigns.set(updated);
    syncCampaignToSupabase(updated);
    return updated;
  }

  /**
   * Advances a running campaign by up to `concurrency` eligible leads.
   * Respects TRAI 09:00-21:00 IST window for promotional campaigns.
   */
  public async tickCampaign(
    tenantId: string,
    id: string,
    dispatcher: (lead: CampaignLead, campaign: DialCampaign, playbook?: AgentPlaybook) => Promise<{ ok: boolean; callId?: string; retryable?: boolean; error?: string }>,
    options: { now?: Date; forceWindow?: boolean } = {}
  ): Promise<{ campaign: DialCampaign | null; dispatched: number; reason?: string }> {
    const c = this.getCampaign(tenantId, id);
    if (!c) return { campaign: null, dispatched: 0, reason: 'NotFound' };
    if (c.status !== 'running') return { campaign: c, dispatched: 0, reason: `Campaign is ${c.status}` };

    const compliance = ctiStoreService.getCompliance(tenantId);
    const now = options.now || new Date();
    if (compliance.enforceTraiHours && !c.isTransactional && !options.forceWindow && !isIstCallingWindowOpen(now)) {
      return { campaign: c, dispatched: 0, reason: 'TraiQuietHours' };
    }

    const playbook = ctiStoreService.getPlaybook(tenantId, c.playbookId);
    const nowMs = now.getTime();
    const eligible = c.leads.filter((l) => {
      if (l.status === 'queued') return true;
      if (l.status === 'retry_scheduled') {
        const due = l.nextAttemptAt ? Date.parse(l.nextAttemptAt) : 0;
        return due <= nowMs;
      }
      return false;
    });

    const batch = eligible.slice(0, c.concurrency);
    let dispatched = 0;

    for (const lead of batch) {
      lead.attempts += 1;
      lead.status = 'dialing';
      const res = await dispatcher(lead, c, playbook);
      dispatched++;

      if (res.ok) {
        lead.lastCallId = res.callId;
        lead.status = 'completed';
      } else if (res.retryable && lead.attempts <= c.maxRetries) {
        lead.status = 'retry_scheduled';
        lead.lastError = res.error;
        lead.nextAttemptAt = new Date(nowMs + c.retryDelayMin * 60 * 1000).toISOString();
      } else {
        lead.status = 'failed';
        lead.lastError = res.error;
      }
    }

    const remaining = c.leads.some((l) => l.status === 'queued' || l.status === 'retry_scheduled' || l.status === 'dialing');
    if (!remaining) {
      c.status = 'completed';
    }
    c.updatedAt = new Date().toISOString();
    this.campaigns.set(c);
    syncCampaignToSupabase(c);
    return { campaign: c, dispatched };
  }
}

export const campaignDialerService = new CampaignDialerService();
