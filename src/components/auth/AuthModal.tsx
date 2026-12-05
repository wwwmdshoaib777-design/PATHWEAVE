import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  RotateCcw,
  ShieldCheck,
  UserPlus,
  WifiOff,
  X,
} from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import {
  AuthApiError,
  AuthModalMode,
  TeacherRecoveryResult,
} from '../../modules/auth/authService';
import { AuthUser, LanguageCode } from '../../types/domain';

export const AuthModal: React.FC = () => {
  const {
    authModalOpen,
    authModalMode,
    authUser,
    network,
    closeAuthModal,
    loginWithCredentials,
    setupInitialTeacher,
    recoverTeacherCredentials,
  } = usePathweave();

  const [mode, setMode] = useState<AuthModalMode>(authModalMode);
  const [loginCode, setLoginCode] = useState('');
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);

  const [bootstrapCode, setBootstrapCode] = useState('');
  const [teacherName, setTeacherName] = useState('');
  const [teacherLoginCode, setTeacherLoginCode] = useState('');
  const [teacherPassword, setTeacherPassword] = useState('');
  const [teacherLanguage, setTeacherLanguage] = useState<LanguageCode>('en');
  const [showTeacherPassword, setShowTeacherPassword] = useState(false);
  const [setupAlreadyExists, setSetupAlreadyExists] = useState(false);
  const [createdTeacherSummary, setCreatedTeacherSummary] = useState<AuthUser | null>(null);

  const [recoveryBootstrapCode, setRecoveryBootstrapCode] = useState('');
  const [showRecoveryBootstrap, setShowRecoveryBootstrap] = useState(false);
  // Kept strictly in React memory for one-time display; never persisted to browser storage.
  const [recoveredCredentials, setRecoveredCredentials] = useState<TeacherRecoveryResult | null>(
    null
  );
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [copiedSetupCode, setCopiedSetupCode] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (authModalOpen) {
      setMode(authModalMode);
      setErrorMessage(null);
      setSetupAlreadyExists(false);
    } else {
      setPasscode('');
      setBootstrapCode('');
      setTeacherPassword('');
      setRecoveryBootstrapCode('');
      setShowPasscode(false);
      setShowTeacherPassword(false);
      setShowRecoveryBootstrap(false);
      setRecoveredCredentials(null);
      setCreatedTeacherSummary(null);
      setSavedConfirmed(false);
      setCopiedRecovery(false);
      setCopiedSetupCode(false);
      setSetupAlreadyExists(false);
      setErrorMessage(null);
    }
  }, [authModalMode, authModalOpen]);

  if (!authModalOpen) {
    return null;
  }

  const hasUnsavedRecovery = Boolean(recoveredCredentials && !savedConfirmed);

  const switchMode = (nextMode: AuthModalMode) => {
    if (hasUnsavedRecovery) {
      return;
    }
    setMode(nextMode);
    setErrorMessage(null);
    setSetupAlreadyExists(false);
    setCreatedTeacherSummary(null);
    if (nextMode !== 'recover') {
      setRecoveredCredentials(null);
      setSavedConfirmed(false);
      setCopiedRecovery(false);
    }
  };

  const handleRequestClose = () => {
    if (hasUnsavedRecovery) {
      setErrorMessage(
        'Please copy or write down your new teacher login code and password, then check the confirmation box before closing.'
      );
      return;
    }
    closeAuthModal();
  };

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
    setSetupAlreadyExists(false);
    try {
      const created = await setupInitialTeacher({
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
      setCreatedTeacherSummary(created);
    } catch (err) {
      if (err instanceof AuthApiError && err.status === 409) {
        setSetupAlreadyExists(true);
        setErrorMessage(err.message);
      } else if (err instanceof AuthApiError && err.status === 429 && err.retryAfterSeconds) {
        const minutes = Math.max(1, Math.ceil(err.retryAfterSeconds / 60));
        setErrorMessage(`${err.message} Retry in about ${minutes} minute(s).`);
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to complete teacher setup.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecoverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    const trimmedBootstrap = recoveryBootstrapCode.trim();
    if (!trimmedBootstrap) {
      setErrorMessage('Enter the server teacher bootstrap code to authorize recovery.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const result = await recoverTeacherCredentials(trimmedBootstrap);
      setRecoveryBootstrapCode('');
      setShowRecoveryBootstrap(false);
      setRecoveredCredentials(result);
      setSavedConfirmed(false);
      setCopiedRecovery(false);
    } catch (err) {
      if (err instanceof AuthApiError && err.status === 429 && err.retryAfterSeconds) {
        const minutes = Math.max(1, Math.ceil(err.retryAfterSeconds / 60));
        setErrorMessage(`${err.message} Retry in about ${minutes} minute(s).`);
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to recover teacher credentials.'
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyRecoveredCredentials = async () => {
    if (!recoveredCredentials) return;
    try {
      await navigator.clipboard.writeText(
        `PATHWEAVE Teacher Account\nName: ${recoveredCredentials.user.name}\nLogin Code: ${recoveredCredentials.loginCode}\nPassword: ${recoveredCredentials.temporaryPassword}`
      );
      setCopiedRecovery(true);
    } catch {
      setCopiedRecovery(false);
      setErrorMessage('Clipboard access was blocked. Write down the login code and password manually.');
    }
  };

  const handleCopySetupLoginCode = async () => {
    if (!createdTeacherSummary) return;
    try {
      await navigator.clipboard.writeText(createdTeacherSummary.loginCode);
      setCopiedSetupCode(true);
    } catch {
      setCopiedSetupCode(false);
    }
  };

  const handleProceedToSignIn = () => {
    if (!recoveredCredentials || !savedConfirmed) return;
    const nextCode = recoveredCredentials.loginCode;
    // Clear the one-time password from memory once user confirms they saved it
    setRecoveredCredentials(null);
    setSavedConfirmed(false);
    setCopiedRecovery(false);
    setErrorMessage(null);
    setLoginCode(nextCode);
    setPasscode('');
    setMode('login');
  };

  const headerTitle =
    mode === 'login'
      ? 'Sign In to PATHWEAVE'
      : mode === 'setup'
        ? 'Initial Teacher Setup'
        : 'Teacher Credential Recovery';

  const headerSubtitle =
    mode === 'login'
      ? 'Students use login code + 6-digit PIN. Teachers use password.'
      : mode === 'setup'
        ? 'One-time setup protected by a school bootstrap code.'
        : 'Generate a new login code & password for your existing teacher account.';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div
        className="fixed inset-0 bg-slate-900/50"
        onClick={handleRequestClose}
        aria-hidden="true"
      />
      <div className="relative z-10 w-full max-w-md max-h-[92vh] overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-50 text-teal-700 shrink-0">
              {mode === 'login' ? (
                <KeyRound className="h-4 w-4" aria-hidden="true" />
              ) : mode === 'setup' ? (
                <UserPlus className="h-4 w-4" aria-hidden="true" />
              ) : (
                <RotateCcw className="h-4 w-4" aria-hidden="true" />
              )}
            </div>
            <div>
              <h2 id="auth-modal-title" className="text-base font-semibold text-slate-900">
                {headerTitle}
              </h2>
              <p className="text-xs text-slate-500">{headerSubtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleRequestClose}
            aria-label="Close sign in dialog"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 pt-4">
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1">
            <button
              type="button"
              disabled={hasUnsavedRecovery}
              onClick={() => switchMode('login')}
              className={`min-h-[36px] rounded-md px-2 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
                mode === 'login'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              disabled={hasUnsavedRecovery}
              onClick={() => switchMode('setup')}
              className={`min-h-[36px] rounded-md px-2 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
                mode === 'setup'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Teacher Setup
            </button>
            <button
              type="button"
              disabled={hasUnsavedRecovery}
              onClick={() => switchMode('recover')}
              className={`min-h-[36px] rounded-md px-2 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
                mode === 'recover'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Recover
            </button>
          </div>

          {!network.isOnline && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
              <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <span>
                You are currently offline. Server sign-in and recovery require an internet
                connection, while offline lessons, quizzes, and adaptive practice remain available
                locally.
              </span>
            </div>
          )}

          {authUser && !createdTeacherSummary && !recoveredCredentials && (
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
              <ShieldCheck className="h-4 w-4 shrink-0 text-teal-700" aria-hidden="true" />
              <span>
                Currently signed in as <span className="font-semibold">{authUser.name}</span> (
                <span className="font-mono">{authUser.loginCode}</span>).
                {mode === 'recover'
                  ? ' Recovering teacher credentials will sign out all active teacher sessions.'
                  : ' Signing in below switches accounts.'}
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800 space-y-2"
            >
              <p>{errorMessage}</p>
              {setupAlreadyExists && mode === 'setup' && (
                <button
                  type="button"
                  onClick={() => switchMode('recover')}
                  className="inline-flex items-center gap-1 font-semibold text-teal-800 underline hover:text-teal-950"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Recover existing teacher credentials instead
                </button>
              )}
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
                placeholder="e.g. TCH-MAIN-4821 or DEEPA-G7-4821"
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

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-500">
              <span className="inline-flex items-center gap-1">
                <Lock className="h-3.5 w-3.5 text-teal-700" aria-hidden="true" />
                Verified via HttpOnly server cookie.
              </span>
              <button
                type="button"
                onClick={() => switchMode('recover')}
                className="font-semibold text-teal-700 hover:text-teal-900 hover:underline"
              >
                Recover teacher login?
              </button>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={handleRequestClose}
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
        ) : mode === 'setup' ? (
          createdTeacherSummary ? (
            <div className="space-y-4 p-5">
              <div className="rounded-xl border border-teal-300 bg-teal-50 p-4 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-teal-950">
                  <ShieldCheck className="h-4 w-4 text-teal-700 shrink-0" aria-hidden="true" />
                  Teacher Account Created & Signed In
                </div>
                <p className="text-xs text-teal-900 leading-relaxed">
                  Save your normalized teacher login code along with the password you just created.
                  Only a salted password hash is stored on the server.
                </p>
                <div className="rounded-lg border border-teal-200 bg-white p-3 space-y-1">
                  <div className="text-[11px] font-medium text-slate-500">Teacher Name</div>
                  <div className="text-sm font-semibold text-slate-900">
                    {createdTeacherSummary.name}
                  </div>
                  <div className="pt-2 text-[11px] font-medium text-slate-500">Login Code</div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sm font-bold text-slate-900 select-all">
                      {createdTeacherSummary.loginCode}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopySetupLoginCode}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      {copiedSetupCode ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-teal-700" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          Copy Code
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={closeAuthModal}
                  className="min-h-[42px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                >
                  Done — Continue to Dashboard
                </button>
              </div>
            </div>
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
                <label
                  htmlFor="setup-teacher-name"
                  className="block text-xs font-medium text-slate-700"
                >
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

              <p className="text-[11px] text-slate-500">
                Already completed setup and lost access?{' '}
                <button
                  type="button"
                  onClick={() => switchMode('recover')}
                  className="font-semibold text-teal-700 hover:underline"
                >
                  Recover teacher credentials
                </button>
                .
              </p>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={handleRequestClose}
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
          )
        ) : recoveredCredentials ? (
          <div className="space-y-4 p-5">
            <div
              role="status"
              className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3"
            >
              <div className="flex items-start gap-2 text-xs text-amber-950">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                <div>
                  <div className="font-semibold">Save these credentials now — shown only once</div>
                  <p className="mt-0.5 leading-relaxed">
                    Your existing teacher account (
                    <span className="font-semibold">{recoveredCredentials.user.name}</span>) has
                    been updated. Only a salted password hash is stored on the server, and all
                    previous teacher sessions have been signed out.
                  </p>
                </div>
              </div>

              <div className="space-y-2.5 rounded-lg border border-amber-200 bg-white p-3.5">
                <div>
                  <div className="text-[11px] font-medium text-slate-500">
                    New Teacher Login Code
                  </div>
                  <div className="mt-0.5 font-mono text-base font-bold tracking-wide text-slate-900 select-all">
                    {recoveredCredentials.loginCode}
                  </div>
                </div>
                <div className="border-t border-slate-100 pt-2.5">
                  <div className="text-[11px] font-medium text-slate-500">New Teacher Password</div>
                  <div className="mt-0.5 font-mono text-base font-bold tracking-wide text-teal-900 select-all">
                    {recoveredCredentials.temporaryPassword}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={handleCopyRecoveredCredentials}
                className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
              >
                {copiedRecovery ? (
                  <>
                    <Check className="h-4 w-4 text-teal-700" aria-hidden="true" />
                    Copied Login Code & Password
                  </>
                ) : (
                  <>
                    <Copy className="h-4 w-4 text-teal-700" aria-hidden="true" />
                    Copy New Credentials
                  </>
                )}
              </button>
            </div>

            <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-800 cursor-pointer">
              <input
                type="checkbox"
                checked={savedConfirmed}
                onChange={(e) => {
                  setSavedConfirmed(e.target.checked);
                  if (e.target.checked) {
                    setErrorMessage(null);
                  }
                }}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-teal-700"
              />
              <span>
                I have copied or written down my new teacher login code and password. I understand
                this password will not be shown again.
              </span>
            </label>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={!savedConfirmed}
                onClick={handleProceedToSignIn}
                className="min-h-[42px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-40"
              >
                Continue to Sign In
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleRecoverSubmit} className="space-y-4 p-5">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 space-y-1 leading-relaxed">
              <p className="font-semibold text-slate-900">Safe existing-account recovery</p>
              <p>
                Generates a new login code and password for your existing teacher account using the
                server&apos;s bootstrap code. Existing student accounts, lessons, quizzes, and
                progress are preserved. All previous teacher sessions will be revoked immediately.
              </p>
            </div>

            <div>
              <label
                htmlFor="recover-bootstrap-code"
                className="block text-xs font-medium text-slate-700"
              >
                Teacher Bootstrap Authorization Code
              </label>
              <div className="relative mt-1">
                <input
                  id="recover-bootstrap-code"
                  type={showRecoveryBootstrap ? 'text' : 'password'}
                  autoComplete="off"
                  required
                  value={recoveryBootstrapCode}
                  onChange={(e) => setRecoveryBootstrapCode(e.target.value)}
                  placeholder="Enter server TEACHER_BOOTSTRAP_CODE"
                  className="min-h-[44px] w-full rounded-lg border border-slate-300 px-3 pr-10 text-sm text-slate-900"
                />
                <button
                  type="button"
                  onClick={() => setShowRecoveryBootstrap((prev) => !prev)}
                  aria-label={showRecoveryBootstrap ? 'Hide bootstrap code' : 'Show bootstrap code'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                >
                  {showRecoveryBootstrap ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <Lock className="h-3.5 w-3.5 shrink-0 text-teal-700" aria-hidden="true" />
              Verified strictly on the server with rate limiting. Never stored in browser storage.
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => switchMode('login')}
                className="min-h-[42px] rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Back to Sign In
              </button>
              <button
                type="submit"
                disabled={submitting || !network.isOnline}
                className="min-h-[42px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {submitting ? 'Recovering...' : 'Generate New Credentials'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
