import type {
  AgentMode,
  AgentPlaybook,
  ComplianceSettings,
  CrmIntegrationConfig,
  CrmLeadRecord,
  CrmProviderId,
  CrmSyncResult,
  CtiCallLog,
  CtiStatusResponse,
} from '../types/dial247';

const API_BASE = ((import.meta as any).env?.VITE_API_URL || '').replace(/\/$/, '');
const KEY_STORAGE = 'dial247_staff_key';
const TENANT_STORAGE = 'dial247_tenant_id';
const USER_STORAGE = 'dial247_user_profile';
const ONBOARDED_STORAGE = 'dial247_onboarded_tenants';

export interface SessionUser {
  name: string;
  email?: string;
  role: string;
  tenantId: string;
  isDemo?: boolean;
}

export interface TeamUser {
  id: string;
  email: string;
  name: string;
  role: string;
  clinicId: string;
  active: boolean;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  action: string;
  actorId: string;
  actorRole?: string;
  details: string;
  ipAddress?: string;
}

export function getStaffApiKey(): string {
  return localStorage.getItem(KEY_STORAGE) || '';
}

export function setStaffApiKey(key: string): void {
  if (key.trim()) {
    localStorage.setItem(KEY_STORAGE, key.trim());
  } else {
    localStorage.removeItem(KEY_STORAGE);
  }
}

export function getTenantId(): string {
  return localStorage.getItem(TENANT_STORAGE) || 'dial247-default';
}

export function setTenantId(tenantId: string): void {
  const clean = tenantId.trim();
  if (clean) {
    localStorage.setItem(TENANT_STORAGE, clean);
  } else {
    localStorage.removeItem(TENANT_STORAGE);
  }
}

export function getSessionUser(): SessionUser | null {
  try {
    const raw = localStorage.getItem(USER_STORAGE);
    return raw ? (JSON.parse(raw) as SessionUser) : null;
  } catch {
    return null;
  }
}

export function setSessionUser(user: SessionUser | null): void {
  if (user) {
    localStorage.setItem(USER_STORAGE, JSON.stringify(user));
    setTenantId(user.tenantId);
  } else {
    localStorage.removeItem(USER_STORAGE);
  }
}

export function clearAuthSession(): void {
  localStorage.removeItem(KEY_STORAGE);
  localStorage.removeItem(USER_STORAGE);
}

export function isTenantOnboarded(tenantId: string): boolean {
  try {
    const arr = JSON.parse(localStorage.getItem(ONBOARDED_STORAGE) || '[]');
    return Array.isArray(arr) && arr.includes(tenantId);
  } catch {
    return false;
  }
}

export function markTenantOnboarded(tenantId: string): void {
  try {
    const arr = JSON.parse(localStorage.getItem(ONBOARDED_STORAGE) || '[]');
    const set = new Set<string>(Array.isArray(arr) ? arr : []);
    set.add(tenantId);
    localStorage.setItem(ONBOARDED_STORAGE, JSON.stringify(Array.from(set)));
  } catch {}
}

