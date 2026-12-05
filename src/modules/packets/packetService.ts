import {
  DownloadedLessonRecord,
  DownloadedMaterialRecord,
  LearningPacket,
  Lesson,
  LessonSection,
  LocalizedText,
  Quiz,
  QuizQuestion,
  StoredQuizQuestion,
  SubjectId,
} from '../../types/domain';
import { getTopicDefinition, normalizeTopicKey } from '../adaptive/adaptiveQuestionBank';
import { lessonService } from '../curriculum/lessonService';
import { progressService } from '../progress/progressService';
import { quizService } from '../quiz/quizService';
import { storageService } from '../storage/storageService';
import { computeCanonicalSha256, verifyCanonicalSha256 } from './packetCrypto';
import {
  detectPacketConflicts,
  LearningPacketCore,
  LearningPacketPayloadV2,
  MAX_PACKET_BYTES,
  NormalizedPacketBundle,
  PACKET_SCHEMA_V2,
  PacketConflictReport,
  PacketValidationErrorCode,
  validateAndVerifyPacketJson,
  VerifiedLearningPacketV2,
} from './packetValidation';

export const SAMPLE_PACKETS: LearningPacket[] = [
  {
    id: 'pkt-math-core-v1',
    title: 'Grade 6–8 Mathematics Core Bundle',
    subjectId: 'math',
    lessonIds: ['math-fractions-01', 'math-ratios-02', 'math-geometry-03', 'math-algebra-04'],
    version: '1.0.0',
    totalSizeKB: 679,
    createdAt: '2026-01-18T09:00:00.000Z',
    status: 'cached_offline',
    origin: 'sample',
  },
  {
    id: 'pkt-science-core-v1',
    title: 'Grade 6–8 Science Foundation Bundle',
    subjectId: 'science',
    lessonIds: [
      'sci-photosynthesis-01',
      'sci-circuits-02',
      'sci-water-03',
      'sci-matter-04',
    ],
    version: '1.0.0',
    totalSizeKB: 684,
    createdAt: '2026-01-18T09:30:00.000Z',
    status: 'cached_offline',
    origin: 'sample',
  },
];

export interface BuildPacketV2Options {
  senderLabel?: string;
  includeAdaptiveQuestions?: boolean;
  exportedAt?: string;
}

export interface ExportPacketFileResult {
  filename: string;
  byteSize: number;
  digest: string;
  bundle: VerifiedLearningPacketV2;
  sharedViaSystemSheet: boolean;
}

export interface PacketImportPreview {
  bundle: NormalizedPacketBundle;
  conflicts: PacketConflictReport;
  inspectedAt: string;
  /** Original payload object for defense-in-depth SHA-256 re-verification right before commit. */
  rawPayloadForReverify?: unknown;
}

export type PacketInspectionResult =
  | { ok: true; preview: PacketImportPreview }
  | { ok: false; code: PacketValidationErrorCode; error: string };

export type PacketConflictPolicy = 'abort' | 'skip_conflicts' | 'overwrite_conflicts';

export interface ImportPacketOptions {
  conflictPolicy?: PacketConflictPolicy;
  receivedVia?: 'file_import' | 'p2p_webrtc';
  actorRole?: 'student' | 'teacher';
  actorName?: string;
}

export interface PacketImportResult {
  imported: boolean;
  status:
    | 'imported'
    | 'imported_partial'
    | 'duplicate_skipped'
    | 'confirmation_required'
    | 'integrity_failed';
  packetId: string;
  packetTitle: string;
  digest: string;
  lessonsSaved: number;
  lessonsSkipped: number;
  quizzesSaved: number;
  quizzesSkipped: number;
  questionsSaved: number;
  questionsSkipped: number;
  message: string;
}

function sanitizeLocalized(text: LocalizedText): LocalizedText {
  return {
    en: text.en.trim(),
    kn: text.kn.trim(),
    hi: text.hi.trim(),
  };
}

function sanitizeSection(section: LessonSection): LessonSection {
  const clean: LessonSection = {
    heading: sanitizeLocalized(section.heading),
    body: sanitizeLocalized(section.body),
  };
  if (section.keyTakeaway) {
    const takeaway = sanitizeLocalized(section.keyTakeaway);
    if (takeaway.en || takeaway.kn || takeaway.hi) {
      clean.keyTakeaway = takeaway;
    }
  }
  return clean;
}

