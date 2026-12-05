import {
  DifficultyLevel,
  LanguageCode,
  LearningPacket,
  Lesson,
  LessonSection,
  LocalizedText,
  Quiz,
  QuizQuestion,
  StoredQuizQuestion,
  SubjectId,
} from '../../types/domain';
import {
  canonicalizeJson,
  computeCanonicalSha256,
  isValidSha256Hex,
  PacketCryptoUnavailableError,
  verifyCanonicalSha256,
} from './packetCrypto';

export const PACKET_SCHEMA_V2 = 'pathweave.learning-packet.v2' as const;
export const PACKET_SCHEMA_V1 = 'pathweave.learning-packet.v1' as const;

export const MAX_PACKET_BYTES = 5 * 1024 * 1024; // 5 MB hard cap
export const MAX_LESSONS_PER_PACKET = 100;
export const MAX_SECTIONS_PER_LESSON = 40;
export const MAX_QUIZZES_PER_PACKET = 50;
export const MAX_QUESTIONS_PER_PACKET = 500;
export const MAX_OPTIONS_PER_QUESTION = 10;

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,160}$/;
const SAFE_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;
const VALID_SUBJECTS = new Set<string>(['math', 'science']);
const VALID_LANGUAGES = new Set<string>(['en', 'kn', 'hi']);
const VALID_DIFFICULTIES = new Set<string>(['Easy', 'Medium', 'Hard']);
const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_FUTURE_SKEW_MS = 30 * 24 * 60 * 60 * 1000; // generous 30-day offline clock skew for static curriculum packets

const FORBIDDEN_SENSITIVE_KEYS = new Set<string>([
  'users',
  'sessions',
  'password',
  'passwordHash',
  'password_hash',
  'pin',
  'temporaryPin',
  'token',
  'tokenHash',
  'token_hash',
  'sessionToken',
  'pw_session',
  'bootstrapCode',
  'TEACHER_BOOTSTRAP_CODE',
  'DATABASE_POSTGRES_URL',
  'quizAttempts',
  'progress',
  'topicProgress',
  'adaptiveRecommendations',
  'syncQueue',
  'studentProfiles',
  'students',
]);

export interface LearningPacketCore {
  id: string;
  title: string;
  subjectId: SubjectId;
  lessonIds: string[];
  quizIds: string[];
  questionCount: number;
  version: string;
  totalSizeKB: number;
  createdAt: string;
}

export interface LearningPacketPayloadV2 {
  packet: LearningPacketCore;
  lessons: Lesson[];
  quizzes: Quiz[];
  quizQuestions: StoredQuizQuestion[];
}

export interface VerifiedLearningPacketV2 {
  schema: typeof PACKET_SCHEMA_V2;
  exportedAt: string;
  senderLabel?: string;
  summary: {
    lessonCount: number;
    quizCount: number;
    questionCount: number;
    totalSizeKB: number;
  };
  integrity: {
    algorithm: 'SHA-256';
    digest: string;
  };
  payload: LearningPacketPayloadV2;
}

export interface NormalizedPacketBundle {
  schemaVersion: 'v2' | 'v1';
  exportedAt: string;
  senderLabel?: string;
  rawSizeBytes: number;
  integrityStatus: 'verified_sha256' | 'legacy_v1_unhashed';
  declaredSha256: string | null;
  computedSha256: string;
  payload: LearningPacketPayloadV2;
}

export type PacketValidationErrorCode =
  | 'OVERSIZED'
  | 'INVALID_JSON'
  | 'UNSUPPORTED_SCHEMA'
  | 'SENSITIVE_DATA_REJECTED'
  | 'INVALID_STRUCTURE'
  | 'CRYPTO_UNAVAILABLE'
  | 'INTEGRITY_MISMATCH';

export type PacketValidationResult =
  | { ok: true; bundle: NormalizedPacketBundle }
  | { ok: false; code: PacketValidationErrorCode; error: string };

export interface LessonConflictEntry {
  id: string;
  title: string;
  existingOrigin: 'sample' | 'local';
  existingUpdatedAt?: string;
  incomingUpdatedAt?: string;
}

export interface QuizConflictEntry {
  id: string;
  title: string;
  existingOrigin: 'sample' | 'local';
}

export interface QuestionConflictEntry {
  id: string;
  topicKey: string;
  existingOrigin: 'sample' | 'local';
}

export interface PacketConflictReport {
  isDuplicatePacket: boolean;
  duplicateReason: string | null;
  hasSamePacketIdDifferentContent: boolean;
  existingPacketId: string | null;
  newLessonIds: string[];
  identicalLessonIds: string[];
  conflictingLessons: LessonConflictEntry[];
  newQuizIds: string[];
  identicalQuizIds: string[];
  conflictingQuizzes: QuizConflictEntry[];
  newQuestionIds: string[];
  identicalQuestionIds: string[];
  conflictingQuestions: QuestionConflictEntry[];
  requiresOverwriteConfirmation: boolean;
}