async function apiFetch<T = any>(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; data: T }> {
  const headers = new Headers(init.headers || {});
  const staffKey = getStaffApiKey();
  if (staffKey) {
    headers.set('X-Staff-Key', staffKey);
  }
  headers.set('X-Clinic-Id', getTenantId());
  if (!(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const resp = await fetch(`${API_BASE}${path}`, { ...init, headers });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, data };
}

export const dial247Api = {
  // --- Auth & Team ---
  login: (email: string, password: string) =>
    apiFetch<{ success: boolean; token: string; user?: any; error?: string; message?: string }>(
      '/api/v1/auth/staff-login',
      { method: 'POST', body: JSON.stringify({ email, password }) }
    ),

  register: (payload: { name: string; email: string; password: string; workspaceName: string }) =>
    apiFetch<{ success: boolean; token: string; user: any; workspaceName: string; message?: string }>(
      '/api/v1/auth/register',
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  startDemoSession: () =>
    apiFetch<{ success: boolean; token: string; clinicId: string; message?: string }>(
      '/api/v1/auth/demo-session',
      { method: 'POST' }
    ),

  logout: () => apiFetch<{ success: boolean }>('/api/v1/auth/logout', { method: 'POST' }),

  listTeamUsers: () =>
    apiFetch<{ success: boolean; users: TeamUser[]; message?: string }>(
      `/api/v1/auth/staff-users?clinicId=${encodeURIComponent(getTenantId())}`
    ),

  saveTeamUser: (payload: { email: string; name: string; role: string; password: string }) =>
    apiFetch<{ success: boolean; user?: TeamUser; error?: string }>('/api/v1/auth/staff-users', {
      method: 'POST',
      body: JSON.stringify({ ...payload, clinicId: getTenantId(), allowedClinicIds: [getTenantId()] }),
    }),

  deleteTeamUser: (userId: string) =>
    apiFetch<{ success: boolean }>(`/api/v1/auth/staff-users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    }),

  // --- CTI & Voice ---
  getCtiStatus: () => apiFetch<CtiStatusResponse>('/api/v1/cti/status'),

  listCallLogs: () => apiFetch<{ success: boolean; logs: CtiCallLog[] }>('/api/v1/cti/logs'),

  placeCall: (payload: {
    toNumber: string;
    contactName?: string;
    mode: AgentMode;
    playbookId?: string;
    systemPrompt?: string;
    isTransactional?: boolean;
  }) =>
    apiFetch<{ success: boolean; call?: CtiCallLog; message?: string }>('/api/v1/cti/dial', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  hangupCall: (callId: string) =>
    apiFetch<{ success: boolean; message?: string }>(`/api/v1/cti/hangup/${encodeURIComponent(callId)}`, {
      method: 'POST',
    }),

  transferCall: (callId: string, transferTo: string) =>
    apiFetch<{ success: boolean; message?: string }>(`/api/v1/cti/transfer/${encodeURIComponent(callId)}`, {
      method: 'POST',
      body: JSON.stringify({ transferTo }),
    }),

  sendWhatsAppFollowup: (payload: {
    phone: string;
    contactName?: string;
    summary?: string;
    message?: string;
    callId?: string;
  }) =>
    apiFetch<{ success: boolean; sent: boolean; channel: string; error?: string }>(
      '/api/v1/cti/whatsapp-followup',
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  // --- Playbooks & Compliance ---
  listPlaybooks: () => apiFetch<{ success: boolean; playbooks: AgentPlaybook[] }>('/api/v1/cti/playbooks'),

  savePlaybook: (payload: Partial<AgentPlaybook> & { name: string; systemPrompt: string }) =>
    apiFetch<{ success: boolean; playbook: AgentPlaybook; message?: string }>('/api/v1/cti/playbooks', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getCompliance: () => apiFetch<{ success: boolean; compliance: ComplianceSettings }>('/api/v1/cti/compliance'),

  saveCompliance: (patch: Partial<ComplianceSettings>) =>
    apiFetch<{ success: boolean; compliance: ComplianceSettings }>('/api/v1/cti/compliance', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  // --- Security & Audit ---
  getAuditEvents: (limit = 50) =>
    apiFetch<{ success: boolean; count: number; events: AuditEvent[]; message?: string }>(
      `/api/v1/compliance/audit-events?limit=${limit}`
    ),

  verifyAuditChain: () =>
    apiFetch<{ success: boolean; integrity: { valid: boolean; totalEvents?: number; message?: string } }>(
      '/api/v1/compliance/verify-chain'
    ),

  getAuditExportUrl: () => `${API_BASE}/api/v1/compliance/export-audit-log`,

  // --- External CRMs ---
  listIntegrations: () =>
    apiFetch<{ success: boolean; integrations: CrmIntegrationConfig[] }>('/api/v1/integrations'),

  saveIntegration: (provider: CrmProviderId, payload: { enabled?: boolean; config?: Record<string, string> }) =>
    apiFetch<{ success: boolean; integration: CrmIntegrationConfig }>(`/api/v1/integrations/${provider}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  testIntegration: (provider: CrmProviderId) =>
    apiFetch<{ success: boolean; result: CrmSyncResult }>(`/api/v1/integrations/${provider}/test`, {
      method: 'POST',
    }),

  // --- Knowledge Base (RAG) ---
  uploadKnowledgeFile: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return apiFetch<{ success: boolean; message?: string; chunksCount?: number }>('/api/v1/knowledge/upload', {
      method: 'POST',
      body: fd,
    });
  },

  ingestKnowledgeUrl: (url: string) =>
    apiFetch<{ success: boolean; message?: string; chunksCount?: number }>('/api/v1/knowledge/url', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),

  queryKnowledge: (query: string) =>
    apiFetch<{ query: string; chunksFound: number; chunks: Array<{ content: string; similarity?: number }> }>(
      '/api/v1/knowledge/query',
      { method: 'POST', body: JSON.stringify({ query }) }
    ),

  // --- CRM Leads ---
  listLeads: () => apiFetch<{ leads: CrmLeadRecord[]; total?: number }>('/api/v1/crm/leads'),

  // --- DND / NCPR & DPDP ---
  listDnd: () =>
    apiFetch<{ success: boolean; count: number; optOuts: Array<{ id: string; phone: string; reason: string; source: string; createdAt: string }> }>(
      '/api/v1/cti/dnd'
    ),

  addDnd: (phone: string, reason: string) =>
    apiFetch<{ success: boolean; record?: any; message?: string }>('/api/v1/cti/dnd', {
      method: 'POST',
      body: JSON.stringify({ phone, reason }),
    }),

  importDnd: (phones: string[]) =>
    apiFetch<{ success: boolean; imported: number; skipped: number }>('/api/v1/cti/dnd/import', {
      method: 'POST',
      body: JSON.stringify({ phones }),
    }),

  removeDnd: (phone: string) =>
    apiFetch<{ success: boolean }>(`/api/v1/cti/dnd/${encodeURIComponent(phone)}`, {
      method: 'DELETE',
    }),

  dpdpExport: (phone: string) =>
    apiFetch<{ success: boolean; data?: any; message?: string }>('/api/v1/cti/dpdp/export', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    }),

  dpdpErase: (phone: string) =>
    apiFetch<{ success: boolean; result?: any; message?: string }>('/api/v1/cti/dpdp/erase', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    }),

  dpdpPurge: (retentionDays: number) =>
    apiFetch<{ success: boolean; result?: { purgedCalls: number; retentionDays: number } }>('/api/v1/cti/dpdp/purge', {
      method: 'POST',
      body: JSON.stringify({ retentionDays }),
    }),

  // --- India INR Billing & GST ---
  getIndiaPlans: () =>
    apiFetch<{
      success: boolean;
      plans: Array<{ id: string; name: string; monthlyInr: number; includedMinutes: number; overagePerMinInr: number; features: string[] }>;
    }>('/api/v1/india-billing/plans'),

  getIndiaBillingUsage: () =>
    apiFetch<{ success: boolean; estimate: any; invoices: any[] }>('/api/v1/india-billing/usage'),

  saveIndiaBillingProfile: (patch: { planId?: string; legalName?: string; gstin?: string; stateCode?: string; billingEmail?: string }) =>
    apiFetch<{ success: boolean; profile: any }>('/api/v1/india-billing/profile', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  createRazorpayOrder: () =>
    apiFetch<{ success: boolean; invoice: any }>('/api/v1/india-billing/orders', { method: 'POST' }),

  // --- Campaigns, IVR & ACD Queues (Phase 5) ---
  listCampaigns: () => apiFetch<{ success: boolean; campaigns: any[] }>('/api/v1/cti/campaigns'),

  createCampaign: (payload: {
    name: string;
    playbookId?: string;
    agentMode?: AgentMode;
    concurrency?: number;
    maxRetries?: number;
    isTransactional?: boolean;
    leads: Array<{ phone: string; name?: string }>;
  }) =>
    apiFetch<{ success: boolean; campaign: any; dndSkipped: number; duplicatesRemoved: number }>(
      '/api/v1/cti/campaigns',
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  startCampaign: (id: string) =>
    apiFetch<{ success: boolean; campaign: any }>(`/api/v1/cti/campaigns/${encodeURIComponent(id)}/start`, { method: 'POST' }),

  pauseCampaign: (id: string) =>
    apiFetch<{ success: boolean; campaign: any }>(`/api/v1/cti/campaigns/${encodeURIComponent(id)}/pause`, { method: 'POST' }),

  tickCampaign: (id: string, forceWindow = false) =>
    apiFetch<{ success: boolean; campaign: any; dispatched: number; reason?: string }>(
      `/api/v1/cti/campaigns/${encodeURIComponent(id)}/tick`,
      { method: 'POST', body: JSON.stringify({ forceWindow }) }
    ),

  getIvrConfig: () => apiFetch<{ success: boolean; ivr: any }>('/api/v1/cti/ivr'),

  saveIvrConfig: (patch: any) =>
    apiFetch<{ success: boolean; ivr: any }>('/api/v1/cti/ivr', { method: 'PUT', body: JSON.stringify(patch) }),

  assignNextAgent: (queue: 'sales' | 'support') =>
    apiFetch<{ success: boolean; agent: any }>('/api/v1/cti/queues/next-agent', {
      method: 'POST',
      body: JSON.stringify({ queue }),
    }),

  // --- Zoho OAuth & Pre-call CRM Lookup ---
  getZohoOAuthUrl: (redirectUri?: string) =>
    apiFetch<{ success: boolean; url?: string; message?: string }>(
      `/api/v1/integrations/zoho/oauth/url?redirectUri=${encodeURIComponent(redirectUri || `${window.location.origin}/oauth/zoho/callback`)}`
    ),

  lookupCrmContact: (phone: string) =>
    apiFetch<{ success: boolean; context: any }>('/api/v1/integrations/lookup', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    }),

  // --- Supervisor & Metrics (Phase 6) ---
  setSupervisorMode: (callId: string, mode: 'listen' | 'whisper' | 'barge') =>
    apiFetch<{ success: boolean; mode: string }>(`/api/v1/cti/supervisor/${encodeURIComponent(callId)}`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  getOperationalMetrics: () =>
    apiFetch<{ success: boolean; metrics: any }>('/api/v1/cti/metrics'),

  // --- Phase 7: Short-lived WS Ticket & Zoho OAuth Callback ---
  getWsTicket: () =>
    apiFetch<{ success: boolean; ticket: string; wsUrl: string; expiresAt: number }>(
      '/api/v1/cti/ws-ticket',
      { method: 'POST' }
    ),

  exchangeZohoOAuthCode: (code: string, redirectUri?: string) =>
    apiFetch<{ success: boolean; message: string }>('/api/v1/integrations/zoho/oauth/callback', {
      method: 'POST',
      body: JSON.stringify({ code, redirectUri: redirectUri || `${window.location.origin}/oauth/zoho/callback` }),
    }),
};
