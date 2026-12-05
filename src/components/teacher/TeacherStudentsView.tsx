import React, { useMemo, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  LogIn,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import { ProvisionedStudentResult } from '../../modules/auth/authService';
import { LanguageCode } from '../../types/domain';
import { TeacherStudentProfileView } from './TeacherStudentProfileView';

export const TeacherStudentsView: React.FC = () => {
  const {
    messages,
    studentsRoster,
    allQuizAttempts,
    allProgressRecords,
    selectedTeacherStudentId,
    openStudentProfile,
    closeStudentProfile,
    addLocalStudent,
    removeLocalStudent,
    authUser,
    authStatus,
    network,
    openAuthModal,
    managedStudents,
    managedStudentsLoading,
    managedStudentsError,
    refreshManagedStudents,
    provisionStudentAccount,
    resetManagedStudentPin,
    setManagedStudentActive,
  } = usePathweave();
  const [search, setSearch] = useState('');
  const [gradeFilter, setGradeFilter] = useState<number | 'all'>('all');
  const [showAddForm, setShowAddForm] = useState(false);

  const [name, setName] = useState('');
  const [grade, setGrade] = useState(7);
  const [preferredLanguage, setPreferredLanguage] = useState<LanguageCode>('kn');
  const [saving, setSaving] = useState(false);

  const [showProvisionForm, setShowProvisionForm] = useState(false);
  const [provName, setProvName] = useState('');
  const [provGrade, setProvGrade] = useState(7);
  const [provLang, setProvLang] = useState<LanguageCode>('kn');
  const [provCustomCode, setProvCustomCode] = useState('');
  const [provSaving, setProvSaving] = useState(false);
  const [provError, setProvError] = useState<string | null>(null);
  const [issuedCredential, setIssuedCredential] = useState<
    (ProvisionedStudentResult & { heading: string }) | null
  >(null);
  const [copiedCredential, setCopiedCredential] = useState(false);
  const [confirmResetId, setConfirmResetId] = useState<string | null>(null);
  const [busyStudentId, setBusyStudentId] = useState<string | null>(null);

  const isVerifiedTeacher = authStatus === 'authenticated' && authUser?.role === 'teacher';

  const selectedStudent = useMemo(
    () =>
      selectedTeacherStudentId
        ? studentsRoster.find((s) => s.id === selectedTeacherStudentId) ?? null
        : null,
    [selectedTeacherStudentId, studentsRoster]
  );

  const filteredStudents = useMemo(() => {
    const q = search.trim().toLowerCase();
    return studentsRoster.filter((s) => {
      if (gradeFilter !== 'all' && s.grade !== gradeFilter) return false;
      if (!q) return true;
      return s.name.toLowerCase().includes(q);
    });
  }, [gradeFilter, search, studentsRoster]);

  if (selectedStudent) {
    return <TeacherStudentProfileView student={selectedStudent} onBack={closeStudentProfile} />;
  }

  const handleAddStudent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await addLocalStudent({ name, grade, preferredLanguage });
      setName('');
      setGrade(7);
      setPreferredLanguage('kn');
      setShowAddForm(false);
    } finally {
      setSaving(false);
    }
  };

  const handleProvisionStudent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!provName.trim() || provSaving) return;
    setProvSaving(true);
    setProvError(null);
    try {
      const result = await provisionStudentAccount({
        name: provName.trim(),
        grade: provGrade,
        preferredLanguage: provLang,
        loginCode: provCustomCode.trim() || undefined,
      });
      setIssuedCredential({
        ...result,
        heading: 'Student Account Created — Save Temporary PIN Now',
      });
      setCopiedCredential(false);
      setProvName('');
      setProvGrade(7);
      setProvLang('kn');
      setProvCustomCode('');
      setShowProvisionForm(false);
    } catch (err) {
      setProvError(err instanceof Error ? err.message : 'Unable to create student account.');
    } finally {
      setProvSaving(false);
    }
  };

  const handleResetPin = async (studentId: string) => {
    if (busyStudentId) return;
    setBusyStudentId(studentId);
    setProvError(null);
    try {
      const result = await resetManagedStudentPin(studentId);
      setIssuedCredential({
        ...result,
        heading: 'Student PIN Reset — Share New Temporary PIN',
      });
      setCopiedCredential(false);
      setConfirmResetId(null);
    } catch (err) {
      setProvError(err instanceof Error ? err.message : 'Unable to reset student PIN.');
    } finally {
      setBusyStudentId(null);
    }
  };

  const handleToggleActive = async (studentId: string, nextActive: boolean) => {
    if (busyStudentId) return;
    setBusyStudentId(studentId);
    setProvError(null);
    try {
      await setManagedStudentActive(studentId, nextActive);
    } catch (err) {
      setProvError(err instanceof Error ? err.message : 'Unable to update student status.');
    } finally {
      setBusyStudentId(null);
    }
  };

  const handleCopyCredential = async () => {
    if (!issuedCredential || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(
        `Student: ${issuedCredential.student.name}\nLogin Code: ${issuedCredential.student.loginCode}\nPIN: ${issuedCredential.temporaryPin}`
      );
      setCopiedCredential(true);
    } catch {
      setCopiedCredential(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-2xl font-semibold text-slate-900">
            {messages.teacher.studentManagement}
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Manage verified student login accounts alongside your offline classroom roster in
            IndexedDB.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start">
          {isVerifiedTeacher && (
            <button
              type="button"
              disabled={!network.isOnline}
              onClick={() => {
                setShowProvisionForm((prev) => !prev);
                setProvError(null);
              }}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
            >
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              Create Student Account
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowAddForm((prev) => !prev)}
            className={`inline-flex min-h-[44px] items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold ${
              isVerifiedTeacher
                ? 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                : 'bg-teal-700 text-white hover:bg-teal-800'
            }`}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {messages.teacher.addStudent}
          </button>
        </div>
      </div>

      {/* One-time Issued Student Credential Banner (kept strictly in memory) */}
      {issuedCredential && (
        <section
          role="status"
          className="rounded-xl border border-teal-300 bg-teal-50 p-5 space-y-3"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-teal-950">
              <KeyRound className="h-4 w-4 text-teal-700 shrink-0" aria-hidden="true" />
              <span>{issuedCredential.heading}</span>
            </div>
            <button
              type="button"
              onClick={() => setIssuedCredential(null)}
              aria-label="Dismiss issued credentials"
              className="rounded-md p-1 text-teal-800 hover:bg-teal-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <p className="text-xs text-teal-900">
            This 6-digit PIN is shown <strong>only once</strong>. Only its secure hash is stored on
            the server. If forgotten later, use <strong>Reset PIN</strong>.
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-teal-200 bg-white p-3">
              <div className="text-[11px] font-medium text-slate-500">Student</div>
              <div className="mt-0.5 text-sm font-semibold text-slate-900">
                {issuedCredential.student.name}
                {issuedCredential.student.grade ? ` (Gr ${issuedCredential.student.grade})` : ''}
              </div>
            </div>
            <div className="rounded-lg border border-teal-200 bg-white p-3">
              <div className="text-[11px] font-medium text-slate-500">Login Code</div>
              <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 select-all">
                {issuedCredential.student.loginCode}
              </div>
            </div>
            <div className="rounded-lg border border-teal-200 bg-white p-3">
              <div className="text-[11px] font-medium text-slate-500">Temporary 6-Digit PIN</div>
              <div className="mt-0.5 font-mono text-base font-bold tracking-widest text-teal-900 select-all">
                {issuedCredential.temporaryPin}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyCredential}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
            >
              {copiedCredential ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  Copy Credentials
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => setIssuedCredential(null)}
              className="min-h-[36px] rounded-lg border border-teal-300 bg-white px-3 py-1.5 text-xs font-medium text-teal-900 hover:bg-teal-100"
            >
              I Have Recorded This PIN
            </button>
          </div>
        </section>
      )}

      {/* Server-Verified Student Account Provisioning Section */}
      {isVerifiedTeacher ? (
        <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-teal-700 shrink-0" aria-hidden="true" />
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Verified Student Login Accounts ({managedStudents.length})
                </h3>
                <p className="text-xs text-slate-500">
                  Scoped to teacher <span className="font-mono">{authUser?.loginCode}</span>.
                  Students sign in with their login code and 6-digit PIN.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => refreshManagedStudents()}
              disabled={managedStudentsLoading || !network.isOnline}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 text-teal-700 ${managedStudentsLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              Refresh
            </button>
          </div>

          {showProvisionForm && (
            <form
              onSubmit={handleProvisionStudent}
              className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-4"
            >
              <div className="text-sm font-semibold text-slate-900">
                Create Student Login Account (Auto-Generates 6-Digit PIN)
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label
                    htmlFor="prov-student-name"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Full Name
                  </label>
                  <input
                    id="prov-student-name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={100}
                    value={provName}
                    onChange={(e) => setProvName(e.target.value)}
                    placeholder="e.g. Rushda Fathima"
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="prov-student-grade"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Grade
                  </label>
                  <select
                    id="prov-student-grade"
                    value={provGrade}
                    onChange={(e) => setProvGrade(Number(e.target.value))}
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
                  >
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((g) => (
                      <option key={g} value={g}>
                        Grade {g}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="prov-student-lang"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Preferred Language
                  </label>
                  <select
                    id="prov-student-lang"
                    value={provLang}
                    onChange={(e) => setProvLang(e.target.value as LanguageCode)}
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
                  >
                    <option value="kn">Kannada</option>
                    <option value="en">English</option>
                    <option value="hi">Hindi</option>
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="prov-student-code"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Login Code (optional)
                  </label>
                  <input
                    id="prov-student-code"
                    type="text"
                    maxLength={32}
                    value={provCustomCode}
                    onChange={(e) => setProvCustomCode(e.target.value.toUpperCase())}
                    placeholder="Auto-generated if blank"
                    className="mt-1 min-h-[42px] w-full rounded-lg border border-slate-300 bg-white px-3 font-mono text-xs uppercase placeholder:font-sans placeholder:normal-case"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={provSaving || !network.isOnline}
                  className="min-h-[40px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                >
                  {provSaving ? 'Generating Credentials...' : 'Create Account & Generate PIN'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowProvisionForm(false)}
                  className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {(provError || managedStudentsError) && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800"
            >
              {provError ?? managedStudentsError}
            </div>
          )}

          {managedStudents.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
              {managedStudentsLoading
                ? 'Loading verified student accounts...'
                : 'No verified student login accounts created yet. Click "Create Login Account" to issue a unique login code and 6-digit PIN.'}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 font-semibold text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5">Student</th>
                    <th className="px-4 py-2.5">Email / Phone (or Code)</th>
                    <th className="px-4 py-2.5">Grade</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Credentials & Access</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {managedStudents.map((acct) => {
                    const isBusy = busyStudentId === acct.id;
                    const primaryContact = acct.email || acct.phone;
                    return (
                      <tr key={acct.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-medium text-slate-900">{acct.name}</td>
                        <td className="px-4 py-2.5 text-slate-800">
                          {primaryContact ? (
                            <div>
                              <div className="font-medium text-slate-900">{primaryContact}</div>
                              <div className="font-mono text-[11px] text-slate-500">
                                {acct.loginCode}
                              </div>
                            </div>
                          ) : (
                            <span className="font-mono text-slate-800">{acct.loginCode}</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600 tabular-nums">
                          {acct.grade ? `Grade ${acct.grade}` : '—'}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`font-semibold ${
                              acct.isActive ? 'text-teal-700' : 'text-slate-400'
                            }`}
                          >
                            {acct.isActive ? 'Active' : 'Inactive'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                            {confirmResetId === acct.id ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleResetPin(acct.id)}
                                  className="min-h-[30px] rounded-md bg-teal-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                                >
                                  Confirm Reset
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmResetId(null)}
                                  className="min-h-[30px] rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy || !network.isOnline}
                                onClick={() => setConfirmResetId(acct.id)}
                                className="min-h-[30px] rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                              >
                                Reset PIN
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isBusy || !network.isOnline}
                              onClick={() => handleToggleActive(acct.id, !acct.isActive)}
                              className="min-h-[30px] rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              {acct.isActive ? 'Deactivate' : 'Reactivate'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <section className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5 text-xs text-slate-600">
            <KeyRound className="mt-0.5 h-4 w-4 text-teal-700 shrink-0" aria-hidden="true" />
            <span>
              <strong className="text-slate-900">Sign in as a teacher</strong> to create
              server-verified student login codes and 6-digit PINs stored in PostgreSQL. Your local
              offline roster below stays available anytime.
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => openAuthModal('login')}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 whitespace-nowrap"
            >
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
              Sign In
            </button>
            <button
              type="button"
              onClick={() => openAuthModal('register')}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              Create Account
            </button>
          </div>
        </section>
      )}

      {showAddForm && (
        <form
          onSubmit={handleAddStudent}
          className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
        >
          <h3 className="text-base font-semibold text-slate-900">Add Student to Local Roster</h3>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="student-name" className="block text-xs font-medium text-slate-700">
                Full Name
              </label>
              <input
                id="student-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Deepa Rao"
                className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="student-grade" className="block text-xs font-medium text-slate-700">
                Grade
              </label>
              <select
                id="student-grade"
                value={grade}
                onChange={(e) => setGrade(Number(e.target.value))}
                className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
              >
                <option value={6}>Grade 6</option>
                <option value={7}>Grade 7</option>
                <option value={8}>Grade 8</option>
                <option value={9}>Grade 9</option>
              </select>
            </div>
            <div>
              <label htmlFor="student-lang" className="block text-xs font-medium text-slate-700">
                Preferred Language
              </label>
              <select
                id="student-lang"
                value={preferredLanguage}
                onChange={(e) => setPreferredLanguage(e.target.value as LanguageCode)}
                className="mt-1 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
              >
                <option value="kn">Kannada</option>
                <option value="en">English</option>
                <option value="hi">Hindi</option>
              </select>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={saving}
              className="min-h-[40px] rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
            >
              Save Student Locally
            </button>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="min-h-[40px] rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Filters */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative max-w-sm flex-1">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search students by name..."
            aria-label="Search students"
            className="min-h-[44px] w-full rounded-lg border border-slate-200 bg-white pl-9 pr-4 text-sm"
          />
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 self-start">
          {(['all', 6, 7, 8, 9] as const).map((g) => (
            <button
              key={String(g)}
              type="button"
              onClick={() => setGradeFilter(g)}
              className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                gradeFilter === g
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {g === 'all' ? 'All Grades' : `Grade ${g}`}
            </button>
          ))}
        </div>
      </div>

      {/* Roster Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
              <tr>
                <th className="px-5 py-3">Student</th>
                <th className="px-5 py-3">Grade</th>
                <th className="px-5 py-3">Language</th>
                <th className="px-5 py-3">Lessons</th>
                <th className="px-5 py-3">Avg Score</th>
                <th className="px-5 py-3">Source</th>
                <th className="px-5 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredStudents.map((student) => {
                const studentAttempts = allQuizAttempts.filter((a) => a.studentId === student.id);
                const liveTotalCorrect = studentAttempts.reduce((sum, a) => sum + a.score, 0);
                const liveTotalQuestions = studentAttempts.reduce(
                  (sum, a) => sum + a.totalQuestions,
                  0
                );
                const liveAvgScore =
                  liveTotalQuestions > 0
                    ? Math.round((liveTotalCorrect / liveTotalQuestions) * 100)
                    : null;

                const studentProgress = allProgressRecords.filter(
                  (p) => p.studentId === student.id
                );
                const liveCompletedLessons = studentProgress.filter(
                  (p) => p.status === 'completed'
                ).length;

                return (
                  <tr
                    key={student.id}
                    onClick={() => openStudentProfile(student.id)}
                    className="hover:bg-slate-50 cursor-pointer"
                  >
                    <td className="px-5 py-3 font-medium text-slate-900">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openStudentProfile(student.id);
                        }}
                        className="text-left font-medium text-teal-800 hover:text-teal-950 hover:underline focus:outline-none focus:underline"
                      >
                        {student.name}
                      </button>
                    </td>
                    <td className="px-5 py-3 text-slate-600 tabular-nums">Grade {student.grade}</td>
                    <td className="px-5 py-3 text-slate-600">
                      {student.preferredLanguage === 'kn'
                        ? 'Kannada'
                        : student.preferredLanguage === 'hi'
                          ? 'Hindi'
                          : 'English'}
                    </td>
                    <td className="px-5 py-3 font-mono text-slate-700 tabular-nums">
                      {studentProgress.length > 0 ? (
                        liveCompletedLessons
                      ) : student.origin === 'sample' && student.lessonsCompleted > 0 ? (
                        <span className="text-slate-500">{student.lessonsCompleted} (Sample)</span>
                      ) : (
                        0
                      )}
                    </td>
                    <td className="px-5 py-3 font-mono font-semibold text-slate-900 tabular-nums">
                      {liveAvgScore !== null ? (
                        `${liveAvgScore}%`
                      ) : student.origin === 'sample' && student.averageScore > 0 ? (
                        <span className="font-normal text-slate-500">
                          {student.averageScore}% (Sample)
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-500">
                      {student.origin === 'sample' ? 'Sample Roster' : 'Local IndexedDB'}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openStudentProfile(student.id);
                          }}
                          className="inline-flex min-h-[32px] items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-teal-800 hover:bg-teal-50 whitespace-nowrap"
                        >
                          Profile
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        {student.origin === 'local' && (
                          <button
                            type="button"
                            aria-label={`Delete ${student.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              removeLocalStudent(student.id);
                            }}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-red-600"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