export interface ExistingLocalCatalog {
  packets: LearningPacket[];
  lessons: Lesson[];
  quizzes: Quiz[];
  quizQuestions: StoredQuizQuestion[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseSafeId(value: unknown, maxLength = 160): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength || !SAFE_ID_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseTrimmedString(value: unknown, minLen: number, maxLen: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    return null;
  }
  return trimmed;
}

function parseIsoTimestamp(value: unknown, nowMs: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length < 10 || trimmed.length > 64) {
    return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < MIN_VALID_EPOCH_MS || ms > nowMs + MAX_FUTURE_SKEW_MS) {
    return null;
  }
  return new Date(ms).toISOString();
}

function parseIntInRange(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function parseSubjectId(value: unknown): SubjectId | null {
  if (typeof value === 'string' && VALID_SUBJECTS.has(value)) {
    return value as SubjectId;
  }
  return null;
}

function parseLanguageCode(value: unknown): LanguageCode | null {
  if (typeof value === 'string' && VALID_LANGUAGES.has(value)) {
    return value as LanguageCode;
  }
  return null;
}

function parseDifficulty(value: unknown): DifficultyLevel | null {
  if (typeof value === 'string' && VALID_DIFFICULTIES.has(value)) {
    return value as DifficultyLevel;
  }
  return null;
}

function parseLocalizedText(
  value: unknown,
  maxFieldLength: number,
  options?: { allowEmpty?: boolean }
): LocalizedText | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const enRaw = value.en;
  const knRaw = value.kn;
  const hiRaw = value.hi;
  if (
    (enRaw !== undefined && typeof enRaw !== 'string') ||
    (knRaw !== undefined && typeof knRaw !== 'string') ||
    (hiRaw !== undefined && typeof hiRaw !== 'string')
  ) {
    return null;
  }

  const en = typeof enRaw === 'string' ? enRaw.trim() : '';
  const kn = typeof knRaw === 'string' ? knRaw.trim() : '';
  const hi = typeof hiRaw === 'string' ? hiRaw.trim() : '';

  if (en.length > maxFieldLength || kn.length > maxFieldLength || hi.length > maxFieldLength) {
    return null;
  }

  if (!en && !kn && !hi) {
    if (options?.allowEmpty) {
      return { en: '', kn: '', hi: '' };
    }
    return null;
  }

  return {
    en: en || kn || hi,
    kn: kn || en || hi,
    hi: hi || en || kn,
  };
}

