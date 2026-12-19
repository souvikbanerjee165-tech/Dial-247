import { JsonCollection } from '../storage/json-store.js';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';
import { PhiCryptoService } from '../security/phi-crypto.service.js';

const CRM_SECRET_KEYS = new Set(['clientSecret', 'refreshToken', 'secretKey', 'secret', 'accessKey', 'accessToken']);

function encryptIntegrationConfig(item: CrmIntegrationConfig): CrmIntegrationConfig {
  const encryptedConfig: Record<string, string> = {};
  for (const [k, v] of Object.entries(item.config || {})) {
    if (CRM_SECRET_KEYS.has(k) && v && !PhiCryptoService.isEncrypted(v)) {
      const ctx = `crm_integration|${item.id}|${k}`;
      encryptedConfig[k] = PhiCryptoService.encryptField(v, ctx) || v;
    } else {
      encryptedConfig[k] = v;
    }
  }
  return { ...item, config: encryptedConfig };
}

function decryptIntegrationConfig(item: CrmIntegrationConfig): CrmIntegrationConfig {
  const decryptedConfig: Record<string, string> = {};
  for (const [k, v] of Object.entries(item.config || {})) {
    if (CRM_SECRET_KEYS.has(k) && v && PhiCryptoService.isEncrypted(v)) {
      const ctx = `crm_integration|${item.id}|${k}`;
      decryptedConfig[k] = PhiCryptoService.decryptField(v, ctx) || '';
    } else {
      decryptedConfig[k] = v;
    }
  }
  return { ...item, config: decryptedConfig };
}

export type CrmProviderId = 'zoho' | 'leadsquared' | 'salesforce' | 'hubspot' | 'google_sheets' | 'webhook';

export interface CrmSyncResult {
  provider: CrmProviderId;
  success: boolean;
  statusCode?: number;
  message: string;
  syncedAt: string;
}

export interface CtiCallLog {
  id: string;
  tenantId: string;
  direction: 'inbound' | 'outbound';
  fromNumber: string;
  toNumber: string;
  contactName?: string;
  agentMode: 'ai' | 'human' | 'hybrid';
  playbookId?: string;
  status: string;
  durationSec: number;
  summary?: string;
  transcript?: string;
  sentiment?: string;
  intent?: string;
  budgetInr?: string;
  leadScore?: number;
  nextAction?: string;
  callbackTimeIst?: string;
  recordingUrl?: string;
  whatsappSent?: boolean;
  crmSyncResults?: CrmSyncResult[];
  createdAt: string;
}

export interface AgentPlaybook {
  id: string;
  tenantId: string;
  name: string;
  industry: string;
  agentName: string;
  language: string;
  systemPrompt: string;
  whatsappTemplate: string;
  transferNumber?: string;
  autoWhatsapp: boolean;
  isDefault: boolean;
  updatedAt: string;
}

export interface ComplianceSettings {
  id: string;
  tenantId: string;
  dltEntityId: string;
  dltHeader: string;
  dltTemplateId: string;
  enforceTraiHours: boolean;
  dndScrubEnabled: boolean;
  byocCarrier: string;
  byocSipUri: string;
  updatedAt: string;
}

export interface CrmIntegrationConfig {
  id: string;
  tenantId: string;
  provider: CrmProviderId;
  enabled: boolean;
  config: Record<string, string>;
  lastSyncAt?: string;
  lastSyncStatus?: string;
  updatedAt: string;
}

