import crypto from 'node:crypto';
import {
  CrmIntegrationConfig,
  CrmProviderId,
  CrmSyncResult,
  CtiCallLog,
  ctiStoreService,
} from '../cti/cti-store.service.js';

function maskSecret(val: string): string {
  if (!val) return '';
  if (val.length <= 6) return '••••••••';
  return `${val.slice(0, 3)}••••${val.slice(-3)}`;
}

const SECRET_KEYS = new Set(['clientSecret', 'refreshToken', 'secretKey', 'secret', 'accessKey', 'accessToken']);

class CrmConnectorsService {
  public sanitizeIntegration(item: CrmIntegrationConfig): CrmIntegrationConfig {
    const safeConfig: Record<string, string> = {};
    for (const [k, v] of Object.entries(item.config || {})) {
      safeConfig[k] = SECRET_KEYS.has(k) && v ? maskSecret(v) : v;
    }
    return { ...item, config: safeConfig };
  }

  public async syncCallToEnabledCrms(tenantId: string, callLog: CtiCallLog): Promise<CrmSyncResult[]> {
    const all = ctiStoreService.listIntegrations(tenantId).filter((i) => i.enabled);
    const results: CrmSyncResult[] = [];

    for (const integration of all) {
      const res = await this.pushToProvider(integration, callLog);
      results.push(res);
      await ctiStoreService.saveIntegration(tenantId, integration.provider, {
        lastSyncAt: res.syncedAt,
        lastSyncStatus: res.success ? `OK (${res.statusCode || 200})` : `ERR: ${res.message}`,
      });
    }

    return results;
  }

  public async testConnector(tenantId: string, provider: CrmProviderId): Promise<CrmSyncResult> {
    const integration = ctiStoreService.getIntegration(tenantId, provider);
    const sampleCall: CtiCallLog = {
      id: `test_${Date.now()}`,
      tenantId,
      direction: 'outbound',
      fromNumber: '+918045678900',
      toNumber: '+919820112233',
      contactName: 'Dial247 Test Lead',
      agentMode: 'ai',
      status: 'completed',
      durationSec: 45,
      summary: 'Dial247 CRM connector verification call.',
      sentiment: 'Positive',
      intent: 'Test Verification',
      createdAt: new Date().toISOString(),
    };
    const res = await this.pushToProvider(integration, sampleCall);
    await ctiStoreService.saveIntegration(tenantId, provider, {
      lastSyncAt: res.syncedAt,
      lastSyncStatus: res.success ? `Test OK (${res.statusCode || 200})` : `Test Failed: ${res.message}`,
    });
    return res;
  }

  public buildZohoOAuthAuthorizeUrl(tenantId: string, redirectUri: string): { url?: string; error?: string } {
    const cfg = ctiStoreService.getIntegration(tenantId, 'zoho').config;
    if (!cfg.clientId) {
      return { error: 'Save Zoho Client ID first.' };
    }
    const accountsUrl = (cfg.accountsUrl || 'https://accounts.zoho.in').replace(/\/$/, '');
    const params = new URLSearchParams({
      scope: 'ZohoCRM.modules.ALL,ZohoCRM.users.READ',
      client_id: cfg.clientId,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      redirect_uri: redirectUri,
    });
    return { url: `${accountsUrl}/oauth/v2/auth?${params.toString()}` };
  }

