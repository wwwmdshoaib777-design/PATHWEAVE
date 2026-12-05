export const MAX_SYNC_BATCH_SIZE = 50;
export const MAX_SYNC_BODY_BYTES = 256 * 1024; // 256 KB per batch request

export type SupportedSyncEntityType =
  | 'quiz_attempt'
  | 'progress'
  | 'topic_progress'
  | 'adaptive_recommendation';

export type SyncSubjectId = 'math' | 'science';
export type SyncDifficulty = 'Easy' | 'Medium' | 'Hard';
export type SyncAction = 'create' | 'update' | 'delete';

export interface LocalizedTextPayload {
  en: string;
  kn: string;
  hi: string;
}

export interface ValidatedTopicResultItem {
  questionId?: string;
  topicKey: string;
  topicLabel: LocalizedTextPayload;
  difficulty?: SyncDifficulty;
  correct: boolean;
}

export interface ValidatedQuizAttemptEvent {
  eventId: string;
  entityType: 'quiz_attempt';
  entityId: string;
  action: 'create';
  clientCreatedAt: string;
  payload: {
    id: string;
    quizId: string;
    subjectId: SyncSubjectId;
    score: number;
    totalQuestions: number;
    percentage: number;
    answers: Record<string, number>;
    topicResults: ValidatedTopicResultItem[];
    submittedAt: string;
    mode: 'standard_quiz' | 'adaptive_practice';
    targetDifficulty: SyncDifficulty | null;
  };
}

export interface ValidatedLessonProgressEvent {
  eventId: string;
  entityType: 'progress';
  entityId: string;
  action: 'create' | 'update';
  clientCreatedAt: string;
  payload: {
    lessonId: string;
    status: 'not_started' | 'in_progress' | 'completed';
    completionPercent: number;
    lastViewedAt: string;
    completedAt: string | null;
  };
}

export interface ValidatedTopicProgressEvent {
  eventId: string;
  entityType: 'topic_progress';
  entityId: string;
  action: 'create' | 'update';
  clientCreatedAt: string;
  payload: {
    topicKey: string;
    subjectId: SyncSubjectId;
    topicLabel: LocalizedTextPayload;
    attemptsCount: number;
    questionsAnswered: number;
    correctCount: number;
    accuracyPercent: number;
    lastPracticedAt: string;
  };
}

export interface ValidatedAdaptiveRecommendationEvent {
  eventId: string;
  entityType: 'adaptive_recommendation';
  entityId: string;
  action: 'create' | 'update';
  clientCreatedAt: string;
  payload: {
    topicKey: string;
    subjectId: SyncSubjectId;
    topicLabel: LocalizedTextPayload;
    recommendedDifficulty: SyncDifficulty;
    previousDifficulty: SyncDifficulty;
    isWeakTopic: boolean;
    meetsMinimumQuestionThreshold: boolean;
    needsPrerequisiteRevision: boolean;
    recentAccuracyPercent: number;
    cumulativeAccuracyPercent: number;
    attemptCount: number;
    questionsAttempted: number;
    ruleApplied: string;
    recommendationData: Record<string, unknown>;
    generatedAt: string;
  };
}

export type ValidatedSyncEvent =
  | ValidatedQuizAttemptEvent
  | ValidatedLessonProgressEvent
  | ValidatedTopicProgressEvent
  | ValidatedAdaptiveRecommendationEvent;

export type SyncEventValidationResult =
  | { ok: true; event: ValidatedSyncEvent }
  | { ok: false; eventId: string | null; reason: string };

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,160}$/;
const VALID_SUBJECTS = new Set<string>(['math', 'science']);
const VALID_DIFFICULTIES = new Set<string>(['Easy', 'Medium', 'Hard']);
const VALID_PROGRESS_STATUSES = new Set<string>(['not_started', 'in_progress', 'completed']);
const VALID_ADAPTIVE_RULES = new Set<string>([
  'insufficient_evidence_hold',
  'low_accuracy_easier_and_prerequisite',
  'repeated_mistakes_revise',
  'moderate_accuracy_medium',
  'first_high_score_confirm_consistency',
  'consistent_mastery_increase_difficulty',
  'sustained_hard_mastery',
]);