const DEFAULT_INDIA_PLAYBOOKS: Omit<AgentPlaybook, 'id' | 'tenantId' | 'updatedAt'>[] = [
  {
    name: 'Real Estate Site-Visit Qualifier',
    industry: 'real_estate',
    agentName: 'Aarav',
    language: 'Hinglish',
    systemPrompt:
      'You are Aarav, an AI property advisor calling from India. Speak naturally in warm Hinglish. Qualify preferred BHK configuration, locality, and budget in ₹ lakhs/crores, and offer to book a weekend site visit with an instant WhatsApp brochure & Google Maps pin.',
    whatsappTemplate:
      'Namaste {{contactName}}, thanks for speaking with {{businessName}}! Summary: {{summary}}. Here is your project brochure & site-visit location link.',
    transferNumber: '+918000000001',
    autoWhatsapp: true,
    isDefault: true,
  },
  {
    name: 'E-commerce COD Confirmation & RTO Shield',
    industry: 'ecommerce',
    agentName: 'Diya',
    language: 'Hinglish',
    systemPrompt:
      'You are Diya from the Order Desk. Politely confirm the Cash-on-Delivery order, verify full delivery address and landmark, and mention an instant ₹100 prepaid UPI discount link sent on WhatsApp to reduce RTO.',
    whatsappTemplate:
      'Hi {{contactName}}, confirming your order with {{businessName}}. {{summary}} Pay via UPI now to unlock instant dispatch priority!',
    transferNumber: '+918000000002',
    autoWhatsapp: true,
    isDefault: false,
  },
  {
    name: 'EdTech / Coaching Counsellor',
    industry: 'edtech',
    agentName: 'Riya',
    language: 'English / Hinglish',
    systemPrompt:
      'You are Riya, an academic counsellor. Ask about the student’s target exam or upskilling goal, current timeline, and preferred batch timing (weekend/weekday), then share the syllabus PDF and fee breakdown in ₹ on WhatsApp.',
    whatsappTemplate:
      'Hi {{contactName}}, great talking with you about your learning goals at {{businessName}}. {{summary}} Syllabus & scholarship details attached!',
    transferNumber: '+918000000003',
    autoWhatsapp: true,
    isDefault: false,
  },
  {
    name: 'Payment / EMI / Renewal Reminder',
    industry: 'fintech',
    agentName: 'Kabir',
    language: 'English / Hindi',
    systemPrompt:
      'You are Kabir from Billing & Renewals. Give a polite, empathetic reminder about the upcoming EMI/subscription renewal in INR, confirm if they need a callback or a direct Razorpay/UPI payment link on WhatsApp.',
    whatsappTemplate:
      'Hello {{contactName}}, reminder from {{businessName}}: {{summary}}. Complete your payment safely via UPI/Razorpay.',
    transferNumber: '+918000000004',
    autoWhatsapp: true,
    isDefault: false,
  },
  {
    name: '24/7 Inbound Receptionist & Support Desk',
    industry: 'support',
    agentName: 'Meera',
    language: 'Hinglish',
    systemPrompt:
      'You are Meera, the 24/7 AI receptionist for an Indian business. Answer customer FAQs accurately using the Knowledge Base, capture caller name, intent, and callback slot in IST, and warm-transfer urgent escalations to a human specialist.',
    whatsappTemplate:
      'Namaste {{contactName}}, thank you for calling {{businessName}}. Ticket logged: {{summary}}.',
    transferNumber: '+918000000005',
    autoWhatsapp: true,
    isDefault: false,
  },
];

function isSupabaseConfigured(): boolean {
  return Boolean(
    config.supabase.url &&
      !config.supabase.url.includes('your-project-ref') &&
      config.supabase.serviceRoleKey &&
      !config.supabase.serviceRoleKey.includes('your_supabase')
  );
}

class CtiStoreService {
  private callLogs = new JsonCollection<CtiCallLog>('dial247_call_logs', { maxItems: 5000 });
  private playbooks = new JsonCollection<AgentPlaybook>('dial247_playbooks', { maxItems: 1000 });
  private compliance = new JsonCollection<ComplianceSettings>('dial247_compliance', { maxItems: 500 });
  private integrations = new JsonCollection<CrmIntegrationConfig>('dial247_integrations', {
    maxItems: 1000,
    beforePersist: encryptIntegrationConfig,
    afterLoad: decryptIntegrationConfig,
  });

