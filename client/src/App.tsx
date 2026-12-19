import { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  BookOpen,
  Clock,
  CreditCard,
  FileCheck2,
  GitBranch,
  Lock,
  LogOut,
  MessageSquare,
  PhoneCall,
  PhoneMissed,
  Plug,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import {
  clearAuthSession,
  dial247Api,
  getSessionUser,
  getStaffApiKey,
  isTenantOnboarded,
  type SessionUser,
} from './services/api';
import type { AgentPlaybook } from './types/dial247';
import { AuthGate } from './components/AuthGate';
import { OnboardingWizard } from './components/OnboardingWizard';
import { DialerConsole } from './components/DialerConsole';
import { ConversationsInbox } from './components/ConversationsInbox';
import { MissedCallsQueue } from './components/MissedCallsQueue';
import { PlaybookStudio } from './components/PlaybookStudio';
import { CampaignsAndIvrPage } from './components/CampaignsAndIvrPage';
import { IntegrationsHub } from './components/IntegrationsHub';
import { ComplianceAndSip } from './components/ComplianceAndSip';
import { LeadsAnalytics } from './components/LeadsAnalytics';
import { BillingInrPage } from './components/BillingInrPage';
import { SecurityCenter } from './components/SecurityCenter';
import { SettingsAndTeam } from './components/SettingsAndTeam';
import { LegalDpdpPage } from './components/LegalDpdpPage';

type NavTab =
  | 'dialer'
  | 'conversations'
  | 'missed'
  | 'campaigns'
  | 'playbooks'
  | 'integrations'
  | 'compliance'
  | 'analytics'
  | 'billing'
  | 'security'
  | 'settings'
  | 'legal';

export function App() {
  const [user, setUser] = useState<SessionUser | null>(() => (getStaffApiKey() ? getSessionUser() : null));
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [activeTab, setActiveTab] = useState<NavTab>('dialer');
  const [playbooks, setPlaybooks] = useState<AgentPlaybook[]>([]);
  const [traiOpen, setTraiOpen] = useState(true);
  const [backendLabel, setBackendLabel] = useState('Connecting...');
  const [oauthNotice, setOauthNotice] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<{ phone?: string; name?: string }>({});

  const loadWorkspaceData = async () => {
    const status = await dial247Api.getCtiStatus();
    if (status.ok && status.data?.success) {
      setTraiOpen(status.data.traiWindowOpen);
      setBackendLabel(
        `${status.data.product} (${status.data.region} • ${status.data.telephonyProvider.toUpperCase()})`
      );
    } else {
      setBackendLabel('Standalone UI (backend :4000 offline)');
    }

    const pbRes = await dial247Api.listPlaybooks();
    if (pbRes.ok && Array.isArray(pbRes.data?.playbooks)) {
      setPlaybooks(pbRes.data.playbooks);
    }
  };

  useEffect(() => {
    if (!user) return;
    void loadWorkspaceData();

    // Handle Zoho OAuth callback redirect (/oauth/zoho/callback?code=...)
    const params = new URLSearchParams(window.location.search);
    const zohoCode = params.get('code');
    if (zohoCode && window.location.pathname.includes('zoho')) {
      dial247Api.exchangeZohoOAuthCode(zohoCode).then((res) => {
        setOauthNotice(res.ok ? res.data?.message || 'Zoho CRM connected!' : res.data?.message || 'Zoho OAuth failed.');
        setActiveTab('integrations');
        window.history.replaceState({}, '', '/');
      });
    }
  }, [user]);

  const handleAuthenticated = (needsOnboarding: boolean) => {
    const session = getSessionUser();
    setUser(session);
    setShowOnboarding(Boolean(needsOnboarding && session && !isTenantOnboarded(session.tenantId)));
  };

  const handleSignOut = async () => {
    await dial247Api.logout().catch(() => null);
    clearAuthSession();
    setUser(null);
    setPlaybooks([]);
    setShowOnboarding(false);
  };

  if (!user) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  const jumpToDialer = (phone: string, name: string) => {
    setPrefill({ phone, name });
    setActiveTab('dialer');
  };

  const navItems: Array<{ id: NavTab; label: string; icon: typeof PhoneCall }> = [
    { id: 'dialer', label: 'Dialer & Switchboard', icon: PhoneCall },
    { id: 'conversations', label: 'Conversations', icon: MessageSquare },
    { id: 'missed', label: 'Missed Calls', icon: PhoneMissed },
    { id: 'campaigns', label: 'Campaigns & IVR', icon: GitBranch },
    { id: 'playbooks', label: 'Playbooks & Knowledge', icon: BookOpen },
    { id: 'integrations', label: 'CRM & Extension', icon: Plug },
    { id: 'compliance', label: 'BYOC SIP & TRAI/DLT', icon: ShieldCheck },
    { id: 'analytics', label: 'Leads & Analytics', icon: BarChart3 },
    { id: 'billing', label: 'INR Billing & GST', icon: CreditCard },
    { id: 'security', label: 'Security Center', icon: Lock },
    { id: 'settings', label: 'Settings & Team', icon: Settings },
    { id: 'legal', label: 'Legal & DPDP', icon: FileCheck2 },
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/90 backdrop-blur px-6 py-3.5">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-lg shadow-indigo-600/30">
              <PhoneCall className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">Dial247</h1>
              <p className="text-xs text-slate-400">
                {user.name} • <span className="font-mono">{user.tenantId}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-indigo-300">
              <Activity className="h-3.5 w-3.5" /> {backendLabel}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 ${
                traiOpen
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
              }`}
            >
              <Clock className="h-3.5 w-3.5" /> {traiOpen ? 'TRAI Open (IST)' : 'Quiet Hours (IST)'}
            </span>
            <button
              type="button"
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-slate-200 hover:border-rose-500 hover:text-rose-200"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign Out
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto flex max-w-7xl flex-col gap-6 p-6 md:flex-row">
        <aside className="w-full shrink-0 md:w-56">
          <nav className="flex flex-row gap-1 overflow-x-auto md:flex-col">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setShowOnboarding(false);
                    setActiveTab(item.id);
                  }}
                  className={`flex items-center gap-2.5 whitespace-nowrap rounded-xl px-3.5 py-2.5 text-left text-xs font-medium transition ${
                    active && !showOnboarding
                      ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/25'
                      : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        </aside>

        <main className="min-w-0 flex-1">
          {oauthNotice && (
            <div className="mb-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
              {oauthNotice}
            </div>
          )}
          {showOnboarding ? (
            <OnboardingWizard
              onComplete={() => {
                setShowOnboarding(false);
                void loadWorkspaceData();
              }}
            />
          ) : (
            <>
              {activeTab === 'dialer' && (
                <DialerConsole
                  playbooks={playbooks}
                  prefillPhone={prefill.phone}
                  prefillName={prefill.name}
                  traiWindowOpen={traiOpen}
                />
              )}
              {activeTab === 'conversations' && <ConversationsInbox onCallContact={jumpToDialer} />}
              {activeTab === 'missed' && <MissedCallsQueue onCallBack={jumpToDialer} />}
              {activeTab === 'campaigns' && <CampaignsAndIvrPage />}
              {activeTab === 'playbooks' && (
                <PlaybookStudio playbooks={playbooks} onPlaybooksUpdated={loadWorkspaceData} />
              )}
              {activeTab === 'integrations' && <IntegrationsHub />}
              {activeTab === 'compliance' && <ComplianceAndSip />}
              {activeTab === 'analytics' && <LeadsAnalytics onCallLead={jumpToDialer} />}
              {activeTab === 'billing' && <BillingInrPage />}
              {activeTab === 'security' && <SecurityCenter />}
              {activeTab === 'settings' && <SettingsAndTeam onWorkspaceUpdated={loadWorkspaceData} />}
              {activeTab === 'legal' && <LegalDpdpPage />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
