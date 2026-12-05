import React, { useState } from 'react';
import {
  Download,
  FlaskConical,
  HardDrive,
  KeyRound,
  Languages,
  LogIn,
  LogOut,
  Mail,
  RefreshCw,
  ShieldCheck,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import { LanguageCode } from '../../types/domain';

const LANGUAGES: Array<{ code: LanguageCode; label: string; nativeLabel: string }> = [
  { code: 'en', label: 'English', nativeLabel: 'English' },
  { code: 'kn', label: 'Kannada', nativeLabel: 'ಕನ್ನಡ' },
  { code: 'hi', label: 'Hindi', nativeLabel: 'हिन्दी' },
];

export const SettingsView: React.FC = () => {
  const {
    role,
    language,
    messages,
    profile,
    diagnostics,
    swStatus,
    applySwUpdate,
    pwaInstall,
    network,
    offlineTestMode,
    setOfflineTestMode,
    changeLanguage,
    switchRole,
    resetLocalStorage,
    authUser,
    authStatus,
    openAuthModal,
    linkAccountContact,
    logoutAccount,
  } = usePathweave();

  const [resetConfirmed, setResetConfirmed] = useState(false);
  const [showLinkForm, setShowLinkForm] = useState(false);
  const [linkContactValue, setLinkContactValue] = useState('');
  const [linkCurrentPassword, setLinkCurrentPassword] = useState('');
  const [linkNewPassword, setLinkNewPassword] = useState('');
  const [linkConfirmPassword, setLinkConfirmPassword] = useState('');
  const [linkSaving, setLinkSaving] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkSuccess, setLinkSuccess] = useState<string | null>(null);

  const needsContactMigration = Boolean(authUser && !authUser.email && !authUser.phone);

  const handleLinkContactSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (linkSaving || !authUser) return;
    const trimmedContact = linkContactValue.trim();
    if (!trimmedContact && !linkNewPassword) {
      setLinkError('Enter an email address, mobile phone number, or a new password.');
      return;
    }
    if (!linkCurrentPassword) {
      setLinkError('Enter your current password or PIN to confirm.');
      return;
    }
    if (linkNewPassword && linkNewPassword.length < 8) {
      setLinkError('New password must be at least 8 characters.');
      return;
    }
    if (linkNewPassword && linkNewPassword !== linkConfirmPassword) {
      setLinkError('New passwords do not match.');
      return;
    }

    setLinkSaving(true);
    setLinkError(null);
    setLinkSuccess(null);
    try {
      const result = await linkAccountContact({
        currentPassword: linkCurrentPassword,
        ...(trimmedContact ? { identifier: trimmedContact } : {}),
        ...(linkNewPassword
          ? { newPassword: linkNewPassword, confirmNewPassword: linkConfirmPassword }
          : {}),
      });
      setLinkContactValue('');
      setLinkCurrentPassword('');
      setLinkNewPassword('');
      setLinkConfirmPassword('');
      setShowLinkForm(false);
      setLinkSuccess(
        result.passwordUpdated
          ? 'Account contact details and password updated. You can now sign in with your email/phone and new password.'
          : 'Account contact details linked. Your existing data and progress are unchanged.'
      );
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : 'Unable to update account details.');
    } finally {
      setLinkSaving(false);
    }
  };
  const [resetMessage, setResetMessage] = useState<string | null>(null);
  const [showIOSGuide, setShowIOSGuide] = useState(false);
  const [showQaTestPanel, setShowQaTestPanel] = useState<boolean>(
    () => import.meta.env.DEV || offlineTestMode
  );

  const handleReset = async () => {
    await resetLocalStorage();
    setResetConfirmed(false);
    setResetMessage(
      'Cleared saved learning progress, downloads, and sync queue. Seeded curriculum stores remain intact.'
    );
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h2 className="text-2xl font-semibold text-slate-900">{messages.settings.title}</h2>
        <p className="mt-1 text-sm text-slate-600">{messages.settings.subtitle}</p>
      </div>

      {/* Development-Only / QA Offline Test Mode */}
      {showQaTestPanel || offlineTestMode ? (
        <section className="rounded-xl border border-amber-200 bg-amber-50/60 p-6">
          <div className="flex items-start gap-3">
            <FlaskConical className="mt-0.5 h-5 w-5 text-amber-800 shrink-0" aria-hidden="true" />
            <div className="flex-1">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">
                    Offline Test Mode (Development Simulation)
                  </h3>
                  <p className="mt-1 text-sm text-slate-700">
                    Simulate going offline without unplugging Wi-Fi, open downloaded lessons,
                    complete quizzes, refresh while offline, and inspect queued sync events upon
                    reconnection.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setOfflineTestMode(!offlineTestMode)}
                    className={`min-h-[44px] rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      offlineTestMode
                        ? 'bg-amber-700 text-white hover:bg-amber-800'
                        : 'border border-amber-400 bg-white text-amber-950 hover:bg-amber-100'
                    }`}
                  >
                    {offlineTestMode ? 'Disable Simulated Offline' : 'Enable Simulated Offline'}
                  </button>
                  {!import.meta.env.DEV && !offlineTestMode && (
                    <button
                      type="button"
                      onClick={() => setShowQaTestPanel(false)}
                      className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Hide
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs text-slate-700">
                <div className="rounded-lg border border-amber-200 bg-white p-3">
                  <span className="font-semibold text-slate-900">Simulated Offline Mode: </span>
                  <span>{offlineTestMode ? 'ACTIVE (Persisted in IndexedDB)' : 'Off'}</span>
                </div>
                <div className="rounded-lg border border-amber-200 bg-white p-3">
                  <span className="font-semibold text-slate-900">Actual Network Hardware: </span>
                  <span>
                    {network.browserOnline
                      ? network.serverReachable
                        ? 'Connected & Server Reachable'
                        : 'Browser Online, Server Unreachable'
                      : 'Disconnected (Actual Offline)'}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section className="rounded-xl border border-slate-200 bg-white p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs text-slate-600">
            <FlaskConical className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />
            <span>
              Development Offline Test Mode is hidden in production builds.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowQaTestPanel(true)}
            className="min-h-[36px] rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
          >
            Open Offline Test Mode
          </button>
        </section>
      )}

      {/* Language Selection */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex items-start gap-3">
          <Languages className="mt-0.5 h-5 w-5 text-teal-700 shrink-0" aria-hidden="true" />
          <div className="flex-1">
            <h3 className="text-base font-semibold text-slate-900">
              {messages.settings.languageSection}
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              Choose the interface and curriculum display language. Saved locally in IndexedDB.
            </p>
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {LANGUAGES.map((item) => {
                const active = language === item.code;
                return (
                  <button
                    key={item.code}
                    type="button"
                    onClick={() => changeLanguage(item.code)}
                    className={`flex min-h-[48px] items-center justify-between rounded-lg border px-4 py-3 text-left transition-colors ${
                      active
                        ? 'border-teal-700 bg-teal-50 text-teal-900'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <div>
                      <div className="text-sm font-semibold">{item.nativeLabel}</div>
                      <div className="text-xs text-slate-500">{item.label}</div>
                    </div>
                    {active && (
                      <span className="text-xs font-semibold text-teal-700">Active</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Account & Server Authentication */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex items-start gap-3">
          <KeyRound className="mt-0.5 h-5 w-5 text-teal-700 shrink-0" aria-hidden="true" />
          <div className="flex-1">
            <h3 className="text-base font-semibold text-slate-900">Account & Authentication</h3>
            {authUser ? (
              <div className="mt-1 space-y-1 text-sm text-slate-600">
                <p>
                  Signed in as <span className="font-semibold text-slate-900">{authUser.name}</span>{' '}
                  · <span className="capitalize">{authUser.role}</span>
                  {authUser.grade ? ` · Grade ${authUser.grade}` : ''}
                </p>
                <p className="text-xs text-slate-600">
                  {authUser.email && (
                    <>
                      Email: <span className="font-medium text-slate-800">{authUser.email}</span>
                      {authUser.phone ? ' · ' : ''}
                    </>
                  )}
                  {authUser.phone && (
                    <>
                      Phone: <span className="font-medium text-slate-800">{authUser.phone}</span>
                    </>
                  )}
                  {!authUser.email && !authUser.phone && (
                    <>
                      Legacy Login Code:{' '}
                      <span className="font-mono font-medium text-slate-800">
                        {authUser.loginCode}
                      </span>
                    </>
                  )}
                </p>
                <p className="text-xs text-slate-500">
                  Status:{' '}
                  <span className="font-medium text-slate-700">
                    {authStatus === 'authenticated'
                      ? 'Verified server session'
                      : 'Cached offline session (reconnect to sync or edit account)'}
                  </span>
                </p>
              </div>
            ) : (
              <p className="mt-1 text-sm text-slate-600">
                Using offline student lessons locally. Sign in or create an account with your email
                address or mobile phone number to sync progress or access the Teacher Dashboard.
              </p>
            )}
            <p className="mt-2 text-xs text-slate-500">
              Passwords and session tokens are never stored in browser storage.
            </p>

            {linkSuccess && (
              <div
                role="status"
                className="mt-3 rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs font-medium text-teal-900"
              >
                {linkSuccess}
              </div>
            )}

            {needsContactMigration && authStatus === 'authenticated' && !showLinkForm && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                <span>
                  This existing account uses a login code. Link an email address or mobile phone
                  number so you can sign in normally without losing any data.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setShowLinkForm(true);
                    setLinkError(null);
                    setLinkSuccess(null);
                  }}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1 text-xs font-semibold text-white hover:bg-slate-800 shrink-0"
                >
                  <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                  Link Email or Phone
                </button>
              </div>
            )}

            <div className="mt-4 flex flex-wrap gap-3">
              {authUser ? (
                <>
                  <button
                    type="button"
                    onClick={() => openAuthModal('login')}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <LogIn className="h-4 w-4 text-teal-700" aria-hidden="true" />
                    Switch Account
                  </button>
                  {authStatus === 'authenticated' && network.isOnline && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowLinkForm((prev) => !prev);
                        setLinkError(null);
                      }}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      <Mail className="h-4 w-4 text-teal-700" aria-hidden="true" />
                      {needsContactMigration ? 'Link Email / Phone' : 'Update Contact / Password'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void logoutAccount()}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-5 py-2 text-sm font-semibold text-red-800 hover:bg-red-100"
                  >
                    <LogOut className="h-4 w-4" aria-hidden="true" />
                    Logout
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => openAuthModal('login')}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
                  >
                    <LogIn className="h-4 w-4" aria-hidden="true" />
                    Sign In
                  </button>
                  <button
                    type="button"
                    onClick={() => openAuthModal('register')}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <UserPlus className="h-4 w-4 text-teal-700" aria-hidden="true" />
                    Create Account
                  </button>
                </>
              )}
            </div>

            {authUser && showLinkForm && (
              <form
                onSubmit={handleLinkContactSubmit}
                className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3"
              >
                <div className="text-xs font-semibold text-slate-900">
                  {needsContactMigration
                    ? 'Link Email or Mobile Phone to Existing Account'
                    : 'Update Email, Phone, or Password'}
                </div>
                {linkError && (
                  <div
                    role="alert"
                    className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800"
                  >
                    {linkError}
                  </div>
                )}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="settings-link-contact"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Email or Mobile Phone
                    </label>
                    <input
                      id="settings-link-contact"
                      type="text"
                      value={linkContactValue}
                      onChange={(e) => setLinkContactValue(e.target.value)}
                      placeholder="name@example.com or 9876543210"
                      className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="settings-current-password"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Current Password or PIN (required)
                    </label>
                    <input
                      id="settings-current-password"
                      type="password"
                      autoComplete="current-password"
                      required
                      value={linkCurrentPassword}
                      onChange={(e) => setLinkCurrentPassword(e.target.value)}
                      placeholder="Verify current password / PIN"
                      className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="settings-new-password"
                      className="block text-xs font-medium text-slate-700"
                    >
                      New Password (optional, min 8 chars)
                    </label>
                    <input
                      id="settings-new-password"
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      value={linkNewPassword}
                      onChange={(e) => setLinkNewPassword(e.target.value)}
                      placeholder="Leave blank to keep current"
                      className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="settings-confirm-password"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Confirm New Password
                    </label>
                    <input
                      id="settings-confirm-password"
                      type="password"
                      autoComplete="new-password"
                      value={linkConfirmPassword}
                      onChange={(e) => setLinkConfirmPassword(e.target.value)}
                      placeholder="Re-enter new password"
                      className="mt-1 min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={linkSaving || !network.isOnline}
                    className="min-h-[38px] rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                  >
                    {linkSaving ? 'Saving...' : 'Save Changes'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowLinkForm(false);
                      setLinkCurrentPassword('');
                      setLinkNewPassword('');
                      setLinkConfirmPassword('');
                      setLinkError(null);
                    }}
                    className="min-h-[38px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      </section>

      {/* Role Switcher */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex items-start gap-3">
          <UserCheck className="mt-0.5 h-5 w-5 text-teal-700 shrink-0" aria-hidden="true" />
          <div className="flex-1">
            <h3 className="text-base font-semibold text-slate-900">
              {messages.settings.roleSection}
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              Active profile: <span className="font-medium text-slate-900">{profile.name}</span> ·{' '}
              {profile.schoolName} · {profile.gradeOrSubject}
            </p>
            {authUser?.role === 'teacher' ? (
              <div className="mt-4 flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() => switchRole('teacher')}
                  className={`min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    role === 'teacher'
                      ? 'bg-slate-900 text-white'
                      : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {messages.teacherPortal}
                </button>
                <button
                  type="button"
                  onClick={() => switchRole('student')}
                  className={`min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    role === 'student'
                      ? 'bg-teal-700 text-white'
                      : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {messages.studentPortal}
                </button>
              </div>
            ) : authUser?.role === 'student' ? (
              <p className="mt-3 text-xs text-slate-600">
                Your account is registered as a Student. Teacher features are restricted to Teacher
                accounts. Use <strong>Logout</strong> above to switch accounts.
              </p>
            ) : (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <p className="text-xs text-slate-600">
                  Sign in with a Teacher account to access the Teacher Dashboard.
                </p>
                <button
                  type="button"
                  onClick={() => openAuthModal('login')}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                >
                  Sign In
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Local Storage Architecture & Diagnostics */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex items-start gap-3">
          <HardDrive className="mt-0.5 h-5 w-5 text-teal-700 shrink-0" aria-hidden="true" />
          <div className="flex-1">
            <h3 className="text-base font-semibold text-slate-900">
              {messages.settings.storageSection}
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              Active storage adapter:{' '}
              <span className="font-mono font-medium text-slate-900">
                {diagnostics?.engine ?? 'Initializing...'}
              </span>{' '}
              · Database: <span className="font-mono text-slate-800">pathweave_local_db (v3)</span>
            </p>
            {diagnostics?.error && (
              <p className="mt-1 text-xs font-medium text-amber-800">{diagnostics.error}</p>
            )}

            {diagnostics && (
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Student Profiles</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.studentProfiles}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Subjects</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.subjects}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Downloaded Lessons</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.downloadedLessons}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Quiz Questions</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.quizQuestions}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Quiz Attempts</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.quizAttempts}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Lesson Progress</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.progress}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Topic Mastery</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.topicProgress}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Adaptive Plans</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.adaptiveRecommendations}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Pending Sync Events</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {diagnostics.counts.syncQueue}
                  </div>
                </div>
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-3">
              {!resetConfirmed ? (
                <button
                  type="button"
                  onClick={() => setResetConfirmed(true)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  {messages.settings.resetLocalData}
                </button>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleReset}
                    className="min-h-[44px] rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
                  >
                    Confirm Reset Local Records
                  </button>
                  <button
                    type="button"
                    onClick={() => setResetConfirmed(false)}
                    className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                </div>
              )}
              {resetMessage && (
                <span className="text-xs font-medium text-teal-700">{resetMessage}</span>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* PWA & Offline Readiness */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 text-teal-700 shrink-0" aria-hidden="true" />
          <div className="flex-1">
            <h3 className="text-base font-semibold text-slate-900">
              {messages.settings.pwaSection}
            </h3>
            <div className="mt-2 space-y-1.5 text-sm text-slate-600">
              <p>
                Effective connectivity:{' '}
                <span className="font-medium text-slate-900">
                  {network.mode === 'offline_simulated'
                    ? messages.simulatedOffline
                    : network.isOnline
                      ? messages.online
                      : messages.offline}
                </span>
                {network.effectiveType ? ` · Connection: ${network.effectiveType}` : ''}
              </p>
              <p>
                Service Worker:{' '}
                <span className="font-medium text-slate-900">
                  {swStatus.registered
                    ? swStatus.offlineReady
                      ? `Registered & Offline Ready (${swStatus.scope ?? '/'})`
                      : `Registered (${swStatus.scope ?? '/'})`
                    : swStatus.error
                      ? `Registration error: ${swStatus.error}`
                      : swStatus.supported
                        ? 'Supported (initializing)'
                        : 'Not supported in this browser'}
                </span>
              </p>
              <p>
                Stage 3 offline engine: Deterministic rule-based adaptive recommendations run locally
                against IndexedDB records without cloud or AI APIs.
              </p>
            </div>

            <div className="mt-4 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => network.verifyConnectivity()}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5 text-teal-700" aria-hidden="true" />
                {network.checkingReachability ? 'Checking Server...' : 'Verify Server Reachability'}
              </button>

              {swStatus.needRefresh && (
                <button
                  type="button"
                  onClick={applySwUpdate}
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                >
                  Apply Service Worker Update
                </button>
              )}

              {!pwaInstall.isInstalled && pwaInstall.isInstallable && (
                <button
                  type="button"
                  onClick={() => pwaInstall.install()}
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  {messages.settings.installApp}
                </button>
              )}

              {!pwaInstall.isInstalled && !pwaInstall.isInstallable && pwaInstall.isIOS && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowIOSGuide((v) => !v)}
                    className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Install Instructions (iOS Safari)
                  </button>
                  {showIOSGuide && (
                    <p className="mt-2 text-xs text-slate-600">
                      Tap the Safari Share icon and choose Add to Home Screen to install PATHWEAVE.
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