const MAX_QUESTIONS_PER_ATTEMPT = 200;
const MAX_OPTION_INDEX = 20;
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000; // 24h tolerance for offline device clock drift
const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNonEmptyId(value: unknown, maxLength = 128): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength || !SAFE_ID_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseIsoTimestamp(value: unknown, nowMs = Date.now()): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length < 10 || trimmed.length > 64) {
    return null;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return null;
  }
  if (parsedMs < MIN_VALID_EPOCH_MS || parsedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return null;
  }
  return new Date(parsedMs).toISOString();
}

function parseIntInRange(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function parseLocalizedText(value: unknown, maxFieldLength = 240): LocalizedTextPayload | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const en = typeof value.en === 'string' ? value.en.trim() : '';
  const kn = typeof value.kn === 'string' ? value.kn.trim() : '';
  const hi = typeof value.hi === 'string' ? value.hi.trim() : '';
  if (!en && !kn && !hi) {
    return null;
  }
  if (en.length > maxFieldLength || kn.length > maxFieldLength || hi.length > maxFieldLength) {
    return null;
  }
  return {
    en: en || kn || hi,
    kn: kn || en || hi,
    hi: hi || en || kn,
  };
}

function parseOptionalStudentOwnership(
  payload: Record<string, unknown>,
  verifiedStudentId: string
): string | null {
  if (payload.studentId === undefined) {
    return null;
  }
  if (typeof payload.studentId !== 'string' || payload.studentId.trim() !== verifiedStudentId) {
    return 'Event belongs to a different student account.';
  }
  return null;
}

