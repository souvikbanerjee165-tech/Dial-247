import React, { useEffect, useState } from 'react';
import { KeyRound, Trash2, UserPlus, Users } from 'lucide-react';
import {
  dial247Api,
  getStaffApiKey,
  getTenantId,
  setStaffApiKey,
  setTenantId,
  type TeamUser,
} from '../services/api';

interface SettingsAndTeamProps {
  onWorkspaceUpdated: () => void;
}

export const SettingsAndTeam: React.FC<SettingsAndTeamProps> = ({ onWorkspaceUpdated }) => {
  const [tenantInput, setTenantInput] = useState(getTenantId());
  const [keyInput, setKeyInput] = useState(getStaffApiKey());
  const [team, setTeam] = useState<TeamUser[]>([]);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newRole, setNewRole] = useState('front_desk');
  const [newPassword, setNewPassword] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [teamNotice, setTeamNotice] = useState<string | null>(null);

  const loadTeam = async () => {
    const res = await dial247Api.listTeamUsers();
    if (res.ok && Array.isArray(res.data?.users)) {
      setTeam(res.data.users);
      setTeamNotice(null);
    } else {
      setTeamNotice('Team management requires Super-Admin (ADMIN_API_KEY) privileges.');
    }
  };

  useEffect(() => {
    void loadTeam();
  }, []);

  const handleSaveWorkspace = (e: React.FormEvent) => {
    e.preventDefault();
    setTenantId(tenantInput);
    setStaffApiKey(keyInput);
    setStatus('Workspace credentials saved locally.');
    onWorkspaceUpdated();
    void loadTeam();
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await dial247Api.saveTeamUser({
      name: newName.trim(),
      email: newEmail.trim(),
      role: newRole,
      password: newPassword,
    });
    if (res.ok) {
      setNewName('');
      setNewEmail('');
      setNewPassword('');
      setTeamNotice('Added team member.');
      void loadTeam();
    } else {
      setTeamNotice(res.data?.error || 'Could not add team member (ADMIN_API_KEY required).');
    }
  };

  const handleDelete = async (id: string) => {
    await dial247Api.deleteTeamUser(id);
    void loadTeam();
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <form onSubmit={handleSaveWorkspace} className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-indigo-400" />
          <h2 className="text-base font-semibold text-white">Workspace & Session Settings</h2>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs">
          <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
            <div className="text-slate-400">Region & Timezone</div>
            <div className="mt-0.5 font-semibold text-white">India (Asia/Kolkata IST)</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
            <div className="text-slate-400">Billing Currency</div>
            <div className="mt-0.5 font-semibold text-white">INR (₹)</div>
          </div>
        </div>

        <div>
          <label className="mb-1 block text-xs text-slate-400">Tenant ID (X-Clinic-Id)</label>
          <input
            value={tenantInput}
            onChange={(e) => setTenantInput(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs text-slate-400">Session Token or Admin API Key (X-Staff-Key)</label>
          <input
            type="password"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
          />
        </div>

        <button
          type="submit"
          className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
        >
          Save Workspace Settings
        </button>
        {status && <p className="text-xs text-emerald-300">{status}</p>}
      </form>

      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-emerald-400" />
          <h2 className="text-base font-semibold text-white">Team & Roles</h2>
        </div>

        <form onSubmit={handleAddMember} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            required
            placeholder="Full Name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <input
            required
            type="email"
            placeholder="agent@company.in"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <select
            value={newRole}
            onChange={(e) => setNewRole(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          >
            <option value="front_desk">Agent</option>
            <option value="staff">Staff</option>
            <option value="admin">Workspace Admin</option>
          </select>
          <input
            required
            type="password"
            minLength={8}
            placeholder="Password (min 8)"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <button
            type="submit"
            className="sm:col-span-2 inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            <UserPlus className="h-3.5 w-3.5" /> Add Team Member
          </button>
        </form>

        {teamNotice && <p className="text-[11px] text-amber-300">{teamNotice}</p>}

        <div className="space-y-2">
          {team.map((u) => (
            <div key={u.id} className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
              <div>
                <div className="font-medium text-white">{u.name}</div>
                <div className="text-[11px] text-slate-400">
                  {u.email} • {u.role}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleDelete(u.id)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-500/10 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
