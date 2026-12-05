import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, UserPlus, WifiOff, X } from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import { AuthApiError } from '../../modules/auth/authService';
import { LanguageCode } from '../../types/domain';

export const AuthModal: React.FC = () => {
  const {
    authModalOpen,
    authModalMode,
    authUser,
    network,
    closeAuthModal,
    loginWithCredentials,
    setupInitialTeacher,
  } = usePathweave();

  const [mode, setMode] = useState<'login' | 'setup'>(authModalMode);
  const [loginCode, setLoginCode] = useState('');
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);

  const [bootstrapCode, setBootstrapCode] = useState('');
  const [teacherName, setTeacherName] = useState('');
  const [teacherLoginCode, setTeacherLoginCode] = useState('');
  const [teacherPassword, setTeacherPassword] = useState('');
  const [teacherLanguage, setTeacherLanguage] = useState<LanguageCode>('en');
  const [showTeacherPassword, setShowTeacherPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (authModalOpen) {
      setMode(authModalMode);
      setErrorMessage(null);
    } else {
      setPasscode('');
      setBootstrapCode('');
      setTeacherPassword('');
      setShowPasscode(false);
      setShowTeacherPassword(false);
      setErrorMessage(null);
    }
  }, [authModalMode, authModalOpen]);

  if (!authModalOpen) {
    return null;
  }

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmedCode = loginCode.trim().toUpperCase();
    if (!trimmedCode || !passcode) {
      setErrorMessage('Enter both your login code and password or 6-digit PIN.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      await loginWithCredentials(trimmedCode, passcode);
      setLoginCode('');
      setPasscode('');
    } catch (err) {
      if (err instanceof AuthApiError && err.status === 429 && err.retryAfterSeconds) {
        const minutes = Math.max(1, Math.ceil(err.retryAfterSeconds / 60));
        setErrorMessage(`${err.message} Retry in about ${minutes} minute(s).`);
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to sign in.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    const trimmedBootstrap = bootstrapCode.trim();
    const trimmedName = teacherName.trim();
    const trimmedCode = teacherLoginCode.trim().toUpperCase();

    if (!trimmedBootstrap) {
      setErrorMessage('Enter the one-time server teacher bootstrap code.');
      return;
    }
    if (trimmedName.length < 2) {
      setErrorMessage('Teacher name must be at least 2 characters.');
      return;
    }
    if (!/^[A-Z0-9][A-Z0-9._-]{2,31}$/.test(trimmedCode)) {
      setErrorMessage(
        'Login code must be 3–32 characters using letters, numbers, dots, underscores, or hyphens.'
      );
      return;
    }
    if (teacherPassword.length < 8) {
      setErrorMessage('Password must be at least 8 characters.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      await setupInitialTeacher({
        bootstrapCode: trimmedBootstrap,
        name: trimmedName,
        loginCode: trimmedCode,
        password: teacherPassword,
        preferredLanguage: teacherLanguage,
      });
      setBootstrapCode('');
      setTeacherName('');
      setTeacherLoginCode('');
      setTeacherPassword('');
    } catch (err) {
      if (err instanceof AuthApiError && err.status === 429 && err.retryAfterSeconds) {
        const minutes = Math.max(1, Math.ceil(err.retryAfterSeconds / 60));
        setErrorMessage(`${err.message} Retry in about ${minutes} minute(s).`);
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to complete teacher setup.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div
        className="fixed inset-0 bg-slate-900/50"
        onClick={closeAuthModal}
        aria-hidden="true"
      />
      <div className="relative z-10 w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-50 text-teal-700 shrink-0">
              {mode === 'login' ? (
                <KeyRound className="h-4 w-4" aria-hidden="true" />
              ) : (
                <UserPlus className="h-4 w-4" aria-hidden="true" />
              )}
            </div>
            <div>
              <h2 id="auth-modal-title" className="text-base font-semibold text-slate-900">
                {mode === 'login' ? 'Sign In to PATHWEAVE' : 'Initial Teacher Setup'}
              </h2>
              <p className="text-xs text-slate-500">
                {mode === 'login'
                  ? 'Students use login code + 6-digit PIN. Teachers use password.'
                  : 'One-time setup protected by a school bootstrap code.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeAuthModal}
            aria-label="Close sign in dialog"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 pt-4">
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setErrorMessage(null);
              }}
              className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                mode === 'login'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('setup');
                setErrorMessage(null);
              }}
              className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                mode === 'setup'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Teacher Setup
            </button>
          </div>

          {!network.isOnline && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
              <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <span>
                You are currently offline. Server sign-in requires an internet connection, while
                offline lessons, quizzes, and adaptive practice remain available locally.
              </span>
            </div>
          )}

          {authUser && (
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
              <ShieldCheck className="h-4 w-4 shrink-0 text-teal-700" aria-hidden="true" />
              <span>
                Currently signed in as <span className="font-semibold">{authUser.name}</span> (
                <span className="font-mono">{authUser.loginCode}</span>). Signing in below switches
                accounts.
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800"
            >
              {errorMessage}
            </div>
          )}
        </div>

        {mode === 'login' ? (
          <form onSubmit={handleLoginSubmit} className="space-y-4 p-5">
            <div>
              <label htmlFor="auth-login-code" className="block text-xs font-medium text-slate-700">
                Login Code
              </label>
              <input
                id="auth-login-code"
                type="text"
                autoComplete="username"
                required
                value={loginCode}
                onChange={(e) => setLoginCode(e.target.value.toUpperCase())}
                placeholder="e.g. TEACHER-01 or DEEPA-G7-4821"
                className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 px-3 font-mono text-sm uppercase text-slate-900 placeholder:font-sans placeholder:normal-case"
              />
            </div>

            <div>
              <label htmlFor="auth-passcode" className="block text-xs font-medium text-slate-700">
                Password or 6-Digit PIN
              </label>
              <div className="relative mt-1">
                <input
                  id="auth-passcode"
                  type={showPasscode ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  placeholder="Enter password or 6-digit PIN"
                  className="min-h-[44px] w-full rounded-lg border border-slate-300 px-3 pr-10 text-sm text-slate-900"
                />
                <button
                  type="button"
                  onClick={() => setShowPasscode((prev) => !prev)}
                  aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                >
                  {showPasscode ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-slate-500">
              <span className="inline-flex items-center gap-1">
                <Lock className="h-3.5 w-3.5 text-teal-700" aria-hidden="true" />
                Verified via HttpOnly server cookie.
              </span>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={closeAuthModal}
                className="min-h-[42px] rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || !network.isOnline}
                className="min-h-[42px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {submitting ? 'Signing In...' : 'Sign In'}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSetupSubmit} className="space-y-3.5 p-5">
            <div>
              <label
                htmlFor="setup-bootstrap-code"
                className="block text-xs font-medium text-slate-700"
              >
                One-Time Bootstrap Code
              </label>
              <input
                id="setup-bootstrap-code"
                type="password"
                autoComplete="off"
                required
                value={bootstrapCode}
                onChange={(e) => setBootstrapCode(e.target.value)}
                placeholder="Enter your one-time bootstrap code"
                className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900"
              />
            </div>

            <div>
              <label htmlFor="setup-teacher-name" className="block text-xs font-medium text-slate-700">
                Teacher Full Name
              </label>
              <input
                id="setup-teacher-name"
                type="text"
                required
                minLength={2}
                maxLength={100}
                value={teacherName}
                onChange={(e) => setTeacherName(e.target.value)}
                placeholder="e.g. Raghavendra Kulkarni"
                className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="setup-teacher-code"
                  className="block text-xs font-medium text-slate-700"
                >
                  Teacher Login Code
                </label>
                <input
                  id="setup-teacher-code"
                  type="text"
                  required
                  minLength={3}
                  maxLength={32}
                  value={teacherLoginCode}
                  onChange={(e) => setTeacherLoginCode(e.target.value.toUpperCase())}
                  placeholder="e.g. TEACHER-01"
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 px-3 font-mono text-sm uppercase text-slate-900 placeholder:font-sans placeholder:normal-case"
                />
              </div>

              <div>
                <label
                  htmlFor="setup-teacher-lang"
                  className="block text-xs font-medium text-slate-700"
                >
                  Preferred Language
                </label>
                <select
                  id="setup-teacher-lang"
                  value={teacherLanguage}
                  onChange={(e) => setTeacherLanguage(e.target.value as LanguageCode)}
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900"
                >
                  <option value="en">English</option>
                  <option value="kn">Kannada</option>
                  <option value="hi">Hindi</option>
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor="setup-teacher-password"
                className="block text-xs font-medium text-slate-700"
              >
                Password (minimum 8 characters)
              </label>
              <div className="relative mt-1">
                <input
                  id="setup-teacher-password"
                  type={showTeacherPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  minLength={8}
                  maxLength={128}
                  value={teacherPassword}
                  onChange={(e) => setTeacherPassword(e.target.value)}
                  placeholder="Create a strong password"
                  className="min-h-[44px] w-full rounded-lg border border-slate-300 px-3 pr-10 text-sm text-slate-900"
                />
                <button
                  type="button"
                  onClick={() => setShowTeacherPassword((prev) => !prev)}
                  aria-label={showTeacherPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                >
                  {showTeacherPassword ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={closeAuthModal}
                className="min-h-[42px] rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || !network.isOnline}
                className="min-h-[42px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {submitting ? 'Creating Account...' : 'Create Teacher Account'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