function containsForbiddenSensitiveKey(value: unknown, depth = 0): string | null {
  if (depth > 8 || typeof value !== 'object' || value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsForbiddenSensitiveKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_SENSITIVE_KEYS.has(key)) {
      return key;
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return key;
    }
    const hit = containsForbiddenSensitiveKey((value as Record<string, unknown>)[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

function validateLessonSection(raw: unknown): LessonSection | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const heading = parseLocalizedText(raw.heading, 400);
  const body = parseLocalizedText(raw.body, 25000);
  if (!heading || !body) {
    return null;
  }
  let keyTakeaway: LocalizedText | undefined;
  if (raw.keyTakeaway !== undefined && raw.keyTakeaway !== null) {
    const parsedTakeaway = parseLocalizedText(raw.keyTakeaway, 1200, { allowEmpty: true });
    if (!parsedTakeaway) {
      return null;
    }
    if (parsedTakeaway.en || parsedTakeaway.kn || parsedTakeaway.hi) {
      keyTakeaway = parsedTakeaway;
    }
  }
  return {
    heading,
    body,
    ...(keyTakeaway ? { keyTakeaway } : {}),
  };
}

function validateLesson(raw: unknown, nowMs: number): { ok: true; lesson: Lesson } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Each lesson entry must be a JSON object.' };
  }
  const id = parseSafeId(raw.id, 128);
  if (!id) {
    return { ok: false, error: 'Lesson id is missing or contains invalid characters.' };
  }
  const subjectId = parseSubjectId(raw.subjectId);
  if (!subjectId) {
    return { ok: false, error: `Lesson "${id}" has an unsupported subjectId.` };
  }
  const grade = parseIntInRange(raw.grade, 1, 12);
  if (grade === null) {
    return { ok: false, error: `Lesson "${id}" must have an integer grade between 1 and 12.` };
  }
  const topic = parseLocalizedText(raw.topic, 240);
  const title = parseLocalizedText(raw.title, 300);
  const summary = parseLocalizedText(raw.summary, 2000);
  if (!topic || !title || !summary) {
    return { ok: false, error: `Lesson "${id}" is missing valid localized topic, title, or summary.` };
  }

  let topicKey: string | undefined;
  if (raw.topicKey !== undefined && raw.topicKey !== null && raw.topicKey !== '') {
    const parsedTopicKey = parseSafeId(raw.topicKey, 128);
    if (!parsedTopicKey) {
      return { ok: false, error: `Lesson "${id}" has an invalid topicKey.` };
    }
    topicKey = parsedTopicKey;
  }

  const estimatedMinutes = parseIntInRange(raw.estimatedMinutes, 1, 600);
  if (estimatedMinutes === null) {
    return { ok: false, error: `Lesson "${id}" has an invalid estimatedMinutes value.` };
  }

  const sizeKB = parseIntInRange(raw.sizeKB, 0, 5120);
  if (sizeKB === null) {
    return { ok: false, error: `Lesson "${id}" has an invalid sizeKB value.` };
  }

  if (
    !Array.isArray(raw.sections) ||
    raw.sections.length === 0 ||
    raw.sections.length > MAX_SECTIONS_PER_LESSON
  ) {
    return {
      ok: false,
      error: `Lesson "${id}" must contain between 1 and ${MAX_SECTIONS_PER_LESSON} sections.`,
    };
  }
  const sections: LessonSection[] = [];
  for (const rawSection of raw.sections) {
    const parsedSection = validateLessonSection(rawSection);
    if (!parsedSection) {
      return { ok: false, error: `Lesson "${id}" contains an invalid section.` };
    }
    sections.push(parsedSection);
  }

  let authoredLanguage: LanguageCode | undefined;
  if (raw.authoredLanguage !== undefined && raw.authoredLanguage !== null) {
    const parsedLang = parseLanguageCode(raw.authoredLanguage);
    if (!parsedLang) {
      return { ok: false, error: `Lesson "${id}" has an unsupported authoredLanguage.` };
    }
    authoredLanguage = parsedLang;
  }

  const createdAt = parseIsoTimestamp(raw.createdAt, nowMs);
  if (!createdAt) {
    return { ok: false, error: `Lesson "${id}" has an invalid createdAt timestamp.` };
  }

  let updatedAt: string | undefined;
  if (raw.updatedAt !== undefined && raw.updatedAt !== null) {
    const parsedUpdated = parseIsoTimestamp(raw.updatedAt, nowMs);
    if (!parsedUpdated) {
      return { ok: false, error: `Lesson "${id}" has an invalid updatedAt timestamp.` };
    }
    updatedAt = parsedUpdated;
  }

  const origin = raw.origin === 'sample' ? 'sample' : 'local';

  return {
    ok: true,
    lesson: {
      id,
      subjectId,
      grade,
      topic,
      ...(topicKey ? { topicKey } : {}),
      title,
      summary,
      estimatedMinutes,
      sizeKB,
      sections,
      origin,
      ...(authoredLanguage ? { authoredLanguage } : {}),
      createdAt,
      ...(updatedAt ? { updatedAt } : {}),
    },
  };
}

function validateBaseQuestion(
  raw: unknown
): { ok: true; question: QuizQuestion } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Each quiz question must be a JSON object.' };
  }
  const id = parseSafeId(raw.id, 128);
  if (!id) {
    return { ok: false, error: 'Question id is missing or invalid.' };
  }
  const topicKey = parseSafeId(raw.topicKey, 128);
  if (!topicKey) {
    return { ok: false, error: `Question "${id}" has an invalid topicKey.` };
  }
  const topicLabel = parseLocalizedText(raw.topicLabel, 240);
  if (!topicLabel) {
    return { ok: false, error: `Question "${id}" has an invalid topicLabel.` };
  }
  const difficulty = parseDifficulty(raw.difficulty);
  if (!difficulty) {
    return { ok: false, error: `Question "${id}" has an invalid difficulty level.` };
  }
  const language = parseLanguageCode(raw.language);
  if (!language) {
    return { ok: false, error: `Question "${id}" has an unsupported language.` };
  }
  if (!Array.isArray(raw.languages) || raw.languages.length === 0 || raw.languages.length > 3) {
    return { ok: false, error: `Question "${id}" must specify supported languages.` };
  }
  const languages: LanguageCode[] = [];
  for (const lang of raw.languages) {
    const parsed = parseLanguageCode(lang);
    if (!parsed) {
      return { ok: false, error: `Question "${id}" contains an unsupported language entry.` };
    }
    if (!languages.includes(parsed)) {
      languages.push(parsed);
    }
  }

  const prompt = parseLocalizedText(raw.prompt, 2000);
  if (!prompt) {
    return { ok: false, error: `Question "${id}" has an invalid prompt.` };
  }

  if (
    !Array.isArray(raw.options) ||
    raw.options.length < 2 ||
    raw.options.length > MAX_OPTIONS_PER_QUESTION
  ) {
    return {
      ok: false,
      error: `Question "${id}" must have between 2 and ${MAX_OPTIONS_PER_QUESTION} options.`,
    };
  }
  const options: LocalizedText[] = [];
  for (const rawOpt of raw.options) {
    const parsedOpt = parseLocalizedText(rawOpt, 600);
    if (!parsedOpt) {
      return { ok: false, error: `Question "${id}" contains an invalid option.` };
    }
    options.push(parsedOpt);
  }

  const correctIndex = parseIntInRange(raw.correctIndex, 0, options.length - 1);
  if (correctIndex === null) {
    return { ok: false, error: `Question "${id}" has an out-of-range correctIndex.` };
  }

  const explanation = parseLocalizedText(raw.explanation, 2500, { allowEmpty: true });
  if (!explanation) {
    return { ok: false, error: `Question "${id}" has an invalid explanation.` };
  }

  let prerequisiteTopicKey: string | undefined;
  if (raw.prerequisiteTopicKey !== undefined && raw.prerequisiteTopicKey !== null) {
    const parsedKey = parseSafeId(raw.prerequisiteTopicKey, 128);
    if (!parsedKey) {
      return { ok: false, error: `Question "${id}" has an invalid prerequisiteTopicKey.` };
    }
    prerequisiteTopicKey = parsedKey;
  }

  let prerequisiteTopicLabel: LocalizedText | undefined;
  if (raw.prerequisiteTopicLabel !== undefined && raw.prerequisiteTopicLabel !== null) {
    const parsedLabel = parseLocalizedText(raw.prerequisiteTopicLabel, 240);
    if (!parsedLabel) {
      return { ok: false, error: `Question "${id}" has an invalid prerequisiteTopicLabel.` };
    }
    prerequisiteTopicLabel = parsedLabel;
  }

  return {
    ok: true,
    question: {
      id,
      topicKey,
      topicLabel,
      difficulty,
      language,
      languages,
      prompt,
      options,
      correctIndex,
      explanation,
      ...(prerequisiteTopicKey ? { prerequisiteTopicKey } : {}),
      ...(prerequisiteTopicLabel ? { prerequisiteTopicLabel } : {}),
    },
  };
}

