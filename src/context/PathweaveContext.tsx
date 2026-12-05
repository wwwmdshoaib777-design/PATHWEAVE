import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  ActivityRecord,
  AdaptiveRecommendationRecord,
  AuthStatus,
  AuthUser,
  DownloadedLessonRecord,
  DownloadedMaterialRecord,
  LanguageCode,
  LearningPacket,
  Lesson,
  LessonProgressRecord,
  ManagedStudentAccount,
  Quiz,
  QuizAttemptRecord,
  StoredQuizQuestion,
  StudentAdaptiveOverviewRow,
  StudentNavTab,
  StudentRosterRecord,
  Subject,
  SubjectId,
  SyncQueueItem,
  TeacherNavTab,
  TopicPerformanceAnalysis,
  TopicProgressRecord,
  UserProfile,
  UserRole,
} from '../types/domain';
import { buildTeacherAdaptiveOverview } from '../modules/adaptive/adaptiveEngine';
import { adaptiveService } from '../modules/adaptive/adaptiveService';
import {
  AuthApiError,
  AuthModalMode,
  authService,
  LinkContactInput,
  ProvisionedStudentResult,
  ProvisionStudentInput,
  RegisterAccountInput,
  SetupTeacherInput,
  TeacherRecoveryResult,
} from '../modules/auth/authService';
import { CreateStudentInput, roleService } from '../modules/auth/roleService';
import {
  CreateLocalLessonInput,
  lessonService,
  UpdateLocalLessonInput,
} from '../modules/curriculum/lessonService';
import { NetworkStatusState, useNetworkStatus } from '../modules/network/useNetworkStatus';
import {
  ExportPacketFileResult,
  ImportPacketOptions,
  PacketImportPreview,
  PacketImportResult,
  PacketInspectionResult,
  packetService,
} from '../modules/packets/packetService';
import { progressService } from '../modules/progress/progressService';
import {
  ServiceWorkerStatus,
  usePWAInstall,
  useServiceWorkerManager,
} from '../modules/pwa/pwaService';
import { QuestionMutationInput, quizService } from '../modules/quiz/quizService';
import { storageService } from '../modules/storage/storageService';
import { StoreName } from '../modules/storage/StorageAdapter';
import { SyncAttemptSummary, syncService } from '../modules/sync/syncService';
import { TRANSLATIONS, UIMessages } from '../modules/i18n/translations';

interface StorageDiagnostics {
  engine: 'IndexedDB' | 'localStorage';
  counts: Record<StoreName, number>;
  error: string | null;
}

interface TeacherAdaptiveOverviewState {
  studentRows: StudentAdaptiveOverviewRow[];
  topicSummaries: Array<{
    topicKey: string;
    topicLabel: { en: string; kn: string; hi: string };
    studentsPracticed: number;
    evaluatedStudentsCount: number;
    insufficientDataStudentCount: number;
    weakStudentCount: number;
    totalQuestionsAttempted: number;
    totalCorrectAnswers: number;
    cumulativeAccuracyPercent: number;
    averageRecentAccuracy: number;
    averageImprovementDelta: number | null;
    prerequisiteCount: number;
  }>;
}

interface PathweaveContextValue {
  ready: boolean;
  role: UserRole;
  language: LanguageCode;
  messages: UIMessages;
  profile: UserProfile;
  activeStudentId: string;
  studentTab: StudentNavTab;
  teacherTab: TeacherNavTab;
  selectedSubjectFilter: SubjectId | 'all';
  activeLessonId: string | null;
  activeQuizId: string | null;
  activeAdaptiveQuiz: Quiz | null;
  subjects: Subject[];
  lessons: Lesson[];
  quizzes: Quiz[];
  allQuestions: StoredQuizQuestion[];
  progressRecords: LessonProgressRecord[];
  allProgressRecords: LessonProgressRecord[];
  topicProgress: TopicProgressRecord[];
  quizAttempts: QuizAttemptRecord[];
  allQuizAttempts: QuizAttemptRecord[];
  adaptiveRecommendations: AdaptiveRecommendationRecord[];
  topicAnalyses: TopicPerformanceAnalysis[];
  teacherAdaptiveOverview: TeacherAdaptiveOverviewState;
  downloadedMaterials: DownloadedMaterialRecord[];
  downloadedLessons: DownloadedLessonRecord[];
  studentsRoster: StudentRosterRecord[];
  learningPackets: LearningPacket[];
  syncQueue: SyncQueueItem[];
  lastSyncResult: SyncAttemptSummary | null;
  recentActivity: ActivityRecord[];
  network: NetworkStatusState;
  offlineTestMode: boolean;
  diagnostics: StorageDiagnostics | null;
  swStatus: ServiceWorkerStatus;
  applySwUpdate: () => Promise<void>;
  dismissSwUpdate: () => void;
  pwaInstall: ReturnType<typeof usePWAInstall>;
  setStudentTab: (tab: StudentNavTab) => void;
  setTeacherTab: (tab: TeacherNavTab) => void;
  selectedTeacherStudentId: string | null;
  openStudentProfile: (studentId: string) => void;
  closeStudentProfile: () => void;
  setSelectedSubjectFilter: (filter: SubjectId | 'all') => void;
  openLessonReader: (lessonId: string) => Promise<void>;
  closeLessonReader: () => void;
  openQuizRunner: (quizId: string) => void;
  startAdaptivePractice: (recommendation: AdaptiveRecommendationRecord) => Promise<void>;
  openPrerequisiteLesson: (lessonId: string) => Promise<void>;
  closeQuizRunner: () => void;
  switchRole: (nextRole: UserRole) => Promise<void>;
  switchActiveStudent: (studentId: string) => Promise<void>;
  changeLanguage: (nextLang: LanguageCode) => Promise<void>;
  setOfflineTestMode: (enabled: boolean) => Promise<void>;
  toggleDownloadLesson: (lesson: Lesson) => Promise<void>;
  markLessonCompleted: (lesson: Lesson) => Promise<void>;
  submitQuiz: (quiz: Quiz, answers: Record<string, number>) => Promise<QuizAttemptRecord>;
  attemptSync: () => Promise<SyncAttemptSummary>;
  addLocalStudent: (input: CreateStudentInput) => Promise<void>;
  removeLocalStudent: (studentId: string) => Promise<void>;
  authUser: AuthUser | null;
  authStatus: AuthStatus;
  authModalOpen: boolean;
  authModalMode: AuthModalMode;
  openAuthModal: (mode?: AuthModalMode) => void;
  closeAuthModal: () => void;
  loginWithCredentials: (
    identifier: string,
    password: string,
    expectedRole?: 'student' | 'teacher'
  ) => Promise<AuthUser>;
  registerAccount: (input: RegisterAccountInput) => Promise<AuthUser>;
  linkAccountContact: (
    input: LinkContactInput
  ) => Promise<{ user: AuthUser; passwordUpdated: boolean }>;
  setupInitialTeacher: (input: SetupTeacherInput) => Promise<AuthUser>;
  recoverTeacherCredentials: (bootstrapCode: string) => Promise<TeacherRecoveryResult>;
  logoutAccount: () => Promise<void>;
  managedStudents: ManagedStudentAccount[];
  managedStudentsLoading: boolean;
  managedStudentsError: string | null;
  refreshManagedStudents: () => Promise<void>;
  provisionStudentAccount: (input: ProvisionStudentInput) => Promise<ProvisionedStudentResult>;
  resetManagedStudentPin: (studentId: string) => Promise<ProvisionedStudentResult>;
  setManagedStudentActive: (studentId: string, isActive: boolean) => Promise<ManagedStudentAccount>;
  createLocalLesson: (input: CreateLocalLessonInput) => Promise<Lesson>;
  updateLocalLesson: (lessonId: string, input: UpdateLocalLessonInput) => Promise<Lesson>;
  removeLocalLesson: (lessonId: string) => Promise<void>;
  createLocalQuestion: (input: QuestionMutationInput) => Promise<StoredQuizQuestion>;
  updateLocalQuestion: (questionId: string, input: QuestionMutationInput) => Promise<StoredQuizQuestion>;
  removeLocalQuestion: (questionId: string) => Promise<void>;
  createLearningPacket: (title: string, subjectId: SubjectId, lessonIds: string[]) => Promise<void>;
  exportPacketJson: (packet: LearningPacket) => Promise<ExportPacketFileResult>;
  inspectPacketFile: (file: File) => Promise<PacketInspectionResult>;
  importVerifiedPacket: (
    preview: PacketImportPreview,
    options?: ImportPacketOptions
  ) => Promise<PacketImportResult>;
  resetLocalStorage: () => Promise<void>;
}

const PathweaveContext = createContext<PathweaveContextValue | null>(null);

export const PathweaveProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [ready, setReady] = useState(false);
  const [role, setRole] = useState<UserRole>('student');
  const [language, setLanguage] = useState<LanguageCode>('en');
  const [offlineTestMode, setOfflineTestModeState] = useState<boolean>(false);
  const [studentProfile, setStudentProfile] = useState<UserProfile | null>(null);
  const [studentTab, setStudentTab] = useState<StudentNavTab>('dashboard');
  const [teacherTab, setTeacherTabState] = useState<TeacherNavTab>('dashboard');
  const [selectedTeacherStudentId, setSelectedTeacherStudentId] = useState<string | null>(null);
  const [selectedSubjectFilter, setSelectedSubjectFilter] = useState<SubjectId | 'all'>('all');
  const [activeLessonId, setActiveLessonId] = useState<string | null>(null);
  const [activeQuizId, setActiveQuizId] = useState<string | null>(null);
  const [activeAdaptiveQuiz, setActiveAdaptiveQuiz] = useState<Quiz | null>(null);

  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [quizzes, setQuizzes] = useState<Quiz[]>([]);
  const [allQuestions, setAllQuestions] = useState<StoredQuizQuestion[]>([]);
  const [progressRecords, setProgressRecords] = useState<LessonProgressRecord[]>([]);
  const [allProgressRecords, setAllProgressRecords] = useState<LessonProgressRecord[]>([]);
  const [topicProgress, setTopicProgress] = useState<TopicProgressRecord[]>([]);
  const [quizAttempts, setQuizAttempts] = useState<QuizAttemptRecord[]>([]);
  const [allQuizAttempts, setAllQuizAttempts] = useState<QuizAttemptRecord[]>([]);
  const [adaptiveRecommendations, setAdaptiveRecommendations] = useState<
    AdaptiveRecommendationRecord[]
  >([]);
  const [topicAnalyses, setTopicAnalyses] = useState<TopicPerformanceAnalysis[]>([]);
  const [downloadedMaterials, setDownloadedMaterials] = useState<DownloadedMaterialRecord[]>([]);
  const [downloadedLessons, setDownloadedLessons] = useState<DownloadedLessonRecord[]>([]);
  const [studentsRoster, setStudentsRoster] = useState<StudentRosterRecord[]>([]);
  const [learningPackets, setLearningPackets] = useState<LearningPacket[]>([]);
  const [syncQueue, setSyncQueue] = useState<SyncQueueItem[]>([]);
  const [lastSyncResult, setLastSyncResult] = useState<SyncAttemptSummary | null>(null);
  const [recentActivity, setRecentActivity] = useState<ActivityRecord[]>([]);
  const [diagnostics, setDiagnostics] = useState<StorageDiagnostics | null>(null);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>('unauthenticated');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<AuthModalMode>('login');
  const [managedStudents, setManagedStudents] = useState<ManagedStudentAccount[]>([]);
  const [managedStudentsLoading, setManagedStudentsLoading] = useState(false);
  const [managedStudentsError, setManagedStudentsError] = useState<string | null>(null);

  const network = useNetworkStatus(offlineTestMode);
  const swManager = useServiceWorkerManager();
  const pwaInstall = usePWAInstall();

  const refreshData = useCallback(async (studentId: string) => {
    const [
      loadedSubjects,
      loadedLessons,
      loadedQuizzes,
      loadedAllQuestions,
      loadedProgress,
      loadedAllProgress,
      loadedTopicProgress,
      loadedStudentAttempts,
      loadedAllAttempts,
      savedAdaptiveRecs,
      loadedAnalyses,
      loadedDownloads,
      loadedFullDownloads,
      loadedStudents,
      loadedPackets,
      loadedQueue,
      loadedActivity,
      loadedDiagnostics,
    ] = await Promise.all([
      lessonService.getSubjects(),
      lessonService.getAllLessons(),
      quizService.getQuizzesFromDb(),
      quizService.getAllQuestionsFromDb(),
      progressService.getStudentLessonProgress(studentId),
      progressService.getAllLessonProgress(),
      progressService.getTopicProgressForStudent(studentId),
      quizService.getAttemptsForStudent(studentId),
      quizService.getAllAttempts(),
      adaptiveService.getSavedRecommendationsForStudent(studentId),
      adaptiveService.getTopicAnalysesForStudent(studentId),
      lessonService.getDownloadedMaterials(),
      lessonService.getDownloadedLessons(),
      roleService.getAllStudents(),
      packetService.getAllPackets(),
      syncService.getQueuedItems(),
      progressService.getRecentActivity(),
      storageService.getDiagnostics(),
    ]);

    // If attempts exist in IndexedDB without persisted adaptive recommendations yet, recompute once cleanly
    let finalRecs = savedAdaptiveRecs;
    let finalAnalyses = loadedAnalyses;
    if (loadedStudentAttempts.length > 0 && savedAdaptiveRecs.length === 0) {
      const recomputed = await adaptiveService.recomputeAndSaveForStudent(studentId);
      finalRecs = recomputed.recommendations;
      finalAnalyses = recomputed.analyses;
    }

    setSubjects(loadedSubjects);
    setLessons(loadedLessons);
    setQuizzes(loadedQuizzes);
    setAllQuestions(loadedAllQuestions);
    setProgressRecords(loadedProgress);
    setAllProgressRecords(loadedAllProgress);
    setTopicProgress(loadedTopicProgress);
    setQuizAttempts(loadedStudentAttempts);
    setAllQuizAttempts(loadedAllAttempts);
    setAdaptiveRecommendations(finalRecs);
    setTopicAnalyses(finalAnalyses);
    setDownloadedMaterials(loadedDownloads);
    setDownloadedLessons(loadedFullDownloads);
    setStudentsRoster(loadedStudents);
    setLearningPackets(loadedPackets);
    setSyncQueue(loadedQueue);
    setRecentActivity(loadedActivity);
    setDiagnostics(loadedDiagnostics);
  }, []);

  const buildStudentUserProfile = useCallback(
    (user: AuthUser, displayLanguage: LanguageCode): UserProfile => {
      const base = roleService.getProfileForRole('student', displayLanguage);
      return {
        ...base,
        id: user.id,
        role: 'student',
        name: user.name,
        gradeOrSubject: user.grade ? `Grade ${user.grade}` : base.gradeOrSubject,
        preferredLanguage: displayLanguage,
        loginCode: user.loginCode,
        email: user.email ?? null,
        phone: user.phone ?? null,
      };
    },
    []
  );

  const loadManagedStudentsInternal = useCallback(
    async (activeStudentIdForRefresh: string) => {
      setManagedStudentsLoading(true);
      setManagedStudentsError(null);
      try {
        const list = await authService.listTeacherStudents();
        setManagedStudents(list);
        await Promise.all(list.map((s) => roleService.upsertManagedStudentMetadata(s)));

        if (authUser?.role === 'teacher' || list.length > 0) {
          const syncData = await syncService.fetchTeacherSynchronizedData();
          if (syncData) {
            const adapter = await storageService.getAdapter();
            if (Array.isArray(syncData.quizAttempts)) {
              for (const qa of syncData.quizAttempts) {
                await adapter.put('quizAttempts', qa.id, qa);
              }
            }
            if (Array.isArray(syncData.lessonProgress)) {
              for (const lp of syncData.lessonProgress) {
                const lpKey = `${lp.studentId}_${lp.lessonId}`;
                await adapter.put('progress', lpKey, lp);
              }
            }
            if (Array.isArray(syncData.topicProgress)) {
              for (const tp of syncData.topicProgress) {
                const tpKey = `${tp.studentId}_${tp.topicKey}`;
                await adapter.put('topicProgress', tpKey, tp);
              }
            }
            if (Array.isArray(syncData.adaptiveRecommendations)) {
              for (const ar of syncData.adaptiveRecommendations) {
                const arKey = `${ar.studentId}_${ar.topicKey}`;
                await adapter.put('adaptiveRecommendations', arKey, ar);
              }
            }
          }
        }

        await refreshData(activeStudentIdForRefresh);
      } catch (err) {
        if (err instanceof AuthApiError && err.status === 401) {
          setAuthStatus('unauthenticated');
          setAuthUser(null);
          setManagedStudents([]);
          await authService.clearCachedDisplayUser();
        }
        setManagedStudentsError(
          err instanceof Error ? err.message : 'Unable to load student accounts.'
        );
      } finally {
        setManagedStudentsLoading(false);
      }
    },
    [authUser?.role, refreshData]
  );

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      const [prefs, cachedUser] = await Promise.all([
        roleService.getSavedPreferences(),
        authService.getCachedDisplayUser(),
      ]);
      if (cancelled) return;

      await roleService.ensureProfilesSeeded();
      const initialStudentId =
        cachedUser?.role === 'student' ? cachedUser.id : prefs.activeStudentId;
      const activeProfile =
        cachedUser?.role === 'student'
          ? buildStudentUserProfile(cachedUser, prefs.language)
          : await roleService.getActiveStudentProfile(initialStudentId, prefs.language);
      await lessonService.ensureSubjectsSeeded();
      await quizService.ensureQuizzesSeeded();

      if (cancelled) return;
      const initialRole: UserRole =
        cachedUser?.role === 'teacher' && prefs.role === 'teacher' ? 'teacher' : 'student';
      setRole(initialRole);
      setLanguage(prefs.language);
      setOfflineTestModeState(prefs.offlineTestMode);
      setStudentProfile(activeProfile);
      setAuthUser(cachedUser);
      setAuthStatus(cachedUser ? 'offline_cached' : 'unauthenticated');

      await refreshData(activeProfile.id);

      if (!cancelled) {
        setReady(true);
      }
    }

    bootstrap();

    return () => {
      cancelled = true;
    };
  }, [buildStudentUserProfile, refreshData]);

  const fallbackStudentProfile = roleService.getProfileForRole('student', language);
  const activeStudentProfile = studentProfile
    ? { ...studentProfile, preferredLanguage: language }
    : fallbackStudentProfile;
  const fallbackTeacherProfile = roleService.getProfileForRole('teacher', language);
  const activeTeacherProfile: UserProfile =
    authUser?.role === 'teacher'
      ? {
          ...fallbackTeacherProfile,
          id: authUser.id,
          name: authUser.name,
          preferredLanguage: language,
          loginCode: authUser.loginCode,
          email: authUser.email ?? null,
          phone: authUser.phone ?? null,
        }
      : fallbackTeacherProfile;
  const profile = role === 'student' ? activeStudentProfile : activeTeacherProfile;
  const studentProfileId = activeStudentProfile.id;
  const messages = TRANSLATIONS[language];

  // Re-verify HttpOnly server session non-blockingly when online
  useEffect(() => {
    if (!ready || !network.isOnline || offlineTestMode) {
      return;
    }

    let cancelled = false;

    async function verifySessionOnline() {
      const result = await authService.fetchCurrentSession();
      if (cancelled) return;

      if (result.status === 'authenticated') {
        const verified = result.user;
        setAuthUser(verified);
        setAuthStatus('authenticated');

        if (verified.role === 'student') {
          setRole('student');
          await roleService.saveRolePreference('student');
          await roleService.saveActiveStudentId(verified.id);
          const nextProfile = buildStudentUserProfile(verified, language);
          setStudentProfile(nextProfile);
          setManagedStudents([]);
          await refreshData(verified.id);
        } else {
          await loadManagedStudentsInternal(studentProfileId);
        }
      } else if (result.status === 'unauthenticated') {
        await authService.clearCachedDisplayUser();
        setAuthUser(null);
        setAuthStatus('unauthenticated');
        setManagedStudents([]);
        setRole('student');
        await roleService.saveRolePreference('student');
      }
    }

    verifySessionOnline();

    return () => {
      cancelled = true;
    };
    // Intentionally triggered on readiness and connectivity transitions
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, network.isOnline, offlineTestMode]);

  const teacherAdaptiveOverview = useMemo(
    () => buildTeacherAdaptiveOverview(studentsRoster, allQuizAttempts, allQuestions),
    [allQuestions, allQuizAttempts, studentsRoster]
  );

  const openAuthModal = useCallback((mode: AuthModalMode = 'login') => {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  }, []);

  const closeAuthModal = useCallback(() => {
    setAuthModalOpen(false);
  }, []);

  const applyExplicitSignedInUser = useCallback(
    async (user: AuthUser, options?: { keepModalOpen?: boolean }) => {
      setAuthUser(user);
      setAuthStatus('authenticated');
      setRole(user.role);
      setLanguage(user.preferredLanguage);
      await roleService.saveRolePreference(user.role);
      await roleService.saveLanguagePreference(user.preferredLanguage);
      setActiveLessonId(null);
      setActiveQuizId(null);
      setActiveAdaptiveQuiz(null);
      setSelectedTeacherStudentId(null);

      if (user.role === 'student') {
        await roleService.saveActiveStudentId(user.id);
        const nextStudentProfile = buildStudentUserProfile(user, user.preferredLanguage);
        setStudentProfile(nextStudentProfile);
        setManagedStudents([]);
        setManagedStudentsError(null);
        setStudentTab('dashboard');
        await refreshData(user.id);
      } else {
        setTeacherTabState('dashboard');
        await loadManagedStudentsInternal(studentProfileId);
      }
      if (!options?.keepModalOpen) {
        setAuthModalOpen(false);
      }
    },
    [buildStudentUserProfile, loadManagedStudentsInternal, refreshData, studentProfileId]
  );

  const loginWithCredentials = useCallback(
    async (identifier: string, password: string, expectedRole?: 'student' | 'teacher') => {
      const { user } = await authService.login(identifier, password, expectedRole);
      await applyExplicitSignedInUser(user);
      return user;
    },
    [applyExplicitSignedInUser]
  );

  const registerAccount = useCallback(
    async (input: RegisterAccountInput) => {
      const { user } = await authService.register({
        ...input,
        preferredLanguage: input.preferredLanguage ?? language,
      });
      await applyExplicitSignedInUser(user);
      return user;
    },
    [applyExplicitSignedInUser, language]
  );

  const linkAccountContact = useCallback(
    async (input: LinkContactInput) => {
      const result = await authService.linkContact(input);
      setAuthUser(result.user);
      if (result.user.role === 'student') {
        setStudentProfile(buildStudentUserProfile(result.user, language));
      }
      return result;
    },
    [buildStudentUserProfile, language]
  );

  const setupInitialTeacher = useCallback(
    async (input: SetupTeacherInput) => {
      const { user } = await authService.setupInitialTeacher(input);
      await applyExplicitSignedInUser(user, { keepModalOpen: true });
      return user;
    },
    [applyExplicitSignedInUser]
  );

  const recoverTeacherCredentials = useCallback(async (bootstrapCode: string) => {
    const result = await authService.recoverTeacherCredentials(bootstrapCode);
    // Old teacher sessions were revoked on the server; clear local authenticated state
    setAuthUser(null);
    setAuthStatus('unauthenticated');
    setManagedStudents([]);
    setManagedStudentsError(null);
    setRole('student');
    await roleService.saveRolePreference('student');
    return result;
  }, []);

  const logoutAccount = useCallback(async () => {
    await authService.logout();
    setAuthUser(null);
    setAuthStatus('unauthenticated');
    setManagedStudents([]);
    setManagedStudentsError(null);
    setSelectedTeacherStudentId(null);
    setActiveLessonId(null);
    setActiveQuizId(null);
    setActiveAdaptiveQuiz(null);
    const defaultStudent = roleService.getProfileForRole('student', language);
    await roleService.saveActiveStudentId(defaultStudent.id);
    const loadedDefault = await roleService.getActiveStudentProfile(defaultStudent.id, language);
    setStudentProfile(loadedDefault);
    setRole('student');
    await roleService.saveRolePreference('student');
    setStudentTab('dashboard');
    await refreshData(loadedDefault.id);
    setAuthModalMode('login');
    setAuthModalOpen(true);
  }, [language, refreshData]);

  const refreshManagedStudents = useCallback(async () => {
    if (authStatus !== 'authenticated' || authUser?.role !== 'teacher') {
      return;
    }
    await loadManagedStudentsInternal(studentProfileId);
  }, [authStatus, authUser?.role, loadManagedStudentsInternal, studentProfileId]);

  const provisionStudentAccount = useCallback(
    async (input: ProvisionStudentInput) => {
      const result = await authService.createTeacherStudent(input);
      setManagedStudents((prev) => [
        result.student,
        ...prev.filter((item) => item.id !== result.student.id),
      ]);
      await roleService.upsertManagedStudentMetadata(result.student);
      await progressService.logActivity({
        actorRole: 'teacher',
        actorName: activeTeacherProfile.name,
        category: 'student',
        description: {
          en: `Created verified student account: ${result.student.name} (${result.student.loginCode})`,
          kn: `ದೃಢೀಕೃತ ವಿದ್ಯಾರ್ಥಿ ಖಾತೆ ರಚಿಸಲಾಗಿದೆ: ${result.student.name} (${result.student.loginCode})`,
          hi: `सत्यापित छात्र खाता बनाया गया: ${result.student.name} (${result.student.loginCode})`,
        },
      });
      await refreshData(studentProfileId);
      return result;
    },
    [activeTeacherProfile.name, refreshData, studentProfileId]
  );

  const resetManagedStudentPin = useCallback(async (studentId: string) => {
    const result = await authService.resetStudentPin(studentId);
    setManagedStudents((prev) =>
      prev.map((item) => (item.id === result.student.id ? result.student : item))
    );
    return result;
  }, []);

  const setManagedStudentActive = useCallback(
    async (studentId: string, isActive: boolean) => {
      const updated = await authService.setStudentActive(studentId, isActive);
      setManagedStudents((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      await roleService.upsertManagedStudentMetadata(updated);
      await refreshData(studentProfileId);
      return updated;
    },
    [refreshData, studentProfileId]
  );

  const setTeacherTab = useCallback((tab: TeacherNavTab) => {
    setTeacherTabState(tab);
    setSelectedTeacherStudentId(null);
  }, []);

  const openStudentProfile = useCallback((studentId: string) => {
    setSelectedTeacherStudentId(studentId);
    setTeacherTabState('students');
  }, []);

  const closeStudentProfile = useCallback(() => {
    setSelectedTeacherStudentId(null);
  }, []);

  const switchRole = useCallback(
    async (nextRole: UserRole) => {
      setRole(nextRole);
      setActiveLessonId(null);
      setActiveQuizId(null);
      setActiveAdaptiveQuiz(null);
      setSelectedTeacherStudentId(null);
      await roleService.saveRolePreference(nextRole);
    },
    []
  );

  const switchActiveStudent = useCallback(
    async (nextStudentId: string) => {
      if (authUser?.role === 'student' && nextStudentId !== authUser.id) {
        openAuthModal('login');
        return;
      }
      await roleService.saveActiveStudentId(nextStudentId);
      const nextProfile = await roleService.getActiveStudentProfile(nextStudentId, language);
      setStudentProfile(nextProfile);
      setActiveLessonId(null);
      setActiveQuizId(null);
      setActiveAdaptiveQuiz(null);
      await refreshData(nextProfile.id);
    },
    [authUser?.id, authUser?.role, language, openAuthModal, refreshData]
  );

  const changeLanguage = useCallback(async (nextLang: LanguageCode) => {
    setLanguage(nextLang);
    setStudentProfile((prev) => (prev ? { ...prev, preferredLanguage: nextLang } : prev));
    await roleService.saveLanguagePreference(nextLang);
  }, []);

  const setOfflineTestMode = useCallback(async (enabled: boolean) => {
    setOfflineTestModeState(enabled);
    await roleService.saveOfflineTestMode(enabled);
  }, []);

  const openLessonReader = useCallback(
    async (lessonId: string) => {
      setActiveLessonId(lessonId);
      setStudentTab('lessons');
      const isDownloaded = downloadedMaterials.some((d) => d.lessonId === lessonId);
      if (!network.isOnline && !isDownloaded) {
        return;
      }

      const progress = await progressService.markLessonViewed(studentProfileId, lessonId);
      const lesson = await lessonService.getLessonById(lessonId);
      if (lesson) {
        await progressService.logActivity({
          actorRole: 'student',
          actorName: activeStudentProfile.name,
          category: 'lesson',
          description: {
            en: `Opened lesson: ${lesson.title.en}`,
            kn: `ಪಾಠ ತೆರೆಯಲಾಗಿದೆ: ${lesson.title.kn}`,
            hi: `पाठ खोला गया: ${lesson.title.hi}`,
          },
        });
        await syncService.enqueueLocalMutation({
          entityType: 'progress',
          entityId: lesson.id,
          action: 'update',
          summary: `Viewed lesson: ${lesson.title.en}`,
          payload: progress,
        });
      }
      await refreshData(studentProfileId);
    },
    [activeStudentProfile.name, downloadedMaterials, network.isOnline, refreshData, studentProfileId]
  );

  const openPrerequisiteLesson = useCallback(
    async (lessonId: string) => {
      await openLessonReader(lessonId);
    },
    [openLessonReader]
  );

  const closeLessonReader = useCallback(() => {
    setActiveLessonId(null);
  }, []);

  const openQuizRunner = useCallback((quizId: string) => {
    setActiveAdaptiveQuiz(null);
    setActiveQuizId(quizId);
    setStudentTab('practice');
  }, []);

  const startAdaptivePractice = useCallback(
    async (recommendation: AdaptiveRecommendationRecord) => {
      const exerciseQuiz = await adaptiveService.createAdaptiveQuizFromRecommendation(recommendation);
      setActiveQuizId(null);
      setActiveAdaptiveQuiz(exerciseQuiz);
      setStudentTab('practice');
    },
    []
  );

  const closeQuizRunner = useCallback(() => {
    setActiveQuizId(null);
    setActiveAdaptiveQuiz(null);
  }, []);

  const toggleDownloadLesson = useCallback(
    async (lesson: Lesson) => {
      const exists = downloadedMaterials.some((d) => d.lessonId === lesson.id);
      if (exists) {
        await lessonService.removeOfflineLesson(lesson.id);
      } else {
        if (!network.isOnline) {
          return;
        }
        await lessonService.saveLessonOffline(lesson);
        await progressService.logActivity({
          actorRole: 'student',
          actorName: activeStudentProfile.name,
          category: 'download',
          description: {
            en: `Saved lesson offline: ${lesson.title.en}`,
            kn: `ಪಾಠವನ್ನು ಆಫ್‌ಲೈನ್‌ಗೆ ಉಳಿಸಲಾಗಿದೆ: ${lesson.title.kn}`,
            hi: `पाठ ऑफ़लाइन सहेजा गया: ${lesson.title.hi}`,
          },
        });
      }
      await refreshData(studentProfileId);
    },
    [activeStudentProfile.name, downloadedMaterials, network.isOnline, refreshData, studentProfileId]
  );

  const markLessonCompleted = useCallback(
    async (lesson: Lesson) => {
      const record = await progressService.markLessonCompleted(studentProfileId, lesson.id);
      await progressService.logActivity({
        actorRole: 'student',
        actorName: activeStudentProfile.name,
        category: 'lesson',
        description: {
          en: `Completed lesson: ${lesson.title.en}`,
          kn: `ಪಾಠ ಪೂರ್ಣಗೊಂಡಿದೆ: ${lesson.title.kn}`,
          hi: `पाठ पूर्ण हुआ: ${lesson.title.hi}`,
        },
      });
      await syncService.enqueueLocalMutation({
        entityType: 'progress',
        entityId: lesson.id,
        action: 'update',
        summary: `Lesson marked completed: ${lesson.title.en}`,
        payload: record,
      });
      await refreshData(studentProfileId);
    },
    [activeStudentProfile.name, refreshData, studentProfileId]
  );

  const submitQuiz = useCallback(
    async (quiz: Quiz, answers: Record<string, number>) => {
      const attempt = await quizService.submitQuizAttempt(quiz, studentProfileId, answers);
      const updatedTopics = await progressService.updateTopicProgressFromAttempt(attempt);
      const { recommendations } = await adaptiveService.recomputeAndSaveForStudent(studentProfileId);

      await progressService.logActivity({
        actorRole: 'student',
        actorName: activeStudentProfile.name,
        category: quiz.isAdaptiveExercise ? 'adaptive' : 'quiz',
        description: {
          en: `Scored ${attempt.score}/${attempt.totalQuestions} (${attempt.percentage}%) on ${quiz.title.en}`,
          kn: `${quiz.title.kn} ರಸಪ್ರಶ್ನೆಯಲ್ಲಿ ${attempt.score}/${attempt.totalQuestions} (${attempt.percentage}%) ಅಂಕ`,
          hi: `${quiz.title.hi} में ${attempt.score}/${attempt.totalQuestions} (${attempt.percentage}%) अंक प्राप्त किए`,
        },
      });

      await syncService.enqueueLocalMutation({
        entityType: 'quiz_attempt',
        entityId: attempt.id,
        action: 'create',
        summary: `Quiz attempt (${attempt.percentage}%): ${quiz.title.en}`,
        payload: attempt,
      });

      for (const topic of updatedTopics) {
        await syncService.enqueueLocalMutation({
          entityType: 'topic_progress',
          entityId: topic.id,
          action: 'update',
          summary: `Topic mastery updated (${topic.topicLabel.en}: ${topic.accuracyPercent}%)`,
          payload: topic,
        });
      }

      for (const rec of recommendations) {
        if (updatedTopics.some((t) => t.topicKey === rec.topicKey)) {
          await syncService.enqueueLocalMutation({
            entityType: 'adaptive_recommendation',
            entityId: rec.id,
            action: 'update',
            summary: `Adaptive plan updated (${rec.topicLabel.en}: ${rec.recommendedDifficulty})`,
            payload: rec,
          });
        }
      }

      await refreshData(studentProfileId);
      return attempt;
    },
    [activeStudentProfile.name, refreshData, studentProfileId]
  );

  const attemptSync = useCallback(async () => {
    const reachable = await network.verifyConnectivity();
    const effectiveOnline = reachable && !offlineTestMode;
    const summary = await syncService.attemptSync(effectiveOnline);
    setLastSyncResult(summary);
    if (summary.requiresAuth && authStatus === 'authenticated') {
      await authService.clearCachedDisplayUser();
      setAuthUser(null);
      setAuthStatus('unauthenticated');
      setManagedStudents([]);
    }
    await refreshData(studentProfileId);
    return summary;
  }, [authStatus, network, offlineTestMode, refreshData, studentProfileId]);

  const hasPendingSyncEvents = useMemo(
    () => syncQueue.some((item) => item.status === 'pending'),
    [syncQueue]
  );

  // Automatically synchronize newly pending student events when verified online.
  // Only sends status === 'pending' items so rejected/cross-user events never auto-loop.
  useEffect(() => {
    if (
      !ready ||
      !network.isOnline ||
      offlineTestMode ||
      authStatus !== 'authenticated' ||
      authUser?.role !== 'student' ||
      !hasPendingSyncEvents
    ) {
      return;
    }

    let cancelled = false;

    async function runAutoSync() {
      const summary = await syncService.attemptSync(true, { pendingOnly: true });
      if (cancelled) return;
      if (summary.attempted) {
        setLastSyncResult(summary);
        if (summary.requiresAuth) {
          await authService.clearCachedDisplayUser();
          setAuthUser(null);
          setAuthStatus('unauthenticated');
        }
        await refreshData(authUser?.id ?? studentProfileId);
      }
    }

    runAutoSync();

    return () => {
      cancelled = true;
    };
  }, [
    authStatus,
    authUser?.id,
    authUser?.role,
    hasPendingSyncEvents,
    network.isOnline,
    offlineTestMode,
    ready,
    refreshData,
    studentProfileId,
  ]);

  const addLocalStudent = useCallback(
    async (input: CreateStudentInput) => {
      const created = await roleService.addLocalStudent(input);
      await progressService.logActivity({
        actorRole: 'teacher',
        actorName: roleService.getProfileForRole('teacher', language).name,
        category: 'student',
        description: {
          en: `Added student to local roster: ${created.name} (Grade ${created.grade})`,
          kn: `ಸ್ಥಳೀಯ ಪಟ್ಟಿಗೆ ವಿದ್ಯಾರ್ಥಿ ಸೇರ್ಪಡೆ: ${created.name} (ತರಗತಿ ${created.grade})`,
          hi: `स्थानीय सूची में छात्र जोड़ा गया: ${created.name} (कक्षा ${created.grade})`,
        },
      });
      await syncService.enqueueLocalMutation({
        entityType: 'student',
        entityId: created.id,
        action: 'create',
        summary: `Added student: ${created.name} (Grade ${created.grade})`,
        payload: created,
      });
      await refreshData(studentProfileId);
    },
    [language, refreshData, studentProfileId]
  );

  const removeLocalStudent = useCallback(
    async (studentId: string) => {
      await roleService.deleteLocalStudent(studentId);
      setSelectedTeacherStudentId((prev) => (prev === studentId ? null : prev));
      await refreshData(studentProfileId);
    },
    [refreshData, studentProfileId]
  );

  const createLocalLesson = useCallback(
    async (input: CreateLocalLessonInput) => {
      const lesson = await lessonService.createLocalLesson(input);
      await progressService.logActivity({
        actorRole: 'teacher',
        actorName: roleService.getProfileForRole('teacher', language).name,
        category: 'material',
        description: {
          en: `Created local lesson: ${lesson.title.en}`,
          kn: `ಹೊಸ ಸ್ಥಳೀಯ ಪಾಠ ರಚಿಸಲಾಗಿದೆ: ${lesson.title.kn}`,
          hi: `नया स्थानीय पाठ बनाया गया: ${lesson.title.hi}`,
        },
      });
      await syncService.enqueueLocalMutation({
        entityType: 'material',
        entityId: lesson.id,
        action: 'create',
        summary: `Created local lesson: ${lesson.title.en}`,
        payload: lesson,
      });
      await refreshData(studentProfileId);
      return lesson;
    },
    [language, refreshData, studentProfileId]
  );

  const updateLocalLesson = useCallback(
    async (lessonId: string, input: UpdateLocalLessonInput) => {
      const lesson = await lessonService.updateLocalLesson(lessonId, input);
      await progressService.logActivity({
        actorRole: 'teacher',
        actorName: roleService.getProfileForRole('teacher', language).name,
        category: 'material',
        description: {
          en: `Updated local lesson: ${lesson.title.en}`,
          kn: `ಸ್ಥಳೀಯ ಪಾಠ ನವೀಕರಿಸಲಾಗಿದೆ: ${lesson.title.kn}`,
          hi: `स्थानीय पाठ अपडेट किया गया: ${lesson.title.hi}`,
        },
      });
      await syncService.enqueueLocalMutation({
        entityType: 'material',
        entityId: lesson.id,
        action: 'update',
        summary: `Updated local lesson: ${lesson.title.en}`,
        payload: lesson,
      });
      await refreshData(studentProfileId);
      return lesson;
    },
    [language, refreshData, studentProfileId]
  );

  const removeLocalLesson = useCallback(
    async (lessonId: string) => {
      const existing = lessons.find((l) => l.id === lessonId);
      const isSampleOverride = lessonService.isSampleLessonId(lessonId);
      await lessonService.deleteLocalLesson(lessonId);
      if (activeLessonId === lessonId && !isSampleOverride) {
        setActiveLessonId(null);
      }
      if (existing) {
        await progressService.logActivity({
          actorRole: 'teacher',
          actorName: roleService.getProfileForRole('teacher', language).name,
          category: 'material',
          description: {
            en: `${isSampleOverride ? 'Reverted local edit' : 'Deleted local lesson'}: ${existing.title.en}`,
            kn: `${isSampleOverride ? 'ಸ್ಥಳೀಯ ಬದಲಾವಣೆ ರದ್ದುಗೊಳಿಸಲಾಗಿದೆ' : 'ಸ್ಥಳೀಯ ಪಾಠ ಅಳಿಸಲಾಗಿದೆ'}: ${existing.title.kn}`,
            hi: `${isSampleOverride ? 'स्थानीय बदलाव हटाया गया' : 'स्थानीय पाठ हटाया गया'}: ${existing.title.hi}`,
          },
        });
        await syncService.enqueueLocalMutation({
          entityType: 'material',
          entityId: lessonId,
          action: 'delete',
          summary: `${isSampleOverride ? 'Reverted sample override' : 'Deleted local lesson'}: ${existing.title.en}`,
        });
      }
      await refreshData(studentProfileId);
    },
    [activeLessonId, language, lessons, refreshData, studentProfileId]
  );

  const createLocalQuestion = useCallback(
    async (input: QuestionMutationInput) => {
      const question = await quizService.createLocalQuestion(input);
      await progressService.logActivity({
        actorRole: 'teacher',
        actorName: roleService.getProfileForRole('teacher', language).name,
        category: 'quiz',
        description: {
          en: `Created question in ${question.topicLabel.en}: ${question.prompt.en}`,
          kn: `${question.topicLabel.kn} ವಿಷಯದಲ್ಲಿ ಹೊಸ ಪ್ರಶ್ನೆ ರಚಿಸಲಾಗಿದೆ`,
          hi: `${question.topicLabel.hi} में नया प्रश्न बनाया गया`,
        },
      });
      await syncService.enqueueLocalMutation({
        entityType: 'question',
        entityId: question.id,
        action: 'create',
        summary: `Created question (${question.topicLabel.en}): ${question.prompt.en}`,
        payload: question,
      });
      await refreshData(studentProfileId);
      return question;
    },
    [language, refreshData, studentProfileId]
  );

  const updateLocalQuestion = useCallback(
    async (questionId: string, input: QuestionMutationInput) => {
      const question = await quizService.updateLocalQuestion(questionId, input);
      await progressService.logActivity({
        actorRole: 'teacher',
        actorName: roleService.getProfileForRole('teacher', language).name,
        category: 'quiz',
        description: {
          en: `Updated question in ${question.topicLabel.en}: ${question.prompt.en}`,
          kn: `${question.topicLabel.kn} ವಿಷಯದ ಪ್ರಶ್ನೆ ನವೀಕರಿಸಲಾಗಿದೆ`,
          hi: `${question.topicLabel.hi} का प्रश्न अपडेट किया गया`,
        },
      });
      await syncService.enqueueLocalMutation({
        entityType: 'question',
        entityId: question.id,
        action: 'update',
        summary: `Updated question (${question.topicLabel.en}): ${question.prompt.en}`,
        payload: question,
      });
      await refreshData(studentProfileId);
      return question;
    },
    [language, refreshData, studentProfileId]
  );

  const removeLocalQuestion = useCallback(
    async (questionId: string) => {
      const existing = allQuestions.find((q) => q.id === questionId);
      const isSampleOverride = quizService.isSampleQuestionId(questionId);
      await quizService.deleteLocalQuestion(questionId);
      if (existing) {
        await progressService.logActivity({
          actorRole: 'teacher',
          actorName: roleService.getProfileForRole('teacher', language).name,
          category: 'quiz',
          description: {
            en: `${isSampleOverride ? 'Reverted local question edit' : 'Deleted question'} (${existing.topicLabel.en})`,
            kn: `${isSampleOverride ? 'ಪ್ರಶ್ನೆಯ ಸ್ಥಳೀಯ ಬದಲಾವಣೆ ರದ್ದುಗೊಳಿಸಲಾಗಿದೆ' : 'ಪ್ರಶ್ನೆ ಅಳಿಸಲಾಗಿದೆ'} (${existing.topicLabel.kn})`,
            hi: `${isSampleOverride ? 'प्रश्न का स्थानीय बदलाव हटाया गया' : 'प्रश्न हटाया गया'} (${existing.topicLabel.hi})`,
          },
        });
        await syncService.enqueueLocalMutation({
          entityType: 'question',
          entityId: questionId,
          action: 'delete',
          summary: `${isSampleOverride ? 'Reverted question edit' : 'Deleted question'}: ${existing.prompt.en}`,
        });
      }
      await refreshData(studentProfileId);
    },
    [allQuestions, language, refreshData, studentProfileId]
  );

  const createLearningPacket = useCallback(
    async (title: string, subjectId: SubjectId, lessonIds: string[]) => {
      const selected = lessons.filter((l) => lessonIds.includes(l.id));
      const packet = await packetService.createLocalPacket(title, subjectId, selected);
      await syncService.enqueueLocalMutation({
        entityType: 'packet',
        entityId: packet.id,
        action: 'create',
        summary: `Packaged learning bundle: ${packet.title} (${packet.lessonIds.length} lessons)`,
        payload: packet,
      });
      await refreshData(studentProfileId);
    },
    [lessons, refreshData, studentProfileId]
  );

  const exportPacketJson = useCallback(
    async (packet: LearningPacket): Promise<ExportPacketFileResult> => {
      return packetService.exportVerifiedPacketFile(packet, lessons, quizzes, allQuestions, {
        senderLabel: profile.name,
        includeAdaptiveQuestions: true,
      });
    },
    [allQuestions, lessons, profile.name, quizzes]
  );

  const inspectPacketFile = useCallback(async (file: File): Promise<PacketInspectionResult> => {
    return packetService.inspectPacketFile(file);
  }, []);

  const importVerifiedPacket = useCallback(
    async (
      preview: PacketImportPreview,
      options?: ImportPacketOptions
    ): Promise<PacketImportResult> => {
      const result = await packetService.importVerifiedPacket(preview, {
        ...options,
        actorRole: role,
        actorName: profile.name,
      });
      if (result.imported) {
        await refreshData(studentProfileId);
      }
      return result;
    },
    [profile.name, refreshData, role, studentProfileId]
  );

  const resetLocalStorage = useCallback(async () => {
    await storageService.resetUserLearningData();
    await roleService.saveRolePreference(role);
    await roleService.saveLanguagePreference(language);
    await roleService.saveActiveStudentId(studentProfileId);
    setActiveAdaptiveQuiz(null);
    setActiveQuizId(null);
    setLastSyncResult(null);
    await refreshData(studentProfileId);
  }, [language, refreshData, role, studentProfileId]);

  return (
    <PathweaveContext.Provider
      value={{
        ready,
        role,
        language,
        messages,
        profile,
        activeStudentId: studentProfileId,
        studentTab,
        teacherTab,
        selectedSubjectFilter,
        activeLessonId,
        activeQuizId,
        activeAdaptiveQuiz,
        subjects,
        lessons,
        quizzes,
        allQuestions,
        progressRecords,
        allProgressRecords,
        topicProgress,
        quizAttempts,
        allQuizAttempts,
        adaptiveRecommendations,
        topicAnalyses,
        teacherAdaptiveOverview,
        downloadedMaterials,
        downloadedLessons,
        studentsRoster,
        learningPackets,
        syncQueue,
        lastSyncResult,
        recentActivity,
        network,
        offlineTestMode,
        diagnostics,
        swStatus: swManager.status,
        applySwUpdate: swManager.applyUpdate,
        dismissSwUpdate: swManager.dismissUpdate,
        pwaInstall,
        setStudentTab,
        setTeacherTab,
        selectedTeacherStudentId,
        openStudentProfile,
        closeStudentProfile,
        setSelectedSubjectFilter,
        openLessonReader,
        closeLessonReader,
        openQuizRunner,
        startAdaptivePractice,
        openPrerequisiteLesson,
        closeQuizRunner,
        switchRole,
        switchActiveStudent,
        changeLanguage,
        setOfflineTestMode,
        toggleDownloadLesson,
        markLessonCompleted,
        submitQuiz,
        attemptSync,
        addLocalStudent,
        removeLocalStudent,
        authUser,
        authStatus,
        authModalOpen,
        authModalMode,
        openAuthModal,
        closeAuthModal,
        loginWithCredentials,
        registerAccount,
        linkAccountContact,
        setupInitialTeacher,
        recoverTeacherCredentials,
        logoutAccount,
        managedStudents,
        managedStudentsLoading,
        managedStudentsError,
        refreshManagedStudents,
        provisionStudentAccount,
        resetManagedStudentPin,
        setManagedStudentActive,
        createLocalLesson,
        updateLocalLesson,
        removeLocalLesson,
        createLocalQuestion,
        updateLocalQuestion,
        removeLocalQuestion,
        createLearningPacket,
        exportPacketJson,
        inspectPacketFile,
        importVerifiedPacket,
        resetLocalStorage,
      }}
    >
      {children}
    </PathweaveContext.Provider>
  );
};

export function usePathweave(): PathweaveContextValue {
  const ctx = useContext(PathweaveContext);
  if (!ctx) {
    throw new Error('usePathweave must be used within PathweaveProvider');
  }
  return ctx;
}
