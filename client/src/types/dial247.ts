export type AgentMode = 'ai' | 'human' | 'hybrid';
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
  agentMode: AgentMode;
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

export interface ActiveVoiceLine {
  call_id: string;
  direction: 'inbound' | 'outbound';
  from_number: string;
  to_number: string;
  contact_name?: string;
  mode: AgentMode;
  status: string;
  started_at: string;
  transferred_to?: string;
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

export interface CrmLeadRecord {
  id: string;
  businessId: string;
  name: string;
  phone: string;
  email: string | null;
  business: string | null;
  interest: string | null;
  budget: string | null;
  leadScore: number;
  conversationSummary: string;
  appointmentStatus: string;
  lastInteraction: string;
  tags: string[];
}

export interface CtiStatusResponse {
  success: boolean;
  product: string;
  region: string;
  timezone: string;
  currency: string;
  telephonyProvider: string;
  dltComplianceReady: boolean;
  traiWindowOpen: boolean;
  istHour: number;
  voiceEngineUrl: string;
}
