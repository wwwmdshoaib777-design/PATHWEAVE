import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  GraduationCap,
  Lock,
  ShieldCheck,
  WifiOff,
  X,
} from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import {
  AuthApiError,
  AuthModalMode,
  TeacherRecoveryResult,
} from '../../modules/auth/authService';
import { UserRole } from '../../types/domain';

function isValidEmailOrPhoneClient(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.includes('@')) {
    const parts = trimmed.split('@');
    return parts.length === 2 && parts[0].length >= 1 && parts[1].includes('.') && !/\s/.test(trimmed);
  }
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15;
}

export const AuthModal: React.FC = () => {
  const {
    authModalOpen,
    authModalMode,
    authUser,
    language,
    network,
    closeAuthModal,
    loginWithCredentials,
    registerAccount,
    recoverTeacherCredentials,
  } = usePathweave();

  const [mode, setMode] = useState<AuthModalMode>(authModalMode);
  const [selectedRole, setSelectedRole] = useState<UserRole>('student');

  // Sign In fields (email or phone — legacy login codes also accepted seamlessly)
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Create Account fields
  const [fullName, setFullName] = useState('');
  const [registerIdentifier, setRegisterIdentifier] = useState('');
  const [registerGrade, setRegisterGrade] = useState(7);
  const [registerPassword, setRegisterPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRegisterPassword, setShowRegisterPassword] = useState(false);

  // Legacy teacher account recovery (secondary view)
  const [recoveryBootstrapCode, setRecoveryBootstrapCode] = useState('');
  const [showRecoveryBootstrap, setShowRecoveryBootstrap] = useState(false);
  const [recoveredCredentials, setRecoveredCredentials] = useState<TeacherRecoveryResult | null>(
    null
  );
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (authModalOpen) {
      setMode(authModalMode);
      setErrorMessage(null);
    } else {
      setLoginPassword('');
      setRegisterPassword('');
      setConfirmPassword('');
      setRecoveryBootstrapCode('');
      setShowLoginPassword(false);
      setShowRegisterPassword(false);
      setShowRecoveryBootstrap(false);
      setRecoveredCredentials(null);
      setSavedConfirmed(false);
      setCopiedRecovery(false);
      setErrorMessage(null);
    }
  }, [authModalMode, authModalOpen]);

  if (!authModalOpen) {
    return null;
  }

  const hasUnsavedRecovery = Boolean(recoveredCredentials && !savedConfirmed);

  const switchMode = (nextMode: AuthModalMode) => {
    if (hasUnsavedRecovery) return;
    setMode(nextMode);
    setErrorMessage(null);
    setLoginPassword('');
    setRegisterPassword('');
    setConfirmPassword('');
    if (nextMode !== 'recover') {
      setRecoveryBootstrapCode('');
      setRecoveredCredentials(null);
      setSavedConfirmed(false);
      setCopiedRecovery(false);
    }
  };

  const handleRequestClose = () => {
    if (hasUnsavedRecovery) {
      setErrorMessage(
        'Save your recovered teacher login code and temporary password, then check the box before closing.'
      );
      return;
    }
    closeAuthModal();
  };

  const formatApiError = (err: unknown, fallback: string): string => {
    if (err instanceof AuthApiError && err.status === 429 && err.retryAfterSeconds) {
      const minutes = Math.max(1, Math.ceil(err.retryAfterSeconds / 60));
      return `${err.message} Try again in about ${minutes} minute(s).`;
    }
    return err instanceof Error ? err.message : fallback;
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = loginIdentifier.trim();
    if (!trimmed || !loginPassword) {
      setErrorMessage('Enter your email or mobile phone number and password.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      await loginWithCredentials(trimmed, loginPassword, selectedRole);
      setLoginIdentifier('');
      setLoginPassword('');
    } catch (err) {
      setErrorMessage(formatApiError(err, 'Invalid email, phone number, or password.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    const trimmedName = fullName.trim();
    const trimmedIdentifier = registerIdentifier.trim();

    if (trimmedName.length < 2) {
      setErrorMessage('Enter your full name (at least 2 characters).');
      return;
    }
    if (!isValidEmailOrPhoneClient(trimmedIdentifier)) {
      setErrorMessage('Enter a valid email address or mobile phone number (8 to 15 digits).');
      return;
    }
    if (registerPassword.length < 8) {
      setErrorMessage('Password must be at least 8 characters long.');
      return;
    }
    if (registerPassword !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      await registerAccount({
        name: trimmedName,
        identifier: trimmedIdentifier,
        password: registerPassword,
        confirmPassword,
        role: selectedRole,
        grade: selectedRole === 'student' ? registerGrade : undefined,
        preferredLanguage: language,
      });
      setFullName('');
      setRegisterIdentifier('');
      setRegisterPassword('');
      setConfirmPassword('');
    } catch (err) {
      setErrorMessage(formatApiError(err, 'Unable to create account. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecoverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmedCode = recoveryBootstrapCode.trim();
    if (!trimmedCode) {
      setErrorMessage('Enter the server teacher bootstrap code.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const result = await recoverTeacherCredentials(trimmedCode);
      setRecoveryBootstrapCode('');
      setShowRecoveryBootstrap(false);
      setRecoveredCredentials(result);
      setSavedConfirmed(false);
      setCopiedRecovery(false);
    } catch (err) {
      setErrorMessage(formatApiError(err, 'Unable to recover teacher account.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyRecovered = async () => {
    if (!recoveredCredentials) return;
    try {
      await navigator.clipboard.writeText(
        `PATHWEAVE Teacher Account\nName: ${recoveredCredentials.user.name}\nLogin Code: ${recoveredCredentials.loginCode}\nTemporary Password: ${recoveredCredentials.temporaryPassword}`
      );
      setCopiedRecovery(true);
    } catch {
      setCopiedRecovery(false);
      setErrorMessage('Clipboard blocked. Please write down your login details manually.');
    }
  };

  const handleContinueAfterRecovery = () => {
    if (!recoveredCredentials || !savedConfirmed) return;
    const code = recoveredCredentials.loginCode;
    setRecoveredCredentials(null);
    setSavedConfirmed(false);
    setCopiedRecovery(false);
    setErrorMessage(null);
    setSelectedRole('teacher');
    setLoginIdentifier(code);
    setLoginPassword('');
    setMode('login');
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
        onClick={handleRequestClose}
        aria-hidden="true"
      />
      <div className="relative z-10 w-full max-w-md max-h-[92vh] overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-start justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-700 text-white shrink-0">
              <GraduationCap className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2 id="auth-modal-title" className="text-base font-semibold text-slate-900">
                {mode === 'register'
                  ? 'Create PATHWEAVE Account'
                  : mode === 'recover'
                    ? 'Recover Teacher Account'
                    : 'Sign in to PATHWEAVE'}
              </h2>
              <p className="text-xs text-slate-500">
                {mode === 'register'
                  ? 'Use your email address or mobile phone number'
                  : mode === 'recover'
                    ? 'Reset login access for an existing teacher account'
                    : 'Choose your role and sign in with email or phone'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleRequestClose}
            aria-label="Close login dialog"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          {!network.isOnline && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
              <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <span>
                You are offline. Signing in or creating an account requires internet, while your
                cached lessons and quizzes remain available offline.
              </span>
            </div>
          )}

          {authUser && mode !== 'recover' && (
            <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
              <ShieldCheck className="h-4 w-4 shrink-0 text-teal-700" aria-hidden="true" />
              <span className="truncate">
                Signed in as <span className="font-semibold">{authUser.name}</span> (
                {authUser.email || authUser.phone || authUser.loginCode})
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-800"
            >
              {errorMessage}
            </div>
          )}

          {/* Role Toggle for Sign In and Create Account */}
          {(mode === 'login' || mode === 'register') && (
            <div>
              <span className="block text-xs font-medium text-slate-700 mb-1.5">I am a</span>
              <div
                className="grid grid-cols-2 gap-2 rounded-lg bg-slate-100 p-1"
                role="radiogroup"
                aria-label="Account role"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={selectedRole === 'student'}
                  onClick={() => {
                    setSelectedRole('student');
                    setErrorMessage(null);
                  }}
                  className={`min-h-[40px] rounded-md px-3 py-1.5 text-sm font-semibold transition-colors ${
                    selectedRole === 'student'
                      ? 'bg-teal-700 text-white shadow-sm'
                      : 'text-slate-700 hover:text-slate-900'
                  }`}
                >
                  Student
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={selectedRole === 'teacher'}
                  onClick={() => {
                    setSelectedRole('teacher');
                    setErrorMessage(null);
                  }}
                  className={`min-h-[40px] rounded-md px-3 py-1.5 text-sm font-semibold transition-colors ${
                    selectedRole === 'teacher'
                      ? 'bg-slate-900 text-white shadow-sm'
                      : 'text-slate-700 hover:text-slate-900'
                  }`}
                >
                  Teacher
                </button>
              </div>
            </div>
          )}

          {/* Sign In Form */}
          {mode === 'login' && (
            <form onSubmit={handleLoginSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="login-identifier"
                  className="block text-xs font-medium text-slate-700"
                >
                  Email address or mobile phone number
                </label>
                <input
                  id="login-identifier"
                  type="text"
                  autoComplete="username"
                  autoFocus
                  required
                  value={loginIdentifier}
                  onChange={(e) => setLoginIdentifier(e.target.value)}
                  placeholder="name@example.com or 9876543210"
                  className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                />
              </div>

              <div>
                <label
                  htmlFor="login-password"
                  className="block text-xs font-medium text-slate-700"
                >
                  Password
                </label>
                <div className="relative mt-1">
                  <input
                    id="login-password"
                    type={showLoginPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="min-h-[44px] w-full rounded-lg border border-slate-300 px-3 pr-10 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                  />
                  <button
                    type="button"
                    onClick={() => setShowLoginPassword((prev) => !prev)}
                    aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                  >
                    {showLoginPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting || !network.isOnline}
                className={`min-h-[44px] w-full rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
                  selectedRole === 'teacher'
                    ? 'bg-slate-900 hover:bg-slate-800'
                    : 'bg-teal-700 hover:bg-teal-800'
                }`}
              >
                {submitting
                  ? 'Signing in...'
                  : selectedRole === 'teacher'
                    ? 'Sign in as Teacher'
                    : 'Sign in as Student'}
              </button>

              <p className="text-center text-xs text-slate-600">
                Don&apos;t have an account?{' '}
                <button
                  type="button"
                  onClick={() => switchMode('register')}
                  className="font-semibold text-teal-700 hover:text-teal-800 hover:underline"
                >
                  Create account
                </button>
              </p>

              <div className="border-t border-slate-100 pt-3 flex flex-col items-center gap-1.5 text-[11px] text-slate-500">
                <p className="text-center">
                  Existing login-code account? Enter your old code &amp; password/PIN above, then
                  link your email or phone in Settings.
                </p>
                {selectedRole === 'teacher' && (
                  <button
                    type="button"
                    onClick={() => switchMode('recover')}
                    className="font-medium text-slate-600 hover:text-slate-900 hover:underline"
                  >
                    Recover legacy teacher account
                  </button>
                )}
                {!authUser && (
                  <button
                    type="button"
                    onClick={handleRequestClose}
                    className="font-medium text-slate-500 hover:text-slate-800 hover:underline"
                  >
                    Continue with offline lessons
                  </button>
                )}
              </div>
            </form>
          )}

          {/* Create Account Form */}
          {mode === 'register' && (
            <form onSubmit={handleRegisterSubmit} className="space-y-3.5">
              <div>
                <label htmlFor="register-name" className="block text-xs font-medium text-slate-700">
                  Full name
                </label>
                <input
                  id="register-name"
                  type="text"
                  autoComplete="name"
                  autoFocus
                  required
                  minLength={2}
                  maxLength={100}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Enter your full name"
                  className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                />
              </div>

              <div>
                <label
                  htmlFor="register-identifier"
                  className="block text-xs font-medium text-slate-700"
                >
                  Email address or mobile phone number
                </label>
                <input
                  id="register-identifier"
                  type="text"
                  autoComplete="username"
                  required
                  value={registerIdentifier}
                  onChange={(e) => setRegisterIdentifier(e.target.value)}
                  placeholder="name@example.com or 9876543210"
                  className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                />
              </div>

              {selectedRole === 'student' && (
                <div>
                  <label
                    htmlFor="register-grade"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Grade
                  </label>
                  <select
                    id="register-grade"
                    value={registerGrade}
                    onChange={(e) => setRegisterGrade(Number(e.target.value))}
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                  >
                    {Array.from({ length: 12 }, (_, idx) => idx + 1).map((g) => (
                      <option key={g} value={g}>
                        Grade {g}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label
                  htmlFor="register-password"
                  className="block text-xs font-medium text-slate-700"
                >
                  Password (at least 8 characters)
                </label>
                <div className="relative mt-1">
                  <input
                    id="register-password"
                    type={showRegisterPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    minLength={8}
                    maxLength={128}
                    value={registerPassword}
                    onChange={(e) => setRegisterPassword(e.target.value)}
                    placeholder="Create a password"
                    className="min-h-[42px] w-full rounded-lg border border-slate-300 px-3 pr-10 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                  />
                  <button
                    type="button"
                    onClick={() => setShowRegisterPassword((prev) => !prev)}
                    aria-label={showRegisterPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                  >
                    {showRegisterPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="register-confirm-password"
                  className="block text-xs font-medium text-slate-700"
                >
                  Confirm password
                </label>
                <input
                  id="register-confirm-password"
                  type={showRegisterPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  minLength={8}
                  maxLength={128}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter your password"
                  className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || !network.isOnline}
                className={`min-h-[44px] w-full rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
                  selectedRole === 'teacher'
                    ? 'bg-slate-900 hover:bg-slate-800'
                    : 'bg-teal-700 hover:bg-teal-800'
                }`}
              >
                {submitting
                  ? 'Creating account...'
                  : selectedRole === 'teacher'
                    ? 'Create Teacher Account'
                    : 'Create Student Account'}
              </button>

              <p className="text-center text-xs text-slate-600">
                Already have an account?{' '}
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="font-semibold text-teal-700 hover:text-teal-800 hover:underline"
                >
                  Sign in
                </button>
              </p>
            </form>
          )}

          {/* Legacy Teacher Account Recovery */}
          {mode === 'recover' &&
            (recoveredCredentials ? (
              <div className="space-y-4">
                <div
                  role="status"
                  className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3"
                >
                  <div className="flex items-start gap-2 text-xs text-amber-950">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <div>
                      <div className="font-semibold">Save these details — shown once</div>
                      <p className="mt-0.5 leading-relaxed">
                        Sign in with these credentials for{' '}
                        <span className="font-semibold">{recoveredCredentials.user.name}</span>,
                        then open <strong>Settings</strong> to link your email or phone number and
                        set your own password. All previous teacher sessions were signed out.
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2 rounded-lg border border-amber-200 bg-white p-3">
                    <div>
                      <div className="text-[11px] font-medium text-slate-500">Login Code</div>
                      <div className="font-mono text-sm font-bold text-slate-900 select-all">
                        {recoveredCredentials.loginCode}
                      </div>
                    </div>
                    <div className="border-t border-slate-100 pt-2">
                      <div className="text-[11px] font-medium text-slate-500">
                        Temporary Password
                      </div>
                      <div className="font-mono text-sm font-bold text-slate-900 select-all">
                        {recoveredCredentials.temporaryPassword}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleCopyRecovered}
                    className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                  >
                    {copiedRecovery ? (
                      <>
                        <Check className="h-4 w-4 text-teal-700" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4 text-slate-700" aria-hidden="true" />
                        Copy Login Details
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
                      if (e.target.checked) setErrorMessage(null);
                    }}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-slate-900"
                  />
                  <span>
                    I have saved this login code and temporary password. I understand it will not
                    be shown again.
                  </span>
                </label>

                <button
                  type="button"
                  disabled={!savedConfirmed}
                  onClick={handleContinueAfterRecovery}
                  className="min-h-[44px] w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
                >
                  Continue to Sign In
                </button>
              </div>
            ) : (
              <form onSubmit={handleRecoverSubmit} className="space-y-4">
                <p className="text-xs text-slate-600 leading-relaxed">
                  Only needed if your existing teacher account was created earlier without an email
                  or phone number. Enter your server&apos;s teacher bootstrap code to generate a
                  one-time login so you can sign in and link an email or phone number in Settings.
                </p>

                <div>
                  <label
                    htmlFor="recover-bootstrap-code"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Server bootstrap code
                  </label>
                  <div className="relative mt-1">
                    <input
                      id="recover-bootstrap-code"
                      type={showRecoveryBootstrap ? 'text' : 'password'}
                      autoComplete="off"
                      required
                      value={recoveryBootstrapCode}
                      onChange={(e) => setRecoveryBootstrapCode(e.target.value)}
                      placeholder="Enter TEACHER_BOOTSTRAP_CODE"
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 px-3 pr-10 text-sm text-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRecoveryBootstrap((prev) => !prev)}
                      aria-label={
                        showRecoveryBootstrap ? 'Hide bootstrap code' : 'Show bootstrap code'
                      }
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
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
                  <Lock className="h-3.5 w-3.5 shrink-0 text-slate-600" aria-hidden="true" />
                  Verified on the server with rate limiting. All existing students stay linked.
                </div>

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => switchMode('login')}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || !network.isOnline}
                    className="flex-1 min-h-[44px] rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    {submitting ? 'Recovering...' : 'Recover Account'}
                  </button>
                </div>
              </form>
            ))}
        </div>
      </div>
    </div>
  );
};