  public async exchangeZohoOAuthCode(
    tenantId: string,
    code: string,
    redirectUri: string
  ): Promise<{ success: boolean; message: string }> {
    const cfg = ctiStoreService.getIntegration(tenantId, 'zoho').config;
    if (!cfg.clientId || !cfg.clientSecret) {
      return { success: false, message: 'Save Zoho clientId and clientSecret before exchanging code.' };
    }
    const accountsUrl = (cfg.accountsUrl || 'https://accounts.zoho.in').replace(/\/$/, '');
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
      code,
    });
    const resp = await fetch(`${accountsUrl}/oauth/v2/token?${params.toString()}`, { method: 'POST' });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.refresh_token) {
      return { success: false, message: data?.error || `Zoho token exchange failed (HTTP ${resp.status})` };
    }
    await ctiStoreService.saveIntegration(tenantId, 'zoho', {
      enabled: true,
      config: { refreshToken: data.refresh_token },
      lastSyncStatus: 'OAuth connected',
      lastSyncAt: new Date().toISOString(),
    });
    return { success: true, message: 'Zoho OAuth connected and refresh token encrypted at rest.' };
  }

  public async lookupContactBeforeCall(tenantId: string, phone: string) {
    const targetDigits = String(phone || '').replace(/\D/g, '').slice(-10);
    const recentCalls = ctiStoreService
      .allCallLogsForTenant(tenantId)
      .filter((c) => c.fromNumber.endsWith(targetDigits) || c.toNumber.endsWith(targetDigits))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 5);

    const lastCall = recentCalls[0] || null;
    return {
      found: recentCalls.length > 0,
      phone,
      contactName: lastCall?.contactName || null,
      previousCallCount: recentCalls.length,
      lastIntent: lastCall?.intent || null,
      lastBudgetInr: lastCall?.budgetInr || null,
      lastSummary: lastCall?.summary || null,
      recentCalls: recentCalls.map((c) => ({
        id: c.id,
        direction: c.direction,
        summary: c.summary,
        createdAt: c.createdAt,
      })),
    };
  }

  private async pushToProvider(
    integration: CrmIntegrationConfig,
    callLog: CtiCallLog
  ): Promise<CrmSyncResult> {
    const syncedAt = new Date().toISOString();
    const { provider, config } = integration;

    try {
      if (provider === 'zoho') {
        return await this.syncZoho(config, callLog, syncedAt);
      }
      if (provider === 'leadsquared') {
        return await this.syncLeadSquared(config, callLog, syncedAt);
      }
      if (provider === 'salesforce') {
        return await this.syncSalesforce(config, callLog, syncedAt);
      }
      if (provider === 'hubspot') {
        return await this.syncHubSpot(config, callLog, syncedAt);
      }
      if (provider === 'google_sheets') {
        return await this.syncGoogleSheets(config, callLog, syncedAt);
      }
      if (provider === 'webhook') {
        return await this.syncWebhook(config, callLog, syncedAt);
      }
      return { provider, success: false, message: `Unsupported provider: ${provider}`, syncedAt };
    } catch (err: any) {
      return {
        provider,
        success: false,
        message: err?.message || 'Unexpected connector error',
        syncedAt,
      };
    }
  }

  private async syncSalesforce(
    cfg: Record<string, string>,
    callLog: CtiCallLog,
    syncedAt: string
  ): Promise<CrmSyncResult> {
    const { clientId, clientSecret, refreshToken } = cfg;
    const loginUrl = (cfg.loginUrl || 'https://login.salesforce.com').replace(/\/$/, '');
    if (!clientId || !clientSecret || !refreshToken) {
      return {
        provider: 'salesforce',
        success: false,
        message: 'Missing Salesforce OAuth credentials (clientId, clientSecret, refreshToken).',
        syncedAt,
      };
    }
    const tokenParams = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    });
    const tokenResp = await fetch(`${loginUrl}/services/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString(),
    });
    const tokenJson: any = await tokenResp.json().catch(() => ({}));
    if (!tokenResp.ok || !tokenJson?.access_token || !tokenJson?.instance_url) {
      return {
        provider: 'salesforce',
        success: false,
        statusCode: tokenResp.status,
        message: tokenJson?.error_description || 'Salesforce OAuth refresh failed.',
        syncedAt,
      };
    }
    const taskResp = await fetch(`${tokenJson.instance_url}/services/data/v59.0/sobjects/Task`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        Subject: `Dial247 ${callLog.direction} Call - ${callLog.contactName || callLog.toNumber}`,
        TaskSubtype: 'Call',
        Status: 'Completed',
        CallDurationInSeconds: Math.max(0, Math.round(callLog.durationSec)),
        Description: callLog.summary || `Status: ${callLog.status}`,
      }),
    });
    return {
      provider: 'salesforce',
      success: taskResp.ok,
      statusCode: taskResp.status,
      message: taskResp.ok ? 'Call Task logged to Salesforce' : `Salesforce API HTTP ${taskResp.status}`,
      syncedAt,
    };
  }

  private async syncHubSpot(
    cfg: Record<string, string>,
    callLog: CtiCallLog,
    syncedAt: string
  ): Promise<CrmSyncResult> {
    const token = cfg.accessToken;
    if (!token) {
      return {
        provider: 'hubspot',
        success: false,
        message: 'Missing HubSpot private app accessToken.',
        syncedAt,
      };
    }
    const resp = await fetch('https://api.hubapi.com/crm/v3/objects/calls', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        properties: {
          hs_timestamp: callLog.createdAt,
          hs_call_title: `Dial247 ${callLog.direction} - ${callLog.contactName || callLog.toNumber}`,
          hs_call_body: callLog.summary || `Status: ${callLog.status}`,
          hs_call_duration: String(Math.max(0, Math.round(callLog.durationSec)) * 1000),
          hs_call_direction: callLog.direction === 'inbound' ? 'INBOUND' : 'OUTBOUND',
          hs_call_status: 'COMPLETED',
        },
      }),
    });
    return {
      provider: 'hubspot',
      success: resp.ok,
      statusCode: resp.status,
      message: resp.ok ? 'Call logged to HubSpot' : `HubSpot API HTTP ${resp.status}`,
      syncedAt,
    };
  }

  private async syncZoho(
    cfg: Record<string, string>,
    callLog: CtiCallLog,
    syncedAt: string
  ): Promise<CrmSyncResult> {
    const { clientId, clientSecret, refreshToken } = cfg;
    const accountsUrl = (cfg.accountsUrl || 'https://accounts.zoho.in').replace(/\/$/, '');
    const apiBase = (cfg.apiBaseUrl || 'https://www.zohoapis.in').replace(/\/$/, '');

    if (!clientId || !clientSecret || !refreshToken) {
      return {
        provider: 'zoho',
        success: false,
        message: 'Missing Zoho OAuth credentials (clientId, clientSecret, refreshToken).',
        syncedAt,
      };
    }

    const tokenParams = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
    });

    const tokenResp = await fetch(`${accountsUrl}/oauth/v2/token?${tokenParams.toString()}`, {
      method: 'POST',
    });
    const tokenJson: any = await tokenResp.json().catch(() => ({}));
    if (!tokenResp.ok || !tokenJson?.access_token) {
      return {
        provider: 'zoho',
        success: false,
        statusCode: tokenResp.status,
        message: tokenJson?.error || 'Failed to refresh Zoho OAuth access token.',
        syncedAt,
      };
    }

    const callPayload = {
      data: [
        {
          Subject: `Dial247 ${callLog.direction} call - ${callLog.contactName || callLog.toNumber}`,
          Call_Type: callLog.direction === 'inbound' ? 'Inbound' : 'Outbound',
          Call_Start_Time: callLog.createdAt,
          Call_Duration: `${Math.max(1, Math.round(callLog.durationSec))} seconds`,
          Call_Result: callLog.status,
          Description: [
            callLog.summary ? `AI Summary: ${callLog.summary}` : '',
            callLog.sentiment ? `Sentiment: ${callLog.sentiment}` : '',
            callLog.intent ? `Intent: ${callLog.intent}` : '',
            callLog.budgetInr ? `Budget: ${callLog.budgetInr}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    };

    const zohoResp = await fetch(`${apiBase}/crm/v6/Calls`, {
      method: 'POST',
      headers: {
        Authorization: `Zoho-oauthtoken ${tokenJson.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(callPayload),
    });

    return {
      provider: 'zoho',
      success: zohoResp.ok,
      statusCode: zohoResp.status,
      message: zohoResp.ok ? 'Call logged to Zoho CRM' : `Zoho API returned HTTP ${zohoResp.status}`,
      syncedAt,
    };
  }

  private async syncLeadSquared(
    cfg: Record<string, string>,
    callLog: CtiCallLog,
    syncedAt: string
  ): Promise<CrmSyncResult> {
    const { accessKey, secretKey } = cfg;
    const apiHost = (cfg.apiHost || 'https://api-in21.leadsquared.com/v2').replace(/\/$/, '');

    if (!accessKey || !secretKey) {
      return {
        provider: 'leadsquared',
        success: false,
        message: 'Missing LeadSquared accessKey or secretKey.',
        syncedAt,
      };
    }

    const phone = callLog.direction === 'inbound' ? callLog.fromNumber : callLog.toNumber;
    const authQs = `accessKey=${encodeURIComponent(accessKey)}&secretKey=${encodeURIComponent(secretKey)}`;

    const leadResp = await fetch(`${apiHost}/LeadManagement.svc/Lead.Capture?${authQs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { Attribute: 'Phone', Value: phone },
        { Attribute: 'FirstName', Value: callLog.contactName || 'Dial247 Caller' },
        { Attribute: 'Source', Value: 'Dial247 AI Telephony' },
        { Attribute: 'Notes', Value: callLog.summary || `Call status: ${callLog.status}` },
      ]),
    });

    const leadJson: any = await leadResp.json().catch(() => ({}));
    const prospectId = leadJson?.Message?.RelatedId || leadJson?.Message?.Id;

    if (prospectId) {
      await fetch(`${apiHost}/ProspectActivity.svc/Create?${authQs}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          RelatedProspectId: prospectId,
          ActivityEvent: Number(cfg.activityEventCode || 21),
          ActivityNote: `${callLog.direction.toUpperCase()} (${callLog.agentMode}) • ${callLog.durationSec}s • ${callLog.summary || callLog.status}`,
          ActivityDateTime: callLog.createdAt,
        }),
      }).catch(() => null);
    }

    return {
      provider: 'leadsquared',
      success: leadResp.ok,
      statusCode: leadResp.status,
      message: leadResp.ok ? 'Lead & activity synced to LeadSquared' : `LeadSquared returned HTTP ${leadResp.status}`,
      syncedAt,
    };
  }

  private async syncGoogleSheets(
    cfg: Record<string, string>,
    callLog: CtiCallLog,
    syncedAt: string
  ): Promise<CrmSyncResult> {
    const webhookUrl = cfg.webhookUrl;
    if (!webhookUrl) {
      return {
        provider: 'google_sheets',
        success: false,
        message: 'Missing Google Apps Script Web App URL.',
        syncedAt,
      };
    }

    const istTime = new Date(callLog.createdAt).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
    });

    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callId: callLog.id,
        timestampIst: istTime,
        direction: callLog.direction,
        fromNumber: callLog.fromNumber,
        toNumber: callLog.toNumber,
        contactName: callLog.contactName || '',
        agentMode: callLog.agentMode,
        status: callLog.status,
        durationSec: callLog.durationSec,
        sentiment: callLog.sentiment || '',
        intent: callLog.intent || '',
        budgetInr: callLog.budgetInr || '',
        summary: callLog.summary || '',
      }),
    });

    return {
      provider: 'google_sheets',
      success: resp.ok,
      statusCode: resp.status,
      message: resp.ok ? 'Row appended to Google Sheet' : `Sheets endpoint returned HTTP ${resp.status}`,
      syncedAt,
    };
  }

  private async syncWebhook(
    cfg: Record<string, string>,
    callLog: CtiCallLog,
    syncedAt: string
  ): Promise<CrmSyncResult> {
    const url = cfg.url;
    if (!url) {
      return {
        provider: 'webhook',
        success: false,
        message: 'Missing target Webhook URL.',
        syncedAt,
      };
    }

    const body = JSON.stringify({
      event: 'dial247.call.completed',
      syncedAt,
      call: callLog,
    });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cfg.secret) {
      const sig = crypto.createHmac('sha256', cfg.secret).update(body).digest('hex');
      headers['X-Dial247-Signature'] = `sha256=${sig}`;
    }

    const resp = await fetch(url, { method: 'POST', headers, body });
    return {
      provider: 'webhook',
      success: resp.ok,
      statusCode: resp.status,
      message: resp.ok ? 'Webhook delivered' : `Webhook returned HTTP ${resp.status}`,
      syncedAt,
    };
  }
}

export const crmConnectorsService = new CrmConnectorsService();
