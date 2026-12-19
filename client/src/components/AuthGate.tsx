import React, { useState } from 'react';
import { KeyRound, PhoneCall, ShieldCheck, Sparkles, UserPlus } from 'lucide-react';
import { dial247Api, setSessionUser, setStaffApiKey, setTenantId } from '../services/api';

interface AuthGateProps {
  onAuthenticated: (needsOnboarding: boolean) => void;
}

type AuthMode = 'login' | 'signup' | 'apikey';

export const AuthGate: React.FC<AuthGateProps> = ({ onAuthenticated }) => {
  const [mode, setMode] = useState<AuthMode>('login');
  const [name, setName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [manualTenant, setManualTenant] = useState('dial247-default');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    const res = await dial247Api.login(email.trim(), password);
    setLoading(false);
    if (res.ok && res.data?.token) {
      setStaffApiKey(res.data.token);
      setSessionUser({
        name: res.data.user?.name || email.split('@')[0] || 'Agent',
        email: res.data.user?.email || email,
        role: res.data.user?.role || 'staff',
        tenantId: res.data.user?.clinicId || 'dial247-default',
      });
      onAuthenticated(false);
    } else {
      setError(res.data?.error || res.data?.message || 'Sign in failed. Check email/password or backend status.');
    }
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    const res = await dial247Api.register({
      name: name.trim(),
      workspaceName: workspaceName.trim(),
      email: email.trim(),
      password,
    });
    setLoading(false);
    if (res.ok && res.data?.token) {
      setStaffApiKey(res.data.token);
      setSessionUser({
        name: res.data.user?.name || name,
        email: res.data.user?.email || email,
        role: res.data.user?.role || 'admin',
        tenantId: res.data.user?.clinicId || 'dial247-default',
      });
      onAuthenticated(true);
    } else {
      setError(res.data?.message || 'Could not create workspace.');
    }
  };

  const handleApiKeyLogin = (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) {
      setError('Enter your STAFF_API_KEY or ADMIN_API_KEY.');
      return;
    }
    setStaffApiKey(apiKey.trim());
    setTenantId(manualTenant.trim() || 'dial247-default');
    setSessionUser({
      name: 'API Key Operator',
      role: 'admin',
      tenantId: manualTenant.trim() || 'dial247-default',
    });
    onAuthenticated(false);
  };

  const handleDemoSandbox = async () => {
    setLoading(true);
    setError(null);
    const res = await dial247Api.startDemoSession();
    setLoading(false);
    if (res.ok && res.data?.token) {
      setStaffApiKey(res.data.token);
      setSessionUser({
        name: 'Demo Evaluator',
        role: 'demo',
        tenantId: res.data.clinicId || 'clinic-demo-sandbox',
        isDemo: true,
      });
      onAuthenticated(false);
    } else {
      setError(res.data?.message || 'Demo sandbox is disabled on this server.');
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 p-6 text-slate-100">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-7 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-lg shadow-indigo-600/30">
            <PhoneCall className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-white">Dial247</h1>
            <p className="text-xs text-slate-400">India AI Cloud Telephony & CRM CTI</p>
          </div>
        </div>

        <div className="mb-5 grid grid-cols-3 gap-1.5 rounded-xl bg-slate-950 p-1 text-xs">
          {[
            { id: 'login', label: 'Sign In' },
            { id: 'signup', label: 'Create Workspace' },
            { id: 'apikey', label: 'API Key' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setMode(tab.id as AuthMode);
                setError(null);
              }}
              className={`rounded-lg py-2 font-medium transition ${
                mode === tab.id ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {mode === 'login' && (
          <form onSubmit={handleLogin} className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Work Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.in"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Password</label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
        )}

        {mode === 'signup' && (
          <form onSubmit={handleSignup} className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Your Name</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Aarav Mehta"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Company / Workspace Name</label>
              <input
                required
                value={workspaceName}
                onChange={(e) => setWorkspaceName(e.target.value)}
                placeholder="Acme Realty Mumbai"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Work Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="founder@acmerealty.in"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Password (min 8 chars)</label>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <UserPlus className="h-4 w-4" />
              {loading ? 'Creating...' : 'Create Isolated Workspace'}
            </button>
          </form>
        )}

        {mode === 'apikey' && (
          <form onSubmit={handleApiKeyLogin} className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Tenant ID (X-Clinic-Id)</label>
              <input
                value={manualTenant}
                onChange={(e) => setManualTenant(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 font-mono text-xs text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">ADMIN_API_KEY or Session Token</label>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Paste key..."
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 font-mono text-xs text-white"
              />
            </div>
            <button
              type="submit"
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500"
            >
              <KeyRound className="h-4 w-4" /> Connect with Key
            </button>
          </form>
        )}

        {error && (
          <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="mt-5 border-t border-slate-800 pt-4">
          <button
            type="button"
            disabled={loading}
            onClick={handleDemoSandbox}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 py-2.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" /> Try Interactive Demo Sandbox
          </button>
          <p className="mt-3 flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
            <ShieldCheck className="h-3.5 w-3.5" /> Scrypt auth • Tenant-isolated • DPDP & TRAI ready
          </p>
        </div>
      </div>
    </div>
  );
};