function validateQuizAttempt(
  eventId: string,
  entityId: string,
  action: unknown,
  clientCreatedAt: string,
  payload: Record<string, unknown>,
  nowMs: number
): SyncEventValidationResult {
  if (action !== 'create') {
    return { ok: false, eventId, reason: 'Quiz attempt events must use action "create".' };
  }

  const id = parseNonEmptyId(payload.id, 128);
  if (!id || id !== entityId) {
    return { ok: false, eventId, reason: 'Quiz attempt payload id must match entityId.' };
  }

  const quizId = parseNonEmptyId(payload.quizId, 128);
  if (!quizId) {
    return { ok: false, eventId, reason: 'Invalid quizId in quiz attempt payload.' };
  }

  if (typeof payload.subjectId !== 'string' || !VALID_SUBJECTS.has(payload.subjectId)) {
    return { ok: false, eventId, reason: 'Invalid subjectId in quiz attempt payload.' };
  }
  const subjectId = payload.subjectId as SyncSubjectId;

  const totalQuestions = parseIntInRange(payload.totalQuestions, 1, MAX_QUESTIONS_PER_ATTEMPT);
  if (totalQuestions === null) {
    return { ok: false, eventId, reason: 'Invalid totalQuestions in quiz attempt payload.' };
  }

  const score = parseIntInRange(payload.score, 0, totalQuestions);
  if (score === null) {
    return { ok: false, eventId, reason: 'Invalid score in quiz attempt payload.' };
  }

  const expectedPercentage = Math.round((score / totalQuestions) * 100);
  const percentage = parseIntInRange(payload.percentage, 0, 100);
  if (percentage === null || Math.abs(percentage - expectedPercentage) > 1) {
    return { ok: false, eventId, reason: 'Quiz attempt percentage does not match score.' };
  }

  if (!isPlainObject(payload.answers)) {
    return { ok: false, eventId, reason: 'Quiz attempt answers must be an object.' };
  }
  const answerEntries = Object.entries(payload.answers);
  if (answerEntries.length > MAX_QUESTIONS_PER_ATTEMPT) {
    return { ok: false, eventId, reason: 'Too many answers in quiz attempt payload.' };
  }
  const cleanAnswers: Record<string, number> = {};
  for (const [qId, selectedIndex] of answerEntries) {
    const cleanQId = parseNonEmptyId(qId, 128);
    const cleanIdx = parseIntInRange(selectedIndex, 0, MAX_OPTION_INDEX);
    if (!cleanQId || cleanIdx === null) {
      return { ok: false, eventId, reason: 'Invalid answer entry in quiz attempt payload.' };
    }
    cleanAnswers[cleanQId] = cleanIdx;
  }

  if (!Array.isArray(payload.topicResults) || payload.topicResults.length > MAX_QUESTIONS_PER_ATTEMPT) {
    return { ok: false, eventId, reason: 'Invalid topicResults array in quiz attempt payload.' };
  }
  const cleanTopicResults: ValidatedTopicResultItem[] = [];
  for (const rawItem of payload.topicResults) {
    if (!isPlainObject(rawItem) || typeof rawItem.correct !== 'boolean') {
      return { ok: false, eventId, reason: 'Invalid topicResults entry in quiz attempt payload.' };
    }
    const topicKey = parseNonEmptyId(rawItem.topicKey, 128);
    const topicLabel = parseLocalizedText(rawItem.topicLabel, 200);
    if (!topicKey || !topicLabel) {
      return { ok: false, eventId, reason: 'Invalid topicKey or topicLabel in topicResults.' };
    }
    let questionId: string | undefined;
    if (rawItem.questionId !== undefined) {
      const parsedQId = parseNonEmptyId(rawItem.questionId, 128);
      if (!parsedQId) {
        return { ok: false, eventId, reason: 'Invalid questionId in topicResults.' };
      }
      questionId = parsedQId;
    }
    let difficulty: SyncDifficulty | undefined;
    if (rawItem.difficulty !== undefined) {
      if (typeof rawItem.difficulty !== 'string' || !VALID_DIFFICULTIES.has(rawItem.difficulty)) {
        return { ok: false, eventId, reason: 'Invalid difficulty in topicResults.' };
      }
      difficulty = rawItem.difficulty as SyncDifficulty;
    }
    cleanTopicResults.push({
      ...(questionId ? { questionId } : {}),
      topicKey,
      topicLabel,
      ...(difficulty ? { difficulty } : {}),
      correct: rawItem.correct,
    });
  }

  if (cleanTopicResults.length > 0 && cleanTopicResults.length === totalQuestions) {
    const countedCorrect = cleanTopicResults.filter((item) => item.correct).length;
    if (countedCorrect !== score) {
      return {
        ok: false,
        eventId,
        reason: 'Quiz attempt score does not match topicResults correctness count.',
      };
    }
  }

  const submittedAt = parseIsoTimestamp(payload.submittedAt, nowMs);
  if (!submittedAt) {
    return { ok: false, eventId, reason: 'Invalid submittedAt timestamp in quiz attempt.' };
  }

  let mode: 'standard_quiz' | 'adaptive_practice' = 'standard_quiz';
  if (payload.mode !== undefined) {
    if (payload.mode !== 'standard_quiz' && payload.mode !== 'adaptive_practice') {
      return { ok: false, eventId, reason: 'Invalid mode in quiz attempt payload.' };
    }
    mode = payload.mode;
  }

  let targetDifficulty: SyncDifficulty | null = null;
  if (payload.targetDifficulty !== undefined && payload.targetDifficulty !== null) {
    if (
      typeof payload.targetDifficulty !== 'string' ||
      !VALID_DIFFICULTIES.has(payload.targetDifficulty)
    ) {
      return { ok: false, eventId, reason: 'Invalid targetDifficulty in quiz attempt payload.' };
    }
    targetDifficulty = payload.targetDifficulty as SyncDifficulty;
  }

  return {
    ok: true,
    event: {
      eventId,
      entityType: 'quiz_attempt',
      entityId,
      action: 'create',
      clientCreatedAt,
      payload: {
        id,
        quizId,
        subjectId,
        score,
        totalQuestions,
        percentage: expectedPercentage,
        answers: cleanAnswers,
        topicResults: cleanTopicResults,
        submittedAt,
        mode,
        targetDifficulty,
      },
    },
  };
}

