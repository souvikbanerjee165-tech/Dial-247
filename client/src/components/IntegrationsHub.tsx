import React, { useEffect, useState } from 'react';
import { Chrome, Database, FlaskConical, Save } from 'lucide-react';
import { dial247Api } from '../services/api';
import type { CrmIntegrationConfig, CrmProviderId } from '../types/dial247';

const PROVIDER_META: Record<
  CrmProviderId,
  { title: string; subtitle: string; fields: Array<{ key: string; label: string; placeholder: string; secret?: boolean }> }
> = {
  zoho: {
    title: 'Zoho CRM (India .in DC)',
    subtitle: 'OAuth 2.0 auto-logging to Zoho Calls & Leads via zohoapis.in',
    fields: [
      { key: 'clientId', label: 'Client ID', placeholder: '1000.XXXX' },
      { key: 'clientSecret', label: 'Client Secret', placeholder: '••••', secret: true },
      { key: 'refreshToken', label: 'Refresh Token', placeholder: '1000.XXXX', secret: true },
      { key: 'accountsUrl', label: 'Accounts URL', placeholder: 'https://accounts.zoho.in' },
    ],
  },
  leadsquared: {
    title: 'LeadSquared (India)',
    subtitle: 'Auto-captures leads & phone activity via api-in21.leadsquared.com',
    fields: [
      { key: 'accessKey', label: 'Access Key', placeholder: 'u$r...', secret: true },
      { key: 'secretKey', label: 'Secret Key', placeholder: '••••', secret: true },
      { key: 'apiHost', label: 'API Host', placeholder: 'https://api-in21.leadsquared.com/v2' },
    ],
  },
  salesforce: {
    title: 'Salesforce CRM',
    subtitle: 'OAuth 2.0 refresh flow logging Call Tasks to sobjects/Task (v59.0)',
    fields: [
      { key: 'clientId', label: 'Connected App Client ID', placeholder: '3MVG9...' },
      { key: 'clientSecret', label: 'Client Secret', placeholder: '••••', secret: true },
      { key: 'refreshToken', label: 'Refresh Token', placeholder: '••••', secret: true },
      { key: 'loginUrl', label: 'Login URL', placeholder: 'https://login.salesforce.com' },
    ],
  },
  hubspot: {
    title: 'HubSpot CRM',
    subtitle: 'Private App / OAuth bearer logging calls to crm/v3/objects/calls',
    fields: [
      { key: 'accessToken', label: 'Private App Access Token', placeholder: 'pat-na1-...', secret: true },
    ],
  },
  google_sheets: {
    title: 'Google Sheets (Apps Script)',
    subtitle: 'Appends every call row with IST timestamp, summary & budget in ₹',
    fields: [
      { key: 'webhookUrl', label: 'Apps Script Web App URL', placeholder: 'https://script.google.com/macros/s/.../exec' },
    ],
  },
  webhook: {
    title: 'Custom CRM / ERP Webhook',
    subtitle: 'Signed HMAC-SHA256 JSON webhook (X-Dial247-Signature) on call completion',
    fields: [
      { key: 'url', label: 'Endpoint URL', placeholder: 'https://api.yourapp.in/webhooks/dial247' },
      { key: 'secret', label: 'Signing Secret', placeholder: 'Optional HMAC secret', secret: true },
    ],
  },
};

