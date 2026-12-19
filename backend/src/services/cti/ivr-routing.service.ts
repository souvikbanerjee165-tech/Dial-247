import { JsonCollection } from '../storage/json-store.js';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';

function syncIvrToSupabase(cfg: IvrAndQueueConfig): void {
  if (
    !config.supabase.url ||
    config.supabase.url.includes('your-project-ref') ||
    !config.supabase.serviceRoleKey ||
    config.supabase.serviceRoleKey.includes('your_supabase')
  ) {
    return;
  }
  void supabase
    .from('ivr_queue_configs')
    .upsert({
      id: cfg.id,
      tenant_id: cfg.tenantId,
      business_hours_start_ist: cfg.businessHoursStartIst,
      business_hours_end_ist: cfg.businessHoursEndIst,
      greeting: cfg.greeting,
      after_hours_greeting: cfg.afterHoursGreeting,
      options: cfg.options,
      agents: cfg.agents,
      next_agent_cursor: cfg.nextAgentCursor,
      updated_at: cfg.updatedAt,
    })
    .then(() => undefined, () => undefined);
}

export interface IvrMenuOption {
  digit: string; // '1'..'9', '0'
  label: string;
  action: 'ai_agent' | 'sales_queue' | 'support_queue' | 'transfer_phone' | 'voicemail';
  target?: string;
}

export interface AcdAgent {
  id: string;
  name: string;
  phone: string;
  queue: 'sales' | 'support';
  online: boolean;
}

export interface IvrAndQueueConfig {
  id: string; // tenantId
  tenantId: string;
  businessHoursStartIst: string; // "09:00"
  businessHoursEndIst: string;   // "20:00"
  greeting: string;
  afterHoursGreeting: string;
  options: IvrMenuOption[];
  agents: AcdAgent[];
  nextAgentCursor: Record<string, number>;
  updatedAt: string;
}

class IvrRoutingService {
  private configs = new JsonCollection<IvrAndQueueConfig>('dial247_ivr_queues', { maxItems: 500 });

  public getConfig(tenantId: string): IvrAndQueueConfig {
    const existing = this.configs.get(tenantId);
    if (existing) return existing;

    const seeded: IvrAndQueueConfig = {
      id: tenantId,
      tenantId,
      businessHoursStartIst: '09:00',
      businessHoursEndIst: '20:00',
      greeting: 'Namaste! Welcome to Dial247. Press 1 for Sales, Press 2 for Support, or stay on the line for our AI assistant.',
      afterHoursGreeting: 'Namaste! We are currently closed. Our AI assistant can take your request and book a callback tomorrow.',
      options: [
        { digit: '1', label: 'Sales & Pricing', action: 'sales_queue' },
        { digit: '2', label: 'Customer Support', action: 'support_queue' },
        { digit: '0', label: 'AI Receptionist', action: 'ai_agent' },
      ],
      agents: [
        { id: 'ag_1', name: 'Riya Sharma', phone: '+918000000001', queue: 'sales', online: true },
        { id: 'ag_2', name: 'Arjun Patel', phone: '+918000000002', queue: 'sales', online: true },
        { id: 'ag_3', name: 'Neha Verma', phone: '+918000000003', queue: 'support', online: true },
      ],
      nextAgentCursor: { sales: 0, support: 0 },
      updatedAt: new Date().toISOString(),
    };
    this.configs.set(seeded);
    return seeded;
  }

  public saveConfig(
    tenantId: string,
    patch: Partial<Omit<IvrAndQueueConfig, 'id' | 'tenantId' | 'updatedAt'>>
  ): IvrAndQueueConfig {
    const cur = this.getConfig(tenantId);
    const updated: IvrAndQueueConfig = {
      ...cur,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.configs.set(updated);
    syncIvrToSupabase(updated);
    return updated;
  }

  /**
   * Round-robin ACD agent selector for online agents in the requested queue.
   */
  public assignNextAgent(tenantId: string, queue: 'sales' | 'support'): AcdAgent | null {
    const cfg = this.getConfig(tenantId);
    const online = cfg.agents.filter((a) => a.queue === queue && a.online);
    if (online.length === 0) return null;

    const cursor = cfg.nextAgentCursor[queue] || 0;
    const selected = online[cursor % online.length];
    cfg.nextAgentCursor = {
      ...cfg.nextAgentCursor,
      [queue]: (cursor + 1) % online.length,
    };
    cfg.updatedAt = new Date().toISOString();
    this.configs.set(cfg);
    syncIvrToSupabase(cfg);
    return selected;
  }

  public resolveDtmf(tenantId: string, digit: string): { option: IvrMenuOption | null; assignedAgent: AcdAgent | null } {
    const cfg = this.getConfig(tenantId);
    const option = cfg.options.find((o) => o.digit === String(digit).trim()) || null;
    if (!option) return { option: null, assignedAgent: null };
    if (option.action === 'sales_queue') {
      return { option, assignedAgent: this.assignNextAgent(tenantId, 'sales') };
    }
    if (option.action === 'support_queue') {
      return { option, assignedAgent: this.assignNextAgent(tenantId, 'support') };
    }
    return { option, assignedAgent: null };
  }
}

export const ivrRoutingService = new IvrRoutingService();