function validateLessonProgress(
  eventId: string,
  entityId: string,
  action: unknown,
  clientCreatedAt: string,
  payload: Record<string, unknown>,
  nowMs: number
): SyncEventValidationResult {
  if (action !== 'create' && action !== 'update') {
    return { ok: false, eventId, reason: 'Lesson progress events must use create or update.' };
  }

  const lessonId = parseNonEmptyId(payload.lessonId, 128);
  if (!lessonId || lessonId !== entityId) {
    return { ok: false, eventId, reason: 'Lesson progress lessonId must match entityId.' };
  }

  if (typeof payload.status !== 'string' || !VALID_PROGRESS_STATUSES.has(payload.status)) {
    return { ok: false, eventId, reason: 'Invalid lesson progress status.' };
  }
  const status = payload.status as 'not_started' | 'in_progress' | 'completed';

  const completionPercent = parseIntInRange(payload.completionPercent, 0, 100);
  if (completionPercent === null) {
    return { ok: false, eventId, reason: 'Invalid completionPercent in lesson progress.' };
  }
  if (status === 'completed' && completionPercent !== 100) {
    return { ok: false, eventId, reason: 'Completed lesson progress must have 100% completion.' };
  }

  const lastViewedAt = parseIsoTimestamp(payload.lastViewedAt, nowMs);
  if (!lastViewedAt) {
    return { ok: false, eventId, reason: 'Invalid lastViewedAt timestamp in lesson progress.' };
  }

  let completedAt: string | null = null;
  if (payload.completedAt !== undefined && payload.completedAt !== null) {
    const parsedCompleted = parseIsoTimestamp(payload.completedAt, nowMs);
    if (!parsedCompleted) {
      return { ok: false, eventId, reason: 'Invalid completedAt timestamp in lesson progress.' };
    }
    completedAt = parsedCompleted;
  } else if (status === 'completed') {
    completedAt = lastViewedAt;
  }

  return {
    ok: true,
    event: {
      eventId,
      entityType: 'progress',
      entityId,
      action,
      clientCreatedAt,
      payload: {
        lessonId,
        status,
        completionPercent,
        lastViewedAt,
        completedAt,
      },
    },
  };
}

function validateTopicProgress(
  eventId: string,
  entityId: string,
  action: unknown,
  clientCreatedAt: string,
  payload: Record<string, unknown>,
  nowMs: number
): SyncEventValidationResult {
  if (action !== 'create' && action !== 'update') {
    return { ok: false, eventId, reason: 'Topic progress events must use create or update.' };
  }

  const topicKey = parseNonEmptyId(payload.topicKey, 128);
  if (!topicKey) {
    return { ok: false, eventId, reason: 'Invalid topicKey in topic progress payload.' };
  }

  if (typeof payload.subjectId !== 'string' || !VALID_SUBJECTS.has(payload.subjectId)) {
    return { ok: false, eventId, reason: 'Invalid subjectId in topic progress payload.' };
  }
  const subjectId = payload.subjectId as SyncSubjectId;

  const topicLabel = parseLocalizedText(payload.topicLabel, 200);
  if (!topicLabel) {
    return { ok: false, eventId, reason: 'Invalid topicLabel in topic progress payload.' };
  }

  const attemptsCount = parseIntInRange(payload.attemptsCount, 0, 100000);
  const questionsAnswered = parseIntInRange(payload.questionsAnswered, 0, 1000000);
  if (attemptsCount === null || questionsAnswered === null) {
    return { ok: false, eventId, reason: 'Invalid counts in topic progress payload.' };
  }

  const correctCount = parseIntInRange(payload.correctCount, 0, questionsAnswered);
  if (correctCount === null) {
    return { ok: false, eventId, reason: 'Invalid correctCount in topic progress payload.' };
  }

  const expectedAccuracy =
    questionsAnswered > 0 ? Math.round((correctCount / questionsAnswered) * 100) : 0;
  const accuracyPercent = parseIntInRange(payload.accuracyPercent, 0, 100);
  if (accuracyPercent === null || Math.abs(accuracyPercent - expectedAccuracy) > 1) {
    return { ok: false, eventId, reason: 'Topic progress accuracyPercent does not match counts.' };
  }

  const lastPracticedAt = parseIsoTimestamp(payload.lastPracticedAt, nowMs);
  if (!lastPracticedAt) {
    return { ok: false, eventId, reason: 'Invalid lastPracticedAt timestamp in topic progress.' };
  }

  return {
    ok: true,
    event: {
      eventId,
      entityType: 'topic_progress',
      entityId,
      action,
      clientCreatedAt,
      payload: {
        topicKey,
        subjectId,
        topicLabel,
        attemptsCount,
        questionsAnswered,
        correctCount,
        accuracyPercent: expectedAccuracy,
        lastPracticedAt,
      },
    },
  };
}