function sanitizeLessonForExport(lesson: Lesson): Lesson {
  return {
    id: lesson.id.trim(),
    subjectId: lesson.subjectId,
    grade: lesson.grade,
    topic: sanitizeLocalized(lesson.topic),
    ...(lesson.topicKey ? { topicKey: lesson.topicKey.trim() } : {}),
    title: sanitizeLocalized(lesson.title),
    summary: sanitizeLocalized(lesson.summary),
    estimatedMinutes: lesson.estimatedMinutes,
    sizeKB: lesson.sizeKB,
    sections: lesson.sections.map(sanitizeSection),
    origin: lesson.origin === 'sample' ? 'sample' : 'local',
    ...(lesson.authoredLanguage ? { authoredLanguage: lesson.authoredLanguage } : {}),
    createdAt: lesson.createdAt,
    ...(lesson.updatedAt ? { updatedAt: lesson.updatedAt } : {}),
  };
}

function sanitizeBaseQuestionForExport(q: QuizQuestion): QuizQuestion {
  return {
    id: q.id.trim(),
    topicKey: normalizeTopicKey(q.topicKey.trim()),
    topicLabel: sanitizeLocalized(q.topicLabel),
    difficulty: q.difficulty,
    language: q.language,
    languages: [...q.languages],
    prompt: sanitizeLocalized(q.prompt),
    options: q.options.map(sanitizeLocalized),
    correctIndex: q.correctIndex,
    explanation: sanitizeLocalized(q.explanation),
    ...(q.prerequisiteTopicKey ? { prerequisiteTopicKey: q.prerequisiteTopicKey.trim() } : {}),
    ...(q.prerequisiteTopicLabel
      ? { prerequisiteTopicLabel: sanitizeLocalized(q.prerequisiteTopicLabel) }
      : {}),
  };
}

function sanitizeStoredQuestionForExport(q: StoredQuizQuestion): StoredQuizQuestion {
  return {
    ...sanitizeBaseQuestionForExport(q),
    quizId: q.quizId.trim(),
    subjectId: q.subjectId,
    orderIndex: q.orderIndex,
    ...(q.lessonId ? { lessonId: q.lessonId.trim() } : {}),
    origin: q.origin === 'sample' ? 'sample' : 'local',
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    ...(q.updatedAt ? { updatedAt: q.updatedAt } : {}),
  };
}

function sanitizeQuizForExport(quiz: Quiz): Quiz {
  return {
    id: quiz.id.trim(),
    subjectId: quiz.subjectId,
    lessonId: quiz.lessonId.trim(),
    grade: quiz.grade,
    title: sanitizeLocalized(quiz.title),
    description: sanitizeLocalized(quiz.description),
    questions: quiz.questions.map(sanitizeBaseQuestionForExport),
    origin: quiz.origin === 'sample' ? 'sample' : 'local',
  };
}

function toSafeFilename(packetId: string): string {
  const safeBase = packetId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'learning-packet';
  return `${safeBase}.pathweave.json`;
}

function resolveLessonTopicKeys(lessons: Lesson[], quizzes: Quiz[]): Set<string> {
  const topicKeys = new Set<string>();
  for (const lesson of lessons) {
    if (lesson.topicKey) {
      topicKeys.add(normalizeTopicKey(lesson.topicKey));
    }
  }
  for (const quiz of quizzes) {
    for (const q of quiz.questions) {
      topicKeys.add(normalizeTopicKey(q.topicKey));
    }
  }
  return topicKeys;
}

class PacketService {
  async getAllPackets(): Promise<LearningPacket[]> {
    const adapter = await storageService.getAdapter();
    const localPackets = await adapter.getAll<LearningPacket>('packets');

    const byId = new Map<string, LearningPacket>();
    for (const sample of SAMPLE_PACKETS) {
      byId.set(sample.id, sample);
    }
    for (const local of localPackets) {
      byId.set(local.id, local);
    }
    return Array.from(byId.values());
  }