function validateStoredQuestion(
  raw: unknown,
  nowMs: number
): { ok: true; question: StoredQuizQuestion } | { ok: false; error: string } {
  const base = validateBaseQuestion(raw);
  if (!base.ok) {
    return base;
  }
  const record = raw as Record<string, unknown>;
  const quizId = parseSafeId(record.quizId, 128);
  if (!quizId) {
    return { ok: false, error: `Question "${base.question.id}" is missing a valid quizId.` };
  }
  const subjectId = parseSubjectId(record.subjectId);
  if (!subjectId) {
    return { ok: false, error: `Question "${base.question.id}" has an unsupported subjectId.` };
  }
  const orderIndex = parseIntInRange(record.orderIndex, 0, 10000);
  if (orderIndex === null) {
    return { ok: false, error: `Question "${base.question.id}" has an invalid orderIndex.` };
  }

  let lessonId: string | undefined;
  if (record.lessonId !== undefined && record.lessonId !== null && record.lessonId !== '') {
    const parsedLessonId = parseSafeId(record.lessonId, 128);
    if (!parsedLessonId) {
      return { ok: false, error: `Question "${base.question.id}" has an invalid lessonId.` };
    }
    lessonId = parsedLessonId;
  }

  let createdAt: string | undefined;
  if (record.createdAt !== undefined && record.createdAt !== null) {
    const parsed = parseIsoTimestamp(record.createdAt, nowMs);
    if (!parsed) {
      return { ok: false, error: `Question "${base.question.id}" has an invalid createdAt.` };
    }
    createdAt = parsed;
  }

  let updatedAt: string | undefined;
  if (record.updatedAt !== undefined && record.updatedAt !== null) {
    const parsed = parseIsoTimestamp(record.updatedAt, nowMs);
    if (!parsed) {
      return { ok: false, error: `Question "${base.question.id}" has an invalid updatedAt.` };
    }
    updatedAt = parsed;
  }

  const origin = record.origin === 'sample' ? 'sample' : 'local';

  return {
    ok: true,
    question: {
      ...base.question,
      quizId,
      subjectId,
      orderIndex,
      ...(lessonId ? { lessonId } : {}),
      origin,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    },
  };
}

