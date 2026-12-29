import React, { useEffect, useState } from 'react';
import {
  UserX,
  AlertTriangle,
  ShieldAlert,
  User,
  Save,
  CheckCircle2,
  Building2,
  Mail,
  Phone,
} from 'lucide-react';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://inkpdf-api.madoda.workers.dev';

function splitName(user) {
  const first = user?.first_name ?? user?.firstName ?? '';
  const last = user?.last_name ?? user?.lastName ?? '';
  if (first || last) return { firstName: first, lastName: last };

  const full = String(user?.full_name ?? user?.name ?? '').trim();
  if (!full) return { firstName: '', lastName: '' };

  const parts = full.split(/\s+/);
  return {
    firstName: parts[0] || '',
    lastName: parts.slice(1).join(' '),
  };
}

function buildProfileState(user) {
  const { firstName, lastName } = splitName(user);
  return {
    firstName,
    lastName,
    email: user?.email ?? '',
    company: user?.company ?? user?.company_name ?? '',
    whatsappNumber: user?.whatsapp_number ?? user?.phone_e164 ?? '',
    whatsappOptIn: Boolean(user?.whatsapp_opt_in ?? user?.whatsappOptIn ?? false),
    marketingConsent: Boolean(user?.marketing_consent ?? user?.marketingConsent ?? false),
  };
}