  async createLocalPacket(
    title: string,
    subjectId: SubjectId,
    lessons: Lesson[],
    linkedQuizzes?: Quiz[],
    linkedQuestionCount?: number
  ): Promise<LearningPacket> {
    const adapter = await storageService.getAdapter();
    const totalSizeKB = lessons.reduce((sum, l) => sum + l.sizeKB, 0);
    const packet: LearningPacket = {
      id: `pkt-local-${Date.now()}`,
      title: title.trim(),
      subjectId,
      lessonIds: lessons.map((l) => l.id),
      ...(linkedQuizzes ? { quizIds: linkedQuizzes.map((q) => q.id) } : {}),
      ...(linkedQuestionCount !== undefined ? { questionCount: linkedQuestionCount } : {}),
      version: '2.0.0-local',
      totalSizeKB,
      createdAt: new Date().toISOString(),
      status: 'staged_local',
      origin: 'local',
      schemaVersion: 'v2',
    };
    await adapter.put('packets', packet.id, packet);
    return packet;
  }

  /**
   * Builds a strictly educational, SHA-256-verified v2 learning packet bundle.
   * Never includes user accounts, passwords, PINs, sessions, tokens, student progress,
   * quiz attempts, adaptive recommendations, or syncQueue entries.
   */
  async buildVerifiedPacketV2(
    packet: LearningPacket,
    allLessons: Lesson[],
    allQuizzes: Quiz[],
    allQuestions: StoredQuizQuestion[],
    options?: BuildPacketV2Options
  ): Promise<VerifiedLearningPacketV2> {
    const lessonIdSet = new Set(packet.lessonIds);
    const includedLessons = allLessons
      .filter((l) => lessonIdSet.has(l.id))
      .map(sanitizeLessonForExport);

    const includedLessonIds = new Set(includedLessons.map((l) => l.id));

    // Include linked standard quizzes (never temporary adaptive practice sessions)
    const explicitQuizIds = new Set(packet.quizIds ?? []);
    const includedQuizzes = allQuizzes
      .filter(
        (q) =>
          !q.isAdaptiveExercise &&
          (includedLessonIds.has(q.lessonId) || explicitQuizIds.has(q.id))
      )
      .map(sanitizeQuizForExport);

    const includedQuizIds = new Set(includedQuizzes.map((q) => q.id));
    const includeAdaptive = options?.includeAdaptiveQuestions !== false;
    const topicKeys = resolveLessonTopicKeys(includedLessons, includedQuizzes);

    const questionById = new Map<string, StoredQuizQuestion>();

    for (const q of allQuestions) {
      const normalizedTopic = normalizeTopicKey(q.topicKey);
      const topicDef = getTopicDefinition(normalizedTopic);
      const linkedLessonId = q.lessonId ?? topicDef?.lessonId;
      const belongsToIncludedQuiz = includedQuizIds.has(q.quizId);
      const belongsToIncludedLesson = Boolean(linkedLessonId && includedLessonIds.has(linkedLessonId));
      const belongsToIncludedTopic =
        includeAdaptive && q.subjectId === packet.subjectId && topicKeys.has(normalizedTopic);

      if (belongsToIncludedQuiz || belongsToIncludedLesson || belongsToIncludedTopic) {
        questionById.set(q.id, sanitizeStoredQuestionForExport(q));
      }
    }

    // Ensure every question embedded in an included Quiz is also present in quizQuestions
    for (const quiz of includedQuizzes) {
      quiz.questions.forEach((q, idx) => {
        if (!questionById.has(q.id)) {
          questionById.set(
            q.id,
            sanitizeStoredQuestionForExport({
              ...q,
              quizId: quiz.id,
              subjectId: quiz.subjectId,
              lessonId: quiz.lessonId,
              orderIndex: idx,
              origin: quiz.origin,
            })
          );
        }
      });
    }

    const includedQuestions = Array.from(questionById.values()).sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    );

    const safeTotalSizeKB = Math.max(
      0,
      Math.round(
        packet.totalSizeKB ||
          includedLessons.reduce((sum, lesson) => sum + lesson.sizeKB, 0)
      )
    );

    const coreMeta: LearningPacketCore = {
      id: packet.id.trim(),
      title: packet.title.trim(),
      subjectId: packet.subjectId,
      lessonIds: includedLessons.map((l) => l.id),
      quizIds: includedQuizzes.map((q) => q.id),
      questionCount: includedQuestions.length,
      version: packet.version.trim() || '1.0.0',
      totalSizeKB: safeTotalSizeKB,
      createdAt: packet.createdAt,
    };

    const payload: LearningPacketPayloadV2 = {
      packet: coreMeta,
      lessons: includedLessons,
      quizzes: includedQuizzes,
      quizQuestions: includedQuestions,
    };