  public async saveCallLog(log: CtiCallLog): Promise<CtiCallLog> {
    this.callLogs.set(log);

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('cti_call_logs').upsert({
          id: log.id,
          tenant_id: log.tenantId,
          direction: log.direction,
          from_number: log.fromNumber,
          to_number: log.toNumber,
          contact_name: log.contactName || null,
          agent_mode: log.agentMode,
          playbook_id: log.playbookId || null,
          status: log.status,
          duration_sec: log.durationSec,
          summary: log.summary || null,
          transcript: log.transcript || null,
          sentiment: log.sentiment || null,
          intent: log.intent || null,
          budget_inr: log.budgetInr || null,
          lead_score: log.leadScore ?? null,
          next_action: log.nextAction || null,
          callback_time_ist: log.callbackTimeIst || null,
          recording_url: log.recordingUrl || null,
          whatsapp_sent: Boolean(log.whatsappSent),
          crm_sync_results: log.crmSyncResults || [],
          created_at: log.createdAt,
        });
      } catch {
        // Disk JsonCollection remains authoritative fallback when Supabase is unreachable
      }
    }

    return log;
  }

  public async updateCallLog(id: string, patch: Partial<CtiCallLog>): Promise<CtiCallLog | null> {
    const existing = this.callLogs.get(id);
    if (!existing) return null;
    const updated: CtiCallLog = { ...existing, ...patch };
    return this.saveCallLog(updated);
  }

  public getCallLog(id: string): CtiCallLog | undefined {
    return this.callLogs.get(id);
  }

  public deleteCallLog(id: string): boolean {
    return this.callLogs.delete(id);
  }

  public allCallLogsForTenant(tenantId: string): CtiCallLog[] {
    return this.callLogs.filter((c) => c.tenantId === tenantId);
  }

  public listKnownTenantIds(): string[] {
    return Array.from(new Set(this.callLogs.all().map((c) => c.tenantId)));
  }

  public async listCallLogs(tenantId: string, limit = 100): Promise<CtiCallLog[]> {
    const local = this.callLogs
      .filter((c) => c.tenantId === tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);

    if (local.length > 0 || !isSupabaseConfigured()) {
      return local;
    }

    try {
      const { data } = await supabase
        .from('cti_call_logs')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (Array.isArray(data)) {
        return data.map((row: any) => ({
          id: row.id,
          tenantId: row.tenant_id,
          direction: row.direction,
          fromNumber: row.from_number,
          toNumber: row.to_number,
          contactName: row.contact_name || undefined,
          agentMode: row.agent_mode || 'ai',
          playbookId: row.playbook_id || undefined,
          status: row.status,
          durationSec: row.duration_sec || 0,
          summary: row.summary || undefined,
          transcript: row.transcript || undefined,
          sentiment: row.sentiment || undefined,
          intent: row.intent || undefined,
          budgetInr: row.budget_inr || undefined,
          leadScore: row.lead_score ?? undefined,
          nextAction: row.next_action || undefined,
          callbackTimeIst: row.callback_time_ist || undefined,
          recordingUrl: row.recording_url || undefined,
          whatsappSent: Boolean(row.whatsapp_sent),
          crmSyncResults: Array.isArray(row.crm_sync_results) ? row.crm_sync_results : [],
          createdAt: row.created_at,
        }));
      }
    } catch {
      // Fallback to local
    }
    return local;
  }

  public ensureSeededPlaybooks(tenantId: string): AgentPlaybook[] {
    const existing = this.playbooks.filter((p) => p.tenantId === tenantId);
    if (existing.length > 0) return existing;

    const now = new Date().toISOString();
    const seeded: AgentPlaybook[] = DEFAULT_INDIA_PLAYBOOKS.map((tpl, idx) => {
      const item: AgentPlaybook = {
        ...tpl,
        id: `pb_${tenantId}_${idx + 1}`,
        tenantId,
        updatedAt: now,
      };
      this.playbooks.set(item);
      return item;
    });
    return seeded;
  }

  public listPlaybooks(tenantId: string): AgentPlaybook[] {
    return this.ensureSeededPlaybooks(tenantId).sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  public getPlaybook(tenantId: string, id?: string): AgentPlaybook | undefined {
    const list = this.ensureSeededPlaybooks(tenantId);
    if (id) return list.find((p) => p.id === id);
    return list.find((p) => p.isDefault) || list[0];
  }

  public async upsertPlaybook(
    tenantId: string,
    input: Partial<AgentPlaybook> & { name: string; systemPrompt: string }
  ): Promise<AgentPlaybook> {
    this.ensureSeededPlaybooks(tenantId);
    const id = input.id || `pb_${tenantId}_${Date.now()}`;
    const existing = this.playbooks.get(id);
    const now = new Date().toISOString();

    if (input.isDefault) {
      for (const pb of this.playbooks.all()) {
        if (pb.tenantId === tenantId && pb.isDefault && pb.id !== id) {
          this.playbooks.set({ ...pb, isDefault: false });
        }
      }
    }

    const record: AgentPlaybook = {
      id,
      tenantId,
      name: input.name,
      industry: input.industry || existing?.industry || 'general',
      agentName: input.agentName || existing?.agentName || 'Aarav',
      language: input.language || existing?.language || 'Hinglish',
      systemPrompt: input.systemPrompt,
      whatsappTemplate:
        input.whatsappTemplate ||
        existing?.whatsappTemplate ||
        'Namaste {{contactName}}, thanks for speaking with {{businessName}}. {{summary}}',
      transferNumber: input.transferNumber ?? existing?.transferNumber,
      autoWhatsapp: input.autoWhatsapp ?? existing?.autoWhatsapp ?? true,
      isDefault: input.isDefault ?? existing?.isDefault ?? false,
      updatedAt: now,
    };
    this.playbooks.set(record);

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('agent_playbooks').upsert({
          id: record.id,
          tenant_id: record.tenantId,
          name: record.name,
          industry: record.industry,
          agent_name: record.agentName,
          language: record.language,
          system_prompt: record.systemPrompt,
          whatsapp_template: record.whatsappTemplate,
          transfer_number: record.transferNumber || null,
          auto_whatsapp: record.autoWhatsapp,
          is_default: record.isDefault,
          updated_at: record.updatedAt,
        });
      } catch {
        // Disk store remains persisted
      }
    }

    return record;
  }

  public getCompliance(tenantId: string): ComplianceSettings {
    const existing = this.compliance.get(tenantId);
    if (existing) return existing;

    const initial: ComplianceSettings = {
      id: tenantId,
      tenantId,
      dltEntityId: '',
      dltHeader: 'DIALIN',
      dltTemplateId: '',
      enforceTraiHours: true,
      dndScrubEnabled: true,
      byocCarrier: 'telnyx',
      byocSipUri: '',
      updatedAt: new Date().toISOString(),
    };
    this.compliance.set(initial);
    return initial;
  }

  public async saveCompliance(
    tenantId: string,
    patch: Partial<Omit<ComplianceSettings, 'id' | 'tenantId' | 'updatedAt'>>
  ): Promise<ComplianceSettings> {
    const current = this.getCompliance(tenantId);
    const updated: ComplianceSettings = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.compliance.set(updated);

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('dlt_compliance_configs').upsert({
          id: updated.id,
          tenant_id: updated.tenantId,
          dlt_entity_id: updated.dltEntityId,
          dlt_header: updated.dltHeader,
          dlt_template_id: updated.dltTemplateId,
          enforce_trai_hours: updated.enforceTraiHours,
          dnd_scrub_enabled: updated.dndScrubEnabled,
          byoc_carrier: updated.byocCarrier,
          byoc_sip_uri: updated.byocSipUri,
          updated_at: updated.updatedAt,
        });
      } catch {
        // Disk store remains persisted
      }
    }

    return updated;
  }

  public listIntegrations(tenantId: string): CrmIntegrationConfig[] {
    const providers: CrmProviderId[] = ['zoho', 'leadsquared', 'salesforce', 'hubspot', 'google_sheets', 'webhook'];
    return providers.map((provider) => this.getIntegration(tenantId, provider));
  }

  public getIntegration(tenantId: string, provider: CrmProviderId): CrmIntegrationConfig {
    const id = `${tenantId}:${provider}`;
    const existing = this.integrations.get(id);
    if (existing) return existing;

    const empty: CrmIntegrationConfig = {
      id,
      tenantId,
      provider,
      enabled: false,
      config: {},
      updatedAt: new Date().toISOString(),
    };
    this.integrations.set(empty);
    return empty;
  }

  public async saveIntegration(
    tenantId: string,
    provider: CrmProviderId,
    patch: {
      enabled?: boolean;
      config?: Record<string, string>;
      lastSyncAt?: string;
      lastSyncStatus?: string;
    }
  ): Promise<CrmIntegrationConfig> {
    const current = this.getIntegration(tenantId, provider);
    const mergedConfig: Record<string, string> = { ...current.config };
    if (patch.config) {
      for (const [k, v] of Object.entries(patch.config)) {
        if (typeof v === 'string' && !v.includes('••••')) {
          mergedConfig[k] = v;
        }
      }
    }

    const updated: CrmIntegrationConfig = {
      ...current,
      enabled: patch.enabled ?? current.enabled,
      config: mergedConfig,
      lastSyncAt: patch.lastSyncAt ?? current.lastSyncAt,
      lastSyncStatus: patch.lastSyncStatus ?? current.lastSyncStatus,
      updatedAt: new Date().toISOString(),
    };
    this.integrations.set(updated);

    if (isSupabaseConfigured()) {
      try {
        const persisted = encryptIntegrationConfig(updated);
        await supabase.from('crm_integrations').upsert({
          id: persisted.id,
          tenant_id: persisted.tenantId,
          provider: persisted.provider,
          enabled: persisted.enabled,
          config: persisted.config,
          last_sync_at: persisted.lastSyncAt || null,
          last_sync_status: persisted.lastSyncStatus || null,
          updated_at: persisted.updatedAt,
        });
      } catch {
        // Disk store remains persisted
      }
    }

    return updated;
  }
}

export const ctiStoreService = new CtiStoreService();