export default function AccountSettings({ user, onAccountDeleted, onProfileUpdated }) {
  const [profile, setProfile] = useState(() => buildProfileState(user));
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileSaved, setProfileSaved] = useState('');

  const [confirmText, setConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setProfile(buildProfileState(user));
  }, [user]);

  const handleProfileChange = (field) => (e) => {
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    setProfileSaved('');
    setProfileError('');
    setProfile((prev) => ({ ...prev, [field]: value }));
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    setSavingProfile(true);
    setProfileError('');
    setProfileSaved('');

    const payload = {
      first_name: profile.firstName.trim(),
      last_name: profile.lastName.trim(),
      email: profile.email.trim(),
      company: profile.company.trim(),
      whatsapp_number: profile.whatsappNumber.trim(),
      whatsapp_opt_in: profile.whatsappOptIn,
      marketing_consent: profile.marketingConsent,
    };

    try {
      const token = localStorage.getItem('inkpdf_token');
      const res = await fetch(`${API_BASE_URL}/api/account/profile`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to update profile');

      const mergedUser = {
        ...(user || {}),
        ...(data.user || payload),
      };
      localStorage.setItem('inkpdf_user', JSON.stringify(mergedUser));
      setProfile(buildProfileState(mergedUser));

      if (data.email_change_pending && data.pending_email) {
        setProfileSaved(
          `Profile saved. Verification sent to ${data.pending_email} — your current login email stays active until confirmed.`
        );
      } else {
        setProfileSaved('Profile preferences saved.');
      }

      onProfileUpdated?.(mergedUser);
    } catch (err) {
      console.error('Profile update error:', err);
      setProfileError(err.message);
    } finally {
      setSavingProfile(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (confirmText !== 'DELETE') return;

    setDeleting(true);
    setError('');

    try {
      const token = localStorage.getItem('inkpdf_token');
      const res = await fetch(`${API_BASE_URL}/api/account`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to delete account');

      localStorage.removeItem('inkpdf_token');
      localStorage.removeItem('inkpdf_user');
      onAccountDeleted();
    } catch (err) {
      console.error('Deletion error:', err);
      setError(err.message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-indigo-600">Account & Data Privacy (POPIA)</h2>
          <p className="text-sm text-slate-600">Manage your profile details, communication preferences, and personal data rights.</p>
        </div>
      </div>

      <div className="w-full space-y-6">
        {/* Profile Manager */}
        <form
          onSubmit={handleSaveProfile}
          className="p-6 bg-white border border-slate-200 rounded-xl space-y-5 shadow-sm"
        >
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2">
              <User className="w-5 h-5 text-indigo-600" />
              <div>
                <h3 className="text-base font-bold text-slate-900">Profile Manager</h3>
                <p className="text-xs text-slate-500">Update your identity, company info, and WhatsApp/marketing consent.</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-slate-700">Name</span>
              <input
                type="text"
                value={profile.firstName}
                onChange={handleProfileChange('firstName')}
                placeholder="First name"
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-semibold text-slate-700">Surname</span>
              <input
                type="text"
                value={profile.lastName}
                onChange={handleProfileChange('lastName')}
                placeholder="Last name"
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
            </label>

            <label className="block space-y-1">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Mail className="w-3.5 h-3.5 text-slate-400" />
                <span>Email</span>
              </span>
              <input
                type="email"
                value={profile.email}
                onChange={handleProfileChange('email')}
                placeholder="name@company.co.za"
                required
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
              {user?.pending_email && (
                <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-2 py-1">
                  Pending verification: <strong className="font-semibold">{user.pending_email}</strong>. Check your inbox before the 24-hour link expires; your current email stays active until confirmed.
                </p>
              )}
            </label>

            <label className="block space-y-1">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Building2 className="w-3.5 h-3.5 text-slate-400" />
                <span>Company</span>
              </span>
              <input
                type="text"
                value={profile.company}
                onChange={handleProfileChange('company')}
                placeholder="Company or trading name"
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
            </label>

            <label className="block space-y-1 sm:col-span-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Phone className="w-3.5 h-3.5 text-slate-400" />
                <span>WhatsApp Number</span>
              </span>
              <input
                type="tel"
                value={profile.whatsappNumber}
                onChange={handleProfileChange('whatsappNumber')}
                placeholder="+27821234567"
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
            </label>
          </div>

          <div className="space-y-3 pt-2 border-t border-slate-100">
            <label className="flex items-start gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={profile.whatsappOptIn}
                onChange={handleProfileChange('whatsappOptIn')}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-600"
              />
              <div className="text-xs">
                <div className="font-semibold text-slate-800">
                  WhatsApp Notifications ({profile.whatsappOptIn ? 'Opted In' : 'Opted Out'})
                </div>
                <div className="text-slate-600">
                  Receive envelope invites, sequential handoffs, reminders, and completion alerts on WhatsApp. Uncheck to opt out.
                </div>
              </div>
            </label>

            <label className="flex items-start gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={profile.marketingConsent}
                onChange={handleProfileChange('marketingConsent')}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-600"
              />
              <div className="text-xs">
                <div className="font-semibold text-slate-800">Marketing Consent</div>
                <div className="text-slate-600">
                  Allow InkPDF to send product updates, feature releases, and promotional communications under POPIA.
                </div>
              </div>
            </label>
          </div>

          {profileError && <p className="text-xs text-red-600 font-medium">{profileError}</p>}
          {profileSaved && (
            <div className="flex items-center gap-1.5 text-xs text-emerald-700 font-medium">
              <CheckCircle2 className="w-4 h-4" />
              <span>{profileSaved}</span>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={savingProfile}
              className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold rounded-lg transition shadow-sm text-sm"
            >
              <Save className="w-4 h-4" />
              <span>{savingProfile ? 'Saving...' : 'Save Profile'}</span>
            </button>
          </div>
        </form>

        {/* POPIA Erasure */}
        <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-3 shadow-sm">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <ShieldAlert className="w-5 h-5 text-amber-600" />
            <span>Right to Erasure (Section 24 of POPIA)</span>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            You have the right to request the permanent destruction or deletion of your personal information held by InkPDF. Once executed, your account, billing history links, and associated database records will be permanently erased from our PostgreSQL database. This action cannot be undone.
          </p>
          <div className="text-xs text-slate-500 pt-1">
            Currently signed in as: <strong className="text-indigo-600">{user?.email}</strong>
          </div>
        </div>

        {/* Danger Zone */}
        <div className="p-6 bg-red-50/50 border border-red-200 rounded-xl space-y-4 shadow-sm">
          <div className="flex items-center gap-2 text-sm font-bold text-red-700">
            <AlertTriangle className="w-5 h-5 text-red-600" />
            <span>Danger Zone: Permanent Account Deletion</span>
          </div>
          <p className="text-xs text-red-600">
            To confirm permanent deletion, please type <strong className="font-mono bg-red-100 px-1.5 py-0.5 rounded text-red-800">DELETE</strong> below:
          </p>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder="Type DELETE to enable button"
            className="w-full px-3 py-2 bg-white border border-red-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-red-600"
          />

          {error && <p className="text-xs text-red-600 font-medium">{error}</p>}

          <div className="flex justify-end pt-2">
            <button
              disabled={confirmText !== 'DELETE' || deleting}
              onClick={handleDeleteAccount}
              className="flex items-center gap-2 px-6 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-red-600/20 text-sm"
            >
              <UserX className="w-4 h-4" />
              <span>{deleting ? 'Permanently Deleting...' : 'Permanently Delete My Account'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}