import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  ActivityRecord,
  AdaptiveRecommendationRecord,
  DownloadedLessonRecord,
  DownloadedMaterialRecord,
  LanguageCode,
  LearningPacket,
  Lesson,
  LessonProgressRecord,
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
import { CreateStudentInput, roleService } from '../modules/auth/roleService';
import {
  CreateLocalLessonInput,
  lessonService,
  UpdateLocalLessonInput,
} from '../modules/curriculum/lessonService';
import { NetworkStatusState, useNetworkStatus } from '../modules/network/useNetworkStatus';
import { packetService } from '../modules/packets/packetService';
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
  createLocalLesson: (input: CreateLocalLessonInput) => Promise<Lesson>;
  updateLocalLesson: (lessonId: string, input: UpdateLocalLessonInput) => Promise<Lesson>;
  removeLocalLesson: (lessonId: string) => Promise<void>;
  createLocalQuestion: (input: QuestionMutationInput) => Promise<StoredQuizQuestion>;
  updateLocalQuestion: (questionId: string, input: QuestionMutationInput) => Promise<StoredQuizQuestion>;
  removeLocalQuestion: (questionId: string) => Promise<void>;
  createLearningPacket: (title: string, subjectId: SubjectId, lessonIds: string[]) => Promise<void>;
  exportPacketJson: (packet: LearningPacket) => void;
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

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      const prefs = await roleService.getSavedPreferences();
      if (cancelled) return;

      await roleService.ensureProfilesSeeded();
      const activeProfile = await roleService.getActiveStudentProfile(
        prefs.activeStudentId,
        prefs.language
      );
      await lessonService.ensureSubjectsSeeded();
      await quizService.ensureQuizzesSeeded();

      if (cancelled) return;
      setRole(prefs.role);
      setLanguage(prefs.language);
      setOfflineTestModeState(prefs.offlineTestMode);
      setStudentProfile(activeProfile);

      await refreshData(activeProfile.id);

      if (!cancelled) {
        setReady(true);
      }
    }

    bootstrap();

    return () => {
      cancelled = true;
    };
  }, [refreshData]);

  const fallbackStudentProfile = roleService.getProfileForRole('student', language);
  const activeStudentProfile = studentProfile
    ? { ...studentProfile, preferredLanguage: language }
    : fallbackStudentProfile;
  const profile =
    role === 'student' ? activeStudentProfile : roleService.getProfileForRole('teacher', language);
  const studentProfileId = activeStudentProfile.id;
  const messages = TRANSLATIONS[language];

  const teacherAdaptiveOverview = useMemo(
    () => buildTeacherAdaptiveOverview(studentsRoster, allQuizAttempts, allQuestions),
    [allQuestions, allQuizAttempts, studentsRoster]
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

  const switchRole = useCallback(async (nextRole: UserRole) => {
    setRole(nextRole);
    setActiveLessonId(null);
    setActiveQuizId(null);
    setActiveAdaptiveQuiz(null);
    setSelectedTeacherStudentId(null);
    await roleService.saveRolePreference(nextRole);
  }, []);

  const switchActiveStudent = useCallback(
    async (nextStudentId: string) => {
      await roleService.saveActiveStudentId(nextStudentId);
      const nextProfile = await roleService.getActiveStudentProfile(nextStudentId, language);
      setStudentProfile(nextProfile);
      setActiveLessonId(null);
      setActiveQuizId(null);
      setActiveAdaptiveQuiz(null);
      await refreshData(nextProfile.id);
    },
    [language, refreshData]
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
    await refreshData(studentProfileId);
    return summary;
  }, [network, offlineTestMode, refreshData, studentProfileId]);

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
    (packet: LearningPacket) => {
      packetService.exportPacketManifestAsJson(packet, lessons);
    },
    [lessons]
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
        createLocalLesson,
        updateLocalLesson,
        removeLocalLesson,
        createLocalQuestion,
        updateLocalQuestion,
        removeLocalQuestion,
        createLearningPacket,
        exportPacketJson,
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