export const IntegrationsHub: React.FC = () => {
  const [items, setItems] = useState<CrmIntegrationConfig[]>([]);
  const [feedback, setFeedback] = useState<Record<string, string>>({});

  useEffect(() => {
    dial247Api.listIntegrations().then((res) => {
      if (res.ok && res.data?.integrations) {
        setItems(res.data.integrations);
      } else {
        setItems(
          (['zoho', 'leadsquared', 'salesforce', 'hubspot', 'google_sheets', 'webhook'] as CrmProviderId[]).map((provider) => ({
            id: `default:${provider}`,
            tenantId: 'default',
            provider,
            enabled: false,
            config: {},
            updatedAt: new Date().toISOString(),
          }))
        );
      }
    });
  }, []);

  const updateItem = (provider: CrmProviderId, updater: (cur: CrmIntegrationConfig) => CrmIntegrationConfig) => {
    setItems((prev) => prev.map((it) => (it.provider === provider ? updater(it) : it)));
  };

  const handleSave = async (item: CrmIntegrationConfig) => {
    const res = await dial247Api.saveIntegration(item.provider, {
      enabled: item.enabled,
      config: item.config,
    });
    setFeedback((prev) => ({
      ...prev,
      [item.provider]: res.ok ? 'Saved configuration.' : 'Failed to save (check Staff API Key).',
    }));
  };

  const handleTest = async (provider: CrmProviderId) => {
    setFeedback((prev) => ({ ...prev, [provider]: 'Testing connector...' }));
    const res = await dial247Api.testIntegration(provider);
    setFeedback((prev) => ({
      ...prev,
      [provider]: res.data?.result?.message || (res.ok ? 'Sync succeeded.' : 'Test failed.'),
    }));
  };

  const handleZohoOAuth = async () => {
    const res = await dial247Api.getZohoOAuthUrl();
    if (res.ok && res.data?.url) {
      window.open(res.data.url, '_blank', 'noopener,noreferrer');
      setFeedback((prev) => ({ ...prev, zoho: 'Opened Zoho OAuth consent window.' }));
    } else {
      setFeedback((prev) => ({ ...prev, zoho: res.data?.message || 'Save Zoho Client ID first.' }));
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-indigo-500/30 bg-indigo-950/20 p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <Chrome className="mt-0.5 h-5 w-5 text-indigo-400" />
          <div>
            <h3 className="text-sm font-semibold text-white">Dial247 Chrome Extension (Manifest V3)</h3>
            <p className="text-xs text-slate-300">
              Load <code className="rounded bg-slate-900 px-1.5 py-0.5">h:\Dial247\chrome-extension</code> unpacked in Chrome for 1-click calling and screen pops inside Zoho, LeadSquared, Salesforce, or HubSpot.
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        {items.map((item) => {
          const meta = PROVIDER_META[item.provider];
          const handleZohoOAuth = async () => {
    const res = await dial247Api.getZohoOAuthUrl();
    if (res.ok && res.data?.url) {
      window.open(res.data.url, '_blank', 'noopener,noreferrer');
      setFeedback((prev) => ({ ...prev, zoho: 'Opened Zoho OAuth consent window.' }));
    } else {
      setFeedback((prev) => ({ ...prev, zoho: res.data?.message || 'Save Zoho Client ID first.' }));
    }
  };

  return (
            <div key={item.provider} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Database className="h-4 w-4 text-indigo-400" />
                  <div>
                    <h3 className="text-sm font-semibold text-white">{meta.title}</h3>
                    <p className="text-[11px] text-slate-400">{meta.subtitle}</p>
                  </div>
                </div>
                <label className="flex items-center gap-1.5 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={item.enabled}
                    onChange={(e) =>
                      updateItem(item.provider, (c) => ({ ...c, enabled: e.target.checked }))
                    }
                  />
                  Enabled
                </label>
              </div>

              <div className="space-y-2.5">
                {meta.fields.map((f) => (
                  <div key={f.key}>
                    <label className="mb-1 block text-[11px] text-slate-400">{f.label}</label>
                    <input
                      type={f.secret ? 'password' : 'text'}
                      value={item.config[f.key] || ''}
                      placeholder={f.placeholder}
                      onChange={(e) =>
                        updateItem(item.provider, (c) => ({
                          ...c,
                          config: { ...c.config, [f.key]: e.target.value },
                        }))
                      }
                      className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                    />
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSave(item)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                >
                  <Save className="h-3.5 w-3.5" /> Save
                </button>
                <button
                  type="button"
                  onClick={() => handleTest(item.provider)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-medium text-slate-200 hover:border-indigo-500"
                >
                  <FlaskConical className="h-3.5 w-3.5" /> Test Sync
                </button>
                {item.provider === 'zoho' && (
                  <button
                    type="button"
                    onClick={handleZohoOAuth}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
                  >
                    Connect Zoho OAuth
                  </button>
                )}
              </div>

              {(feedback[item.provider] || item.lastSyncStatus) && (
                <p className="text-[11px] text-emerald-300">
                  {feedback[item.provider] || `Last sync: ${item.lastSyncStatus}`}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