function validateAdaptiveRecommendation(
  eventId: string,
  entityId: string,
  action: unknown,
  clientCreatedAt: string,
  payload: Record<string, unknown>,
  nowMs: number
): SyncEventValidationResult {
  if (action !== 'create' && action !== 'update') {
    return {
      ok: false,
      eventId,
      reason: 'Adaptive recommendation events must use create or update.',
    };
  }

  const topicKey = parseNonEmptyId(payload.topicKey, 128);
  if (!topicKey) {
    return { ok: false, eventId, reason: 'Invalid topicKey in adaptive recommendation.' };
  }

  if (typeof payload.subjectId !== 'string' || !VALID_SUBJECTS.has(payload.subjectId)) {
    return { ok: false, eventId, reason: 'Invalid subjectId in adaptive recommendation.' };
  }
  const subjectId = payload.subjectId as SyncSubjectId;

  const topicLabel = parseLocalizedText(payload.topicLabel, 200);
  if (!topicLabel) {
    return { ok: false, eventId, reason: 'Invalid topicLabel in adaptive recommendation.' };
  }

  if (
    typeof payload.recommendedDifficulty !== 'string' ||
    !VALID_DIFFICULTIES.has(payload.recommendedDifficulty) ||
    typeof payload.previousDifficulty !== 'string' ||
    !VALID_DIFFICULTIES.has(payload.previousDifficulty)
  ) {
    return { ok: false, eventId, reason: 'Invalid difficulty in adaptive recommendation.' };
  }

  if (
    typeof payload.isWeakTopic !== 'boolean' ||
    typeof payload.meetsMinimumQuestionThreshold !== 'boolean' ||
    typeof payload.needsPrerequisiteRevision !== 'boolean'
  ) {
    return { ok: false, eventId, reason: 'Invalid boolean flags in adaptive recommendation.' };
  }

  const recentAccuracyPercent = parseIntInRange(payload.recentAccuracyPercent, 0, 100);
  const cumulativeAccuracyPercent = parseIntInRange(payload.cumulativeAccuracyPercent, 0, 100);
  const attemptCount = parseIntInRange(payload.attemptCount, 0, 100000);
  const questionsAttempted = parseIntInRange(payload.questionsAttempted, 0, 1000000);
  if (
    recentAccuracyPercent === null ||
    cumulativeAccuracyPercent === null ||
    attemptCount === null ||
    questionsAttempted === null
  ) {
    return { ok: false, eventId, reason: 'Invalid numeric fields in adaptive recommendation.' };
  }

  if (typeof payload.ruleApplied !== 'string' || !VALID_ADAPTIVE_RULES.has(payload.ruleApplied)) {
    return { ok: false, eventId, reason: 'Invalid ruleApplied in adaptive recommendation.' };
  }

  const generatedAt = parseIsoTimestamp(payload.generatedAt, nowMs);
  if (!generatedAt) {
    return { ok: false, eventId, reason: 'Invalid generatedAt in adaptive recommendation.' };
  }

  const difficultyProgression = Array.isArray(payload.difficultyProgression)
    ? payload.difficultyProgression
        .filter((d): d is SyncDifficulty => typeof d === 'string' && VALID_DIFFICULTIES.has(d))
        .slice(-50)
    : [];

  const suggestedQuestionIds = Array.isArray(payload.suggestedQuestionIds)
    ? payload.suggestedQuestionIds
        .map((id) => parseNonEmptyId(id, 128))
        .filter((id): id is string => id !== null)
        .slice(0, 50)
    : [];

  const prerequisiteLessonId =
    payload.prerequisiteLessonId !== undefined
      ? parseNonEmptyId(payload.prerequisiteLessonId, 128)
      : null;
  const prerequisiteTopicKey =
    payload.prerequisiteTopicKey !== undefined
      ? parseNonEmptyId(payload.prerequisiteTopicKey, 128)
      : null;

  const explanation = parseLocalizedText(payload.explanation, 600);

  return {
    ok: true,
    event: {
      eventId,
      entityType: 'adaptive_recommendation',
      entityId,
      action,
      clientCreatedAt,
      payload: {
        topicKey,
        subjectId,
        topicLabel,
        recommendedDifficulty: payload.recommendedDifficulty as SyncDifficulty,
        previousDifficulty: payload.previousDifficulty as SyncDifficulty,
        isWeakTopic: payload.isWeakTopic,
        meetsMinimumQuestionThreshold: payload.meetsMinimumQuestionThreshold,
        needsPrerequisiteRevision: payload.needsPrerequisiteRevision,
        recentAccuracyPercent,
        cumulativeAccuracyPercent,
        attemptCount,
        questionsAttempted,
        ruleApplied: payload.ruleApplied,
        recommendationData: {
          difficultyProgression,
          suggestedQuestionIds,
          ...(prerequisiteLessonId ? { prerequisiteLessonId } : {}),
          ...(prerequisiteTopicKey ? { prerequisiteTopicKey } : {}),
          ...(explanation ? { explanation } : {}),
        },
        generatedAt,
      },
    },
  };
}