    const digest = await computeCanonicalSha256(payload);
    const exportedAt = options?.exportedAt ?? new Date().toISOString();
    const cleanSenderLabel = options?.senderLabel?.trim().slice(0, 100);

    const bundle: VerifiedLearningPacketV2 = {
      schema: PACKET_SCHEMA_V2,
      exportedAt,
      ...(cleanSenderLabel ? { senderLabel: cleanSenderLabel } : {}),
      summary: {
        lessonCount: includedLessons.length,
        quizCount: includedQuizzes.length,
        questionCount: includedQuestions.length,
        totalSizeKB: safeTotalSizeKB,
      },
      integrity: {
        algorithm: 'SHA-256',
        digest,
      },
      payload,
    };

    const byteSize = new TextEncoder().encode(JSON.stringify(bundle)).byteLength;
    if (byteSize > MAX_PACKET_BYTES) {
      throw new Error(
        `Packet exceeds the ${Math.round(MAX_PACKET_BYTES / (1024 * 1024))} MB maximum size limit.`
      );
    }

    return bundle;
  }

  serializeVerifiedPacketV2(bundle: VerifiedLearningPacketV2): string {
    return JSON.stringify(bundle, null, 2);
  }

  private triggerFileDownload(filename: string, jsonText: string): void {
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  }

  /**
   * Exports a verified v2 packet as a `.pathweave.json` file (optionally using
   * the native OS share sheet on supported mobile browsers when `preferShareSheet` is true).
   */
  async exportVerifiedPacketFile(
    packet: LearningPacket,
    allLessons: Lesson[],
    allQuizzes: Quiz[],
    allQuestions: StoredQuizQuestion[],
    options?: BuildPacketV2Options & { preferShareSheet?: boolean }
  ): Promise<ExportPacketFileResult> {
    const bundle = await this.buildVerifiedPacketV2(
      packet,
      allLessons,
      allQuizzes,
      allQuestions,
      options
    );
    const jsonText = this.serializeVerifiedPacketV2(bundle);
    const byteSize = new TextEncoder().encode(jsonText).byteLength;
    const filename = toSafeFilename(packet.id);

    let sharedViaSystemSheet = false;
    if (
      options?.preferShareSheet &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      typeof File !== 'undefined'
    ) {
      const file = new File([jsonText], filename, { type: 'application/json' });
      if (navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            title: bundle.payload.packet.title,
            text: `PATHWEAVE offline learning packet (${bundle.summary.lessonCount} lessons, ${bundle.summary.quizCount} quizzes)`,
            files: [file],
          });
          sharedViaSystemSheet = true;
        } catch (err) {
          // If the user dismissed the share sheet, do not force an unexpected download
          if (err instanceof DOMException && err.name === 'AbortError') {
            return { filename, byteSize, digest: bundle.integrity.digest, bundle, sharedViaSystemSheet: false };
          }
          // Fall through to standard file download on share error
        }
      }
    }

    if (!sharedViaSystemSheet) {
      this.triggerFileDownload(filename, jsonText);
    }

    return {
      filename,
      byteSize,
      digest: bundle.integrity.digest,
      bundle,
      sharedViaSystemSheet,
    };
  }

  /**
   * Legacy v1 manifest export preserved for backward compatibility with older callers.
   */
  exportPacketManifestAsJson(packet: LearningPacket, lessons: Lesson[]): void {
    const includedLessons = lessons
      .filter((l) => packet.lessonIds.includes(l.id))
      .map(sanitizeLessonForExport);
    const manifestPayload = {
      schema: 'pathweave.learning-packet.v1',
      exportedAt: new Date().toISOString(),
      packet,
      lessons: includedLessons,
    };
    this.triggerFileDownload(`${packet.id}.json`, JSON.stringify(manifestPayload, null, 2));
  }

  /**
   * Validates, checks Web Crypto SHA-256 integrity, and inspects duplicates/conflicts
   * against local IndexedDB without modifying any stored data.
   */
  async inspectPacketJson(rawJsonText: string): Promise<PacketInspectionResult> {
    const validation = await validateAndVerifyPacketJson(rawJsonText);
    if (!validation.ok) {
      return validation;
    }

    let rawPayloadForReverify: unknown;
    if (validation.bundle.schemaVersion === 'v2') {
      try {
        const parsed = JSON.parse(rawJsonText) as { payload?: unknown };
        rawPayloadForReverify = parsed.payload;
      } catch {
        return { ok: false, code: 'INVALID_JSON', error: 'Packet file is not valid JSON.' };
      }
    }

    const [packets, lessons, quizzes, quizQuestions] = await Promise.all([
      this.getAllPackets(),
      lessonService.getAllLessons(),
      quizService.getQuizzesFromDb(),
      quizService.getAllQuestionsFromDb(),
    ]);

    const conflicts = detectPacketConflicts(validation.bundle, {
      packets,
      lessons,
      quizzes,
      quizQuestions,
    });

    return {
      ok: true,
      preview: {
        bundle: validation.bundle,
        conflicts,
        inspectedAt: new Date().toISOString(),
        rawPayloadForReverify,
      },
    };
  }

  async inspectPacketFile(file: File): Promise<PacketInspectionResult> {
    if (file.size > MAX_PACKET_BYTES) {
      return {
        ok: false,
        code: 'OVERSIZED',
        error: `Selected file (${(file.size / (1024 * 1024)).toFixed(2)} MB) exceeds the ${Math.round(MAX_PACKET_BYTES / (1024 * 1024))} MB maximum packet size.`,
      };
    }
    const text = await file.text();
    return this.inspectPacketJson(text);
  }

  /**
   * Safely imports a previously inspected learning packet into existing IndexedDB v3 stores.
   * - Never overwrites conflicting content unless conflictPolicy === 'overwrite_conflicts'.
   * - Writes lessons, downloadedLessons/downloads, quizzes, and quizQuestions first.
   * - Writes packet metadata to `packets` ONLY AFTER all content records succeed.
   * - Preserves all existing student progress, quiz attempts, and adaptive recommendations.
   * - NEVER adds received packets to `syncQueue`.
   */
  async importVerifiedPacket(
    preview: PacketImportPreview,
    options?: ImportPacketOptions
  ): Promise<PacketImportResult> {
    const { bundle } = preview;
    const packetCore = bundle.payload.packet;
    const conflictPolicy: PacketConflictPolicy = options?.conflictPolicy ?? 'abort';
    const receivedVia = options?.receivedVia ?? 'file_import';

    // Defense-in-depth SHA-256 re-verification right before persisting v2 bundles
    if (bundle.schemaVersion === 'v2' && bundle.declaredSha256) {
      const targetPayload = preview.rawPayloadForReverify ?? bundle.payload;
      const recheck = await verifyCanonicalSha256(targetPayload, bundle.declaredSha256);
      if (!recheck.valid) {
        return {
          imported: false,
          status: 'integrity_failed',
          packetId: packetCore.id,
          packetTitle: packetCore.title,
          digest: bundle.computedSha256,
          lessonsSaved: 0,
          lessonsSkipped: bundle.payload.lessons.length,
          quizzesSaved: 0,
          quizzesSkipped: bundle.payload.quizzes.length,
          questionsSaved: 0,
          questionsSkipped: bundle.payload.quizQuestions.length,
          message: recheck.error ?? 'SHA-256 integrity re-verification failed. Nothing was saved.',
        };
      }
    }

    // Recompute conflicts against live IndexedDB state to prevent TOCTOU drift since preview
    const [existingPackets, existingLessons, existingQuizzes, existingQuestions] =
      await Promise.all([
        this.getAllPackets(),
        lessonService.getAllLessons(),
        quizService.getQuizzesFromDb(),
        quizService.getAllQuestionsFromDb(),
      ]);

    const liveConflicts = detectPacketConflicts(bundle, {
      packets: existingPackets,
      lessons: existingLessons,
      quizzes: existingQuizzes,
      quizQuestions: existingQuestions,
    });

    if (liveConflicts.isDuplicatePacket && conflictPolicy !== 'overwrite_conflicts') {
      return {
        imported: false,
        status: 'duplicate_skipped',
        packetId: packetCore.id,
        packetTitle: packetCore.title,
        digest: bundle.computedSha256,
        lessonsSaved: 0,
        lessonsSkipped: bundle.payload.lessons.length,
        quizzesSaved: 0,
        quizzesSkipped: bundle.payload.quizzes.length,
        questionsSaved: 0,
        questionsSkipped: bundle.payload.quizQuestions.length,
        message: liveConflicts.duplicateReason ?? 'This packet is already installed locally.',
      };
    }

    if (liveConflicts.requiresOverwriteConfirmation && conflictPolicy === 'abort') {
      return {
        imported: false,
        status: 'confirmation_required',
        packetId: packetCore.id,
        packetTitle: packetCore.title,
        digest: bundle.computedSha256,
        lessonsSaved: 0,
        lessonsSkipped: bundle.payload.lessons.length,
        quizzesSaved: 0,
        quizzesSkipped: bundle.payload.quizzes.length,
        questionsSaved: 0,
        questionsSkipped: bundle.payload.quizQuestions.length,
        message:
          'This packet conflicts with existing local content. Confirm whether to overwrite or skip conflicting items.',
      };
    }

    const adapter = await storageService.getAdapter();
    const overwrite = conflictPolicy === 'overwrite_conflicts';
    const now = new Date().toISOString();

    const conflictingLessonIds = new Set(liveConflicts.conflictingLessons.map((c) => c.id));
    const identicalLessonIds = new Set(liveConflicts.identicalLessonIds);
    const conflictingQuizIds = new Set(liveConflicts.conflictingQuizzes.map((c) => c.id));
    const identicalQuizIds = new Set(liveConflicts.identicalQuizIds);
    const conflictingQuestionIds = new Set(liveConflicts.conflictingQuestions.map((c) => c.id));
    const identicalQuestionIds = new Set(liveConflicts.identicalQuestionIds);

    const existingDownloaded = await lessonService.getDownloadedMaterials();
    const existingDownloadedIds = new Set(existingDownloaded.map((d) => d.lessonId));

    let lessonsSaved = 0;
    let lessonsSkipped = 0;
    let quizzesSaved = 0;
    let quizzesSkipped = 0;
    let questionsSaved = 0;
    let questionsSkipped = 0;

    // 1. Save lessons (`materials` + `downloadedLessons` + `downloads`)
    const lessonWritePromises: Promise<void>[] = [];
    for (const incomingLesson of bundle.payload.lessons) {
      const isConflict = conflictingLessonIds.has(incomingLesson.id);
      const isIdentical = identicalLessonIds.has(incomingLesson.id);

      if (isConflict && !overwrite) {
        lessonsSkipped += 1;
        continue;
      }

      if (isIdentical && !overwrite) {
        // Content is identical; ensure it is cached offline if not already downloaded
        if (!existingDownloadedIds.has(incomingLesson.id)) {
          const fullRecord: DownloadedLessonRecord = {
            id: incomingLesson.id,
            lesson: incomingLesson,
            downloadedAt: now,
            sizeKB: incomingLesson.sizeKB,
            packetVersion: packetCore.version,
            cachedAssetUrls: [],
          };
          const metaRecord: DownloadedMaterialRecord = {
            lessonId: incomingLesson.id,
            downloadedAt: now,
            sizeKB: incomingLesson.sizeKB,
            packetVersion: packetCore.version,
          };
          lessonWritePromises.push(
            adapter.put('downloadedLessons', incomingLesson.id, fullRecord),
            adapter.put('downloads', incomingLesson.id, metaRecord)
          );
          lessonsSaved += 1;
        } else {
          lessonsSkipped += 1;
        }
        continue;
      }

      const storedLesson: Lesson = {
        ...incomingLesson,
        origin: 'local',
      };
      const fullRecord: DownloadedLessonRecord = {
        id: storedLesson.id,
        lesson: storedLesson,
        downloadedAt: now,
        sizeKB: storedLesson.sizeKB,
        packetVersion: packetCore.version,
        cachedAssetUrls: [],
      };
      const metaRecord: DownloadedMaterialRecord = {
        lessonId: storedLesson.id,
        downloadedAt: now,
        sizeKB: storedLesson.sizeKB,
        packetVersion: packetCore.version,
      };
      lessonWritePromises.push(
        adapter.put('materials', storedLesson.id, storedLesson),
        adapter.put('downloadedLessons', storedLesson.id, fullRecord),
        adapter.put('downloads', storedLesson.id, metaRecord)
      );
      lessonsSaved += 1;
    }

    // 2. Save quizzes (`quizzes`)
    const quizWritePromises: Promise<void>[] = [];
    for (const incomingQuiz of bundle.payload.quizzes) {
      const isConflict = conflictingQuizIds.has(incomingQuiz.id);
      const isIdentical = identicalQuizIds.has(incomingQuiz.id);

      if ((isConflict || isIdentical) && !overwrite) {
        quizzesSkipped += 1;
        continue;
      }

      const storedQuiz: Quiz = {
        ...incomingQuiz,
        origin: 'local',
      };
      quizWritePromises.push(adapter.put('quizzes', storedQuiz.id, storedQuiz));
      quizzesSaved += 1;
    }

    // 3. Save questions (`quizQuestions` with origin: 'local' so ensureQuizzesSeeded preserves them)
    const questionWritePromises: Promise<void>[] = [];
    for (const incomingQuestion of bundle.payload.quizQuestions) {
      const isConflict = conflictingQuestionIds.has(incomingQuestion.id);
      const isIdentical = identicalQuestionIds.has(incomingQuestion.id);

      if ((isConflict || isIdentical) && !overwrite) {
        questionsSkipped += 1;
        continue;
      }

      const storedQuestion: StoredQuizQuestion = {
        ...incomingQuestion,
        origin: 'local',
      };
      questionWritePromises.push(adapter.put('quizQuestions', storedQuestion.id, storedQuestion));
      questionsSaved += 1;
    }

    // Wait for ALL imported content records to commit cleanly before writing packet metadata
    await Promise.all([...lessonWritePromises, ...quizWritePromises, ...questionWritePromises]);

    const hadSkippedConflicts =
      !overwrite &&
      (conflictingLessonIds.size > 0 ||
        conflictingQuizIds.size > 0 ||
        conflictingQuestionIds.size > 0);

    // 4. Write packet metadata ONLY AFTER all imported records succeeded
    const shouldWritePacketMeta =
      !liveConflicts.hasSamePacketIdDifferentContent || overwrite;

    if (shouldWritePacketMeta) {
      const savedPacketRecord: LearningPacket = {
        id: packetCore.id,
        title: packetCore.title,
        subjectId: packetCore.subjectId,
        lessonIds: packetCore.lessonIds,
        quizIds: packetCore.quizIds,
        questionCount: packetCore.questionCount,
        version: packetCore.version,
        totalSizeKB: packetCore.totalSizeKB,
        createdAt: packetCore.createdAt,
        status: 'cached_offline',
        origin: 'local',
        contentSha256: bundle.computedSha256,
        receivedVia,
        receivedAt: now,
        schemaVersion: bundle.schemaVersion,
      };
      await adapter.put('packets', savedPacketRecord.id, savedPacketRecord);
    }

    // 5. Log local audit activity (NEVER enqueue received packets into syncQueue)
    try {
      await progressService.logActivity({
        actorRole: options?.actorRole ?? 'student',
        actorName: options?.actorName ?? 'Offline Transfer',
        category: 'download',
        description: {
          en: `Imported offline packet "${packetCore.title}" (${lessonsSaved} lessons, ${quizzesSaved} quizzes, ${questionsSaved} questions)`,
          kn: `ಆಫ್‌ಲೈನ್ ಪ್ಯಾಕೆಟ್ "${packetCore.title}" ಆಮದು ಮಾಡಲಾಗಿದೆ (${lessonsSaved} ಪಾಠಗಳು, ${quizzesSaved} ರಸಪ್ರಶ್ನೆಗಳು)`,
          hi: `ऑफ़लाइन पैकेट "${packetCore.title}" आयात किया गया (${lessonsSaved} पाठ, ${quizzesSaved} प्रश्नोत्तरी)`,
        },
      });
    } catch {
      // Activity log is non-critical; imported content is already safely persisted
    }

    const status = hadSkippedConflicts ? 'imported_partial' : 'imported';
    const message = hadSkippedConflicts
      ? `Imported new content from "${packetCore.title}" (${lessonsSaved} lesson(s), ${quizzesSaved} quiz(zes), ${questionsSaved} question(s)). Conflicting local items were preserved.`
      : `Successfully imported "${packetCore.title}" (${lessonsSaved} lesson(s), ${quizzesSaved} quiz(zes), ${questionsSaved} question(s)).`;

    return {
      imported: true,
      status,
      packetId: packetCore.id,
      packetTitle: packetCore.title,
      digest: bundle.computedSha256,
      lessonsSaved,
      lessonsSkipped,
      quizzesSaved,
      quizzesSkipped,
      questionsSaved,
      questionsSkipped,
      message,
    };
  }
}

export const packetService = new PacketService();
