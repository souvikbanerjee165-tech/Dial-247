import { JsonCollection } from '../storage/json-store.js';
import { supabase } from '../../config/supabase.js';
import { config } from '../../config/env.js';

export type OptOutSource = 'manual' | 'caller_request' | 'ncpr_import' | 'whatsapp_stop';

export interface DndOptOutRecord {
  id: string; // `${tenantId}:${phone}`
  tenantId: string;
  phone: string; // E.164 normalized
  reason: string;
  source: OptOutSource;
  createdAt: string;
}

function normalizeE164(raw: string): string {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return `+${digits}`;
}

function isSupabaseConfigured(): boolean {
  return Boolean(
    config.supabase.url &&
      !config.supabase.url.includes('your-project-ref') &&
      config.supabase.serviceRoleKey &&
      !config.supabase.serviceRoleKey.includes('your_supabase')
  );
}

class DndSuppressionService {
  private optOuts = new JsonCollection<DndOptOutRecord>('dial247_dnc_opt_outs', { maxItems: 50000 });

  public isSuppressed(tenantId: string, phone: string): { suppressed: boolean; record?: DndOptOutRecord } {
    const normalized = normalizeE164(phone);
    if (!normalized) return { suppressed: false };

    const tenantHit = this.optOuts.get(`${tenantId}:${normalized}`);
    if (tenantHit) return { suppressed: true, record: tenantHit };

    const globalHit = this.optOuts.get(`global:${normalized}`);
    if (globalHit) return { suppressed: true, record: globalHit };

    return { suppressed: false };
  }

  public async addOptOut(
    tenantId: string,
    phone: string,
    reason = 'Opt-out requested',
    source: OptOutSource = 'manual'
  ): Promise<DndOptOutRecord> {
    const normalized = normalizeE164(phone);
    if (!normalized) {
      throw new Error('Invalid phone number for DND opt-out.');
    }

    const record: DndOptOutRecord = {
      id: `${tenantId}:${normalized}`,
      tenantId,
      phone: normalized,
      reason: reason.trim() || 'Opt-out requested',
      source,
      createdAt: new Date().toISOString(),
    };
    this.optOuts.set(record);

    if (isSupabaseConfigured()) {
      try {
        await supabase.from('dnc_opt_outs').upsert({
          id: record.id,
          tenant_id: record.tenantId,
          phone: record.phone,
          reason: record.reason,
          source: record.source,
          created_at: record.createdAt,
        });
      } catch {
        // Local JsonCollection persists durably
      }
    }
    return record;
  }

  public async bulkImport(
    tenantId: string,
    phones: string[],
    reason = 'NCPR / DND list import',
    source: OptOutSource = 'ncpr_import'
  ): Promise<{ imported: number; skipped: number }> {
    let imported = 0;
    let skipped = 0;
    for (const raw of phones) {
      const normalized = normalizeE164(raw);
      if (!normalized || normalized.length < 10) {
        skipped++;
        continue;
      }
      await this.addOptOut(tenantId, normalized, reason, source);
      imported++;
    }
    return { imported, skipped };
  }

  public async removeOptOut(tenantId: string, phone: string): Promise<boolean> {
    const normalized = normalizeE164(phone);
    const id = `${tenantId}:${normalized}`;
    const removed = this.optOuts.delete(id);
    if (removed && isSupabaseConfigured()) {
      try {
        await supabase.from('dnc_opt_outs').delete().eq('id', id);
      } catch {}
    }
    return removed;
  }

  public listOptOuts(tenantId: string): DndOptOutRecord[] {
    return this.optOuts
      .filter((r) => r.tenantId === tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

export const dndSuppressionService = new DndSuppressionService();