export function validateStudentSyncEvent(
  rawEvent: unknown,
  verifiedStudentId: string,
  nowMs = Date.now()
): SyncEventValidationResult {
  if (!isPlainObject(rawEvent)) {
    return { ok: false, eventId: null, reason: 'Event entry must be a JSON object.' };
  }

  const eventId = parseNonEmptyId(rawEvent.id, 128);
  if (!eventId) {
    return { ok: false, eventId: null, reason: 'Event id is missing or invalid.' };
  }

  const entityId = parseNonEmptyId(rawEvent.entityId, 160);
  if (!entityId) {
    return { ok: false, eventId, reason: 'Event entityId is missing or invalid.' };
  }

  const clientCreatedAt = parseIsoTimestamp(rawEvent.createdAt, nowMs);
  if (!clientCreatedAt) {
    return { ok: false, eventId, reason: 'Event createdAt timestamp is missing or invalid.' };
  }

  if (!isPlainObject(rawEvent.payload)) {
    return { ok: false, eventId, reason: 'Event payload must be a JSON object.' };
  }

  const ownershipError = parseOptionalStudentOwnership(rawEvent.payload, verifiedStudentId);
  if (ownershipError) {
    return { ok: false, eventId, reason: ownershipError };
  }

  switch (rawEvent.entityType) {
    case 'quiz_attempt':
      return validateQuizAttempt(
        eventId,
        entityId,
        rawEvent.action,
        clientCreatedAt,
        rawEvent.payload,
        nowMs
      );
    case 'progress':
      return validateLessonProgress(
        eventId,
        entityId,
        rawEvent.action,
        clientCreatedAt,
        rawEvent.payload,
        nowMs
      );
    case 'topic_progress':
      return validateTopicProgress(
        eventId,
        entityId,
        rawEvent.action,
        clientCreatedAt,
        rawEvent.payload,
        nowMs
      );
    case 'adaptive_recommendation':
      return validateAdaptiveRecommendation(
        eventId,
        entityId,
        rawEvent.action,
        clientCreatedAt,
        rawEvent.payload,
        nowMs
      );
    default:
      return {
        ok: false,
        eventId,
        reason: 'Unsupported event type for student learning synchronization.',
      };
  }
}