function validateQuiz(raw: unknown): { ok: true; quiz: Quiz } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Each quiz entry must be a JSON object.' };
  }
  const id = parseSafeId(raw.id, 128);
  if (!id) {
    return { ok: false, error: 'Quiz id is missing or invalid.' };
  }
  const subjectId = parseSubjectId(raw.subjectId);
  if (!subjectId) {
    return { ok: false, error: `Quiz "${id}" has an unsupported subjectId.` };
  }
  const lessonId = parseSafeId(raw.lessonId, 128);
  if (!lessonId) {
    return { ok: false, error: `Quiz "${id}" has an invalid lessonId.` };
  }
  const grade = parseIntInRange(raw.grade, 1, 12);
  if (grade === null) {
    return { ok: false, error: `Quiz "${id}" must have an integer grade between 1 and 12.` };
  }
  const title = parseLocalizedText(raw.title, 300);
  const description = parseLocalizedText(raw.description, 2000);
  if (!title || !description) {
    return { ok: false, error: `Quiz "${id}" is missing valid localized title or description.` };
  }
  if (!Array.isArray(raw.questions) || raw.questions.length > MAX_QUESTIONS_PER_PACKET) {
    return { ok: false, error: `Quiz "${id}" has an invalid questions list.` };
  }
  const seenQuestionIds = new Set<string>();
  const questions: QuizQuestion[] = [];
  for (const rawQ of raw.questions) {
    const parsed = validateBaseQuestion(rawQ);
    if (!parsed.ok) {
      return { ok: false, error: `Quiz "${id}": ${parsed.error}` };
    }
    if (seenQuestionIds.has(parsed.question.id)) {
      return { ok: false, error: `Quiz "${id}" contains duplicate question "${parsed.question.id}".` };
    }
    seenQuestionIds.add(parsed.question.id);
    questions.push(parsed.question);
  }

  if (raw.isAdaptiveExercise === true) {
    return { ok: false, error: `Quiz "${id}" cannot export a temporary adaptive session.` };
  }

  const origin = raw.origin === 'sample' ? 'sample' : 'local';

  return {
    ok: true,
    quiz: {
      id,
      subjectId,
      lessonId,
      grade,
      title,
      description,
      questions,
      origin,
    },
  };
}

function validatePacketMeta(
  raw: unknown,
  lessons: Lesson[],
  quizzes: Quiz[],
  quizQuestions: StoredQuizQuestion[],
  nowMs: number
): { ok: true; core: LearningPacketCore } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Packet metadata object is missing or invalid.' };
  }
  const id = parseSafeId(raw.id, 128);
  if (!id) {
    return { ok: false, error: 'Packet id is missing or invalid.' };
  }
  const title = parseTrimmedString(raw.title, 2, 200);
  if (!title) {
    return { ok: false, error: 'Packet title must be between 2 and 200 characters.' };
  }
  const subjectId = parseSubjectId(raw.subjectId);
  if (!subjectId) {
    return { ok: false, error: 'Packet subjectId must be "math" or "science".' };
  }
  if (!Array.isArray(raw.lessonIds) || raw.lessonIds.length > MAX_LESSONS_PER_PACKET) {
    return { ok: false, error: 'Packet lessonIds must be a valid array.' };
  }
  const declaredLessonIds: string[] = [];
  for (const rawLid of raw.lessonIds) {
    const lid = parseSafeId(rawLid, 128);
    if (!lid) {
      return { ok: false, error: 'Packet lessonIds contains an invalid lesson identifier.' };
    }
    if (!declaredLessonIds.includes(lid)) {
      declaredLessonIds.push(lid);
    }
  }

  const version = parseTrimmedString(raw.version, 1, 40);
  if (!version || !SAFE_VERSION_PATTERN.test(version)) {
    return { ok: false, error: 'Packet version is missing or contains invalid characters.' };
  }

  const totalSizeKB = parseIntInRange(raw.totalSizeKB, 0, 51200);
  if (totalSizeKB === null) {
    return { ok: false, error: 'Packet totalSizeKB must be a non-negative integer.' };
  }

  const createdAt = parseIsoTimestamp(raw.createdAt, nowMs);
  if (!createdAt) {
    return { ok: false, error: 'Packet createdAt timestamp is missing or invalid.' };
  }

  const includedLessonIds = lessons.map((l) => l.id);
  const includedQuizIds = quizzes.map((q) => q.id);

  if (raw.quizIds !== undefined) {
    if (!Array.isArray(raw.quizIds) || raw.quizIds.length > MAX_QUIZZES_PER_PACKET) {
      return { ok: false, error: 'Packet quizIds must be a valid array.' };
    }
    for (const rawQid of raw.quizIds) {
      if (!parseSafeId(rawQid, 128)) {
        return { ok: false, error: 'Packet quizIds contains an invalid quiz identifier.' };
      }
    }
  }

  if (lessons.length === 0 && quizzes.length === 0 && quizQuestions.length === 0) {
    return { ok: false, error: 'Packet does not contain any lessons, quizzes, or questions.' };
  }

  return {
    ok: true,
    core: {
      id,
      title,
      subjectId,
      lessonIds: includedLessonIds.length > 0 ? includedLessonIds : declaredLessonIds,
      quizIds: includedQuizIds,
      questionCount: quizQuestions.length,
      version,
      totalSizeKB,
      createdAt,
    },
  };
}

function validateLessonsArray(
  rawLessons: unknown,
  nowMs: number
): { ok: true; lessons: Lesson[] } | { ok: false; error: string } {
  if (!Array.isArray(rawLessons) || rawLessons.length > MAX_LESSONS_PER_PACKET) {
    return {
      ok: false,
      error: `Packet lessons must be an array with at most ${MAX_LESSONS_PER_PACKET} items.`,
    };
  }
  const seen = new Set<string>();
  const lessons: Lesson[] = [];
  for (const item of rawLessons) {
    const parsed = validateLesson(item, nowMs);
    if (!parsed.ok) {
      return parsed;
    }
    if (seen.has(parsed.lesson.id)) {
      return { ok: false, error: `Packet contains duplicate lesson id "${parsed.lesson.id}".` };
    }
    seen.add(parsed.lesson.id);
    lessons.push(parsed.lesson);
  }
  return { ok: true, lessons };
}

/**
 * Validates raw packet JSON text (size, syntax, sensitive-data blocklist, schema v2 or v1,
 * field bounds) and verifies Web Crypto SHA-256 integrity for v2 bundles.
 */
export async function validateAndVerifyPacketJson(
  rawJsonText: string,
  nowMs = Date.now()
): Promise<PacketValidationResult> {
  if (typeof rawJsonText !== 'string' || rawJsonText.trim().length === 0) {
    return { ok: false, code: 'INVALID_JSON', error: 'Packet file is empty.' };
  }

  const rawSizeBytes = new TextEncoder().encode(rawJsonText).byteLength;
  if (rawSizeBytes > MAX_PACKET_BYTES) {
    return {
      ok: false,
      code: 'OVERSIZED',
      error: `Packet exceeds maximum allowed size of ${Math.round(MAX_PACKET_BYTES / (1024 * 1024))} MB.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    return {
      ok: false,
      code: 'INVALID_JSON',
      error: 'Packet file is not valid JSON.',
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: 'Packet root must be a JSON object.',
    };
  }

  const forbiddenKey = containsForbiddenSensitiveKey(parsed);
  if (forbiddenKey) {
    return {
      ok: false,
      code: 'SENSITIVE_DATA_REJECTED',
      error: `Packet rejected: disallowed private or unsafe field "${forbiddenKey}" detected.`,
    };
  }

  const schema = parsed.schema;
  if (schema !== PACKET_SCHEMA_V2 && schema !== PACKET_SCHEMA_V1) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SCHEMA',
      error:
        'Unsupported packet format. Expected pathweave.learning-packet.v2 (or legacy v1).',
    };
  }

  const exportedAt = parseIsoTimestamp(parsed.exportedAt, nowMs);
  if (!exportedAt) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: 'Packet exportedAt timestamp is missing or invalid.',
    };
  }

  // Legacy v1 read-only compatibility
  if (schema === PACKET_SCHEMA_V1) {
    const lessonsRes = validateLessonsArray(parsed.lessons, nowMs);
    if (!lessonsRes.ok) {
      return { ok: false, code: 'INVALID_STRUCTURE', error: lessonsRes.error };
    }
    const metaRes = validatePacketMeta(parsed.packet, lessonsRes.lessons, [], [], nowMs);
    if (!metaRes.ok) {
      return { ok: false, code: 'INVALID_STRUCTURE', error: metaRes.error };
    }
    const normalizedPayload: LearningPacketPayloadV2 = {
      packet: metaRes.core,
      lessons: lessonsRes.lessons,
      quizzes: [],
      quizQuestions: [],
    };
    try {
      const computedSha256 = await computeCanonicalSha256(normalizedPayload);
      return {
        ok: true,
        bundle: {
          schemaVersion: 'v1',
          exportedAt,
          rawSizeBytes,
          integrityStatus: 'legacy_v1_unhashed',
          declaredSha256: null,
          computedSha256,
          payload: normalizedPayload,
        },
      };
    } catch (error) {
      if (error instanceof PacketCryptoUnavailableError) {
        return { ok: false, code: 'CRYPTO_UNAVAILABLE', error: error.message };
      }
      return {
        ok: false,
        code: 'INVALID_STRUCTURE',
        error: 'Failed to fingerprint legacy v1 packet.',
      };
    }
  }

  // Schema v2 verification (verify SHA-256 against the exact incoming payload object FIRST)
  if (!isPlainObject(parsed.integrity)) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: 'Packet v2 is missing the integrity metadata block.',
    };
  }
  if (parsed.integrity.algorithm !== 'SHA-256' || !isValidSha256Hex(parsed.integrity.digest)) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: 'Packet v2 requires a valid SHA-256 integrity digest.',
    };
  }
  if (!isPlainObject(parsed.payload)) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: 'Packet v2 is missing the payload object.',
    };
  }

  const declaredSha256 = parsed.integrity.digest.trim().toLowerCase();
  const verifyResult = await verifyCanonicalSha256(parsed.payload, declaredSha256);
  if (!verifyResult.valid || !verifyResult.computedDigest) {
    const isCryptoMissing =
      verifyResult.error?.toLowerCase().includes('web crypto sha-256 is unavailable') ?? false;
    return {
      ok: false,
      code: isCryptoMissing ? 'CRYPTO_UNAVAILABLE' : 'INTEGRITY_MISMATCH',
      error:
        verifyResult.error ??
        'SHA-256 integrity check failed. Packet appears corrupted or modified.',
    };
  }

  let senderLabel: string | undefined;
  if (parsed.senderLabel !== undefined && parsed.senderLabel !== null && parsed.senderLabel !== '') {
    const cleanSender = parseTrimmedString(parsed.senderLabel, 1, 100);
    if (!cleanSender) {
      return { ok: false, code: 'INVALID_STRUCTURE', error: 'Invalid senderLabel metadata.' };
    }
    senderLabel = cleanSender;
  }

  const rawPayload = parsed.payload;
  const lessonsRes = validateLessonsArray(rawPayload.lessons, nowMs);
  if (!lessonsRes.ok) {
    return { ok: false, code: 'INVALID_STRUCTURE', error: lessonsRes.error };
  }

  if (!Array.isArray(rawPayload.quizzes) || rawPayload.quizzes.length > MAX_QUIZZES_PER_PACKET) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: `Packet quizzes must be an array with at most ${MAX_QUIZZES_PER_PACKET} items.`,
    };
  }
  const seenQuizIds = new Set<string>();
  const quizzes: Quiz[] = [];
  for (const rawQuiz of rawPayload.quizzes) {
    const qRes = validateQuiz(rawQuiz);
    if (!qRes.ok) {
      return { ok: false, code: 'INVALID_STRUCTURE', error: qRes.error };
    }
    if (seenQuizIds.has(qRes.quiz.id)) {
      return {
        ok: false,
        code: 'INVALID_STRUCTURE',
        error: `Packet contains duplicate quiz id "${qRes.quiz.id}".`,
      };
    }
    seenQuizIds.add(qRes.quiz.id);
    quizzes.push(qRes.quiz);
  }

  if (
    !Array.isArray(rawPayload.quizQuestions) ||
    rawPayload.quizQuestions.length > MAX_QUESTIONS_PER_PACKET
  ) {
    return {
      ok: false,
      code: 'INVALID_STRUCTURE',
      error: `Packet quizQuestions must be an array with at most ${MAX_QUESTIONS_PER_PACKET} items.`,
    };
  }
  const seenQuestionIds = new Set<string>();
  const quizQuestions: StoredQuizQuestion[] = [];
  for (const rawQ of rawPayload.quizQuestions) {
    const qRes = validateStoredQuestion(rawQ, nowMs);
    if (!qRes.ok) {
      return { ok: false, code: 'INVALID_STRUCTURE', error: qRes.error };
    }
    if (seenQuestionIds.has(qRes.question.id)) {
      return {
        ok: false,
        code: 'INVALID_STRUCTURE',
        error: `Packet contains duplicate question id "${qRes.question.id}".`,
      };
    }
    seenQuestionIds.add(qRes.question.id);
    quizQuestions.push(qRes.question);
  }

  const metaRes = validatePacketMeta(rawPayload.packet, lessonsRes.lessons, quizzes, quizQuestions, nowMs);
  if (!metaRes.ok) {
    return { ok: false, code: 'INVALID_STRUCTURE', error: metaRes.error };
  }

  if (isPlainObject(parsed.summary)) {
    const s = parsed.summary;
    if (
      (s.lessonCount !== undefined && s.lessonCount !== lessonsRes.lessons.length) ||
      (s.quizCount !== undefined && s.quizCount !== quizzes.length) ||
      (s.questionCount !== undefined && s.questionCount !== quizQuestions.length)
    ) {
      return {
        ok: false,
        code: 'INVALID_STRUCTURE',
        error: 'Packet summary counts do not match payload contents.',
      };
    }
  }

  const normalizedPayload: LearningPacketPayloadV2 = {
    packet: metaRes.core,
    lessons: lessonsRes.lessons,
    quizzes,
    quizQuestions,
  };

  return {
    ok: true,
    bundle: {
      schemaVersion: 'v2',
      exportedAt,
      ...(senderLabel ? { senderLabel } : {}),
      rawSizeBytes,
      integrityStatus: 'verified_sha256',
      declaredSha256,
      computedSha256: verifyResult.computedDigest,
      payload: normalizedPayload,
    },
  };
}

function lessonContentSignature(lesson: Lesson): string {
  return canonicalizeJson({
    id: lesson.id,
    subjectId: lesson.subjectId,
    grade: lesson.grade,
    topic: lesson.topic,
    topicKey: lesson.topicKey ?? null,
    title: lesson.title,
    summary: lesson.summary,
    estimatedMinutes: lesson.estimatedMinutes,
    sections: lesson.sections,
  });
}

function quizContentSignature(quiz: Quiz): string {
  return canonicalizeJson({
    id: quiz.id,
    subjectId: quiz.subjectId,
    lessonId: quiz.lessonId,
    grade: quiz.grade,
    title: quiz.title,
    description: quiz.description,
  });
}

function questionContentSignature(q: StoredQuizQuestion): string {
  return canonicalizeJson({
    id: q.id,
    quizId: q.quizId,
    subjectId: q.subjectId,
    lessonId: q.lessonId ?? null,
    orderIndex: q.orderIndex,
    topicKey: q.topicKey,
    topicLabel: q.topicLabel,
    difficulty: q.difficulty,
    language: q.language,
    languages: [...q.languages].sort(),
    prompt: q.prompt,
    options: q.options,
    correctIndex: q.correctIndex,
    explanation: q.explanation,
    prerequisiteTopicKey: q.prerequisiteTopicKey ?? null,
    prerequisiteTopicLabel: q.prerequisiteTopicLabel ?? null,
  });
}

export function detectPacketConflicts(
  bundle: NormalizedPacketBundle,
  existing: ExistingLocalCatalog
): PacketConflictReport {
  const existingPacketById = new Map(existing.packets.map((p) => [p.id, p]));
  const existingPacketByHash = new Map(
    existing.packets
      .filter((p) => typeof p.contentSha256 === 'string' && p.contentSha256.length === 64)
      .map((p) => [p.contentSha256!.toLowerCase(), p])
  );

  const incomingPacketId = bundle.payload.packet.id;
  const incomingHash = bundle.computedSha256.toLowerCase();
  const sameIdPacket = existingPacketById.get(incomingPacketId);
  const sameHashPacket = existingPacketByHash.get(incomingHash);

  const existingLessonById = new Map(existing.lessons.map((l) => [l.id, l]));
  const existingQuizById = new Map(existing.quizzes.map((q) => [q.id, q]));
  const existingQuestionById = new Map(existing.quizQuestions.map((q) => [q.id, q]));

  const newLessonIds: string[] = [];
  const identicalLessonIds: string[] = [];
  const conflictingLessons: LessonConflictEntry[] = [];

  for (const lesson of bundle.payload.lessons) {
    const match = existingLessonById.get(lesson.id);
    if (!match) {
      newLessonIds.push(lesson.id);
    } else if (lessonContentSignature(match) === lessonContentSignature(lesson)) {
      identicalLessonIds.push(lesson.id);
    } else {
      conflictingLessons.push({
        id: lesson.id,
        title: lesson.title.en,
        existingOrigin: match.origin,
        existingUpdatedAt: match.updatedAt ?? match.createdAt,
        incomingUpdatedAt: lesson.updatedAt ?? lesson.createdAt,
      });
    }
  }

  const newQuizIds: string[] = [];
  const identicalQuizIds: string[] = [];
  const conflictingQuizzes: QuizConflictEntry[] = [];

  for (const quiz of bundle.payload.quizzes) {
    const match = existingQuizById.get(quiz.id);
    if (!match) {
      newQuizIds.push(quiz.id);
    } else if (quizContentSignature(match) === quizContentSignature(quiz)) {
      identicalQuizIds.push(quiz.id);
    } else {
      conflictingQuizzes.push({
        id: quiz.id,
        title: quiz.title.en,
        existingOrigin: match.origin,
      });
    }
  }

  const newQuestionIds: string[] = [];
  const identicalQuestionIds: string[] = [];
  const conflictingQuestions: QuestionConflictEntry[] = [];

  for (const question of bundle.payload.quizQuestions) {
    const match = existingQuestionById.get(question.id);
    if (!match) {
      newQuestionIds.push(question.id);
    } else if (questionContentSignature(match) === questionContentSignature(question)) {
      identicalQuestionIds.push(question.id);
    } else {
      conflictingQuestions.push({
        id: question.id,
        topicKey: question.topicKey,
        existingOrigin: match.origin === 'sample' ? 'sample' : 'local',
      });
    }
  }

  const hasExactHashMatch = Boolean(sameHashPacket);
  const allItemsAlreadyIdentical =
    newLessonIds.length === 0 &&
    newQuizIds.length === 0 &&
    newQuestionIds.length === 0 &&
    conflictingLessons.length === 0 &&
    conflictingQuizzes.length === 0 &&
    conflictingQuestions.length === 0;

  const isDuplicatePacket =
    hasExactHashMatch || (Boolean(sameIdPacket) && allItemsAlreadyIdentical);

  let duplicateReason: string | null = null;
  if (sameHashPacket) {
    duplicateReason = `Exact SHA-256 match already installed as "${sameHashPacket.title}".`;
  } else if (sameIdPacket && allItemsAlreadyIdentical) {
    duplicateReason = `Packet "${sameIdPacket.title}" and all of its content are already present locally.`;
  }

  const hasSamePacketIdDifferentContent = Boolean(sameIdPacket) && !isDuplicatePacket;

  const requiresOverwriteConfirmation =
    conflictingLessons.length > 0 ||
    conflictingQuizzes.length > 0 ||
    conflictingQuestions.length > 0 ||
    hasSamePacketIdDifferentContent;

  return {
    isDuplicatePacket,
    duplicateReason,
    hasSamePacketIdDifferentContent,
    existingPacketId: sameIdPacket?.id ?? sameHashPacket?.id ?? null,
    newLessonIds,
    identicalLessonIds,
    conflictingLessons,
    newQuizIds,
    identicalQuizIds,
    conflictingQuizzes,
    newQuestionIds,
    identicalQuestionIds,
    conflictingQuestions,
    requiresOverwriteConfirmation,
  };
}
