import assert from 'node:assert/strict';
import { lessonService } from '../src/modules/curriculum/lessonService';
import {
  canonicalizeJson,
  computeCanonicalSha256,
  computeSha256Hex,
  constantTimeHexEqual,
  PacketCryptoUnavailableError,
  verifyCanonicalSha256,
} from '../src/modules/packets/packetCrypto';
import { packetService, SAMPLE_PACKETS } from '../src/modules/packets/packetService';
import {
  MAX_PACKET_BYTES,
  PACKET_SCHEMA_V1,
  PACKET_SCHEMA_V2,
  validateAndVerifyPacketJson,
} from '../src/modules/packets/packetValidation';
import { progressService } from '../src/modules/progress/progressService';
import { quizService } from '../src/modules/quiz/quizService';
import { ALL_STORES, StorageAdapter, StoreName } from '../src/modules/storage/StorageAdapter';
import { storageService } from '../src/modules/storage/storageService';
import { syncService } from '../src/modules/sync/syncService';
import { Lesson, Quiz, StoredQuizQuestion } from '../src/types/domain';

class RecordingMemoryAdapter implements StorageAdapter {
  readonly engineName = 'IndexedDB' as const;
  private stores = new Map<StoreName, Map<string, unknown>>();
  public writeLog: Array<{ store: StoreName; key: string }> = [];
  public failOnPut: ((store: StoreName, key: string) => boolean) | null = null;

  async init(): Promise<void> {
    for (const store of ALL_STORES) {
      if (!this.stores.has(store)) {
        this.stores.set(store, new Map());
      }
    }
  }

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    const val = this.stores.get(store)?.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async getAll<T>(store: StoreName): Promise<T[]> {
    return Array.from(this.stores.get(store)?.values() ?? []).map((v) => structuredClone(v) as T);
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    if (this.failOnPut && this.failOnPut(store, key)) {
      throw new Error(`Simulated write failure on ${store}:${key}`);
    }
    if (!this.stores.has(store)) {
      this.stores.set(store, new Map());
    }
    this.writeLog.push({ store, key });
    this.stores.get(store)!.set(key, structuredClone(value));
  }

  async delete(store: StoreName, key: string): Promise<void> {
    this.stores.get(store)?.delete(key);
  }

  async clear(store: StoreName): Promise<void> {
    this.stores.get(store)?.clear();
  }

  async count(store: StoreName): Promise<number> {
    return this.stores.get(store)?.size ?? 0;
  }
}

async function runTests() {
  // 1. Canonical JSON determinism & SHA-256 vector
  const objA = { b: 1, a: { y: true, x: 'hello', z: undefined }, c: [-0, 2, undefined] };
  const objB = { c: [0, 2, null], a: { x: 'hello', y: true }, b: 1 };
  assert.equal(canonicalizeJson(objA), canonicalizeJson(objB), 'Canonical JSON must be deterministic');
  const abcHash = await computeSha256Hex('abc');
  assert.equal(
    abcHash,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'SHA-256 of "abc" must match NIST test vector'
  );
  const hashA = await computeCanonicalSha256(objA);
  const hashB = await computeCanonicalSha256(objB);
  assert.equal(hashA, hashB);
  assert.equal(constantTimeHexEqual(hashA, hashB.toUpperCase()), true);
  assert.equal(constantTimeHexEqual(hashA, '0'.repeat(64)), false);
  const verOk = await verifyCanonicalSha256(objB, hashA);
  assert.equal(verOk.valid, true);
  const verBad = await verifyCanonicalSha256({ ...objB, b: 2 }, hashA);
  assert.equal(verBad.valid, false);

  assert.throws(() => canonicalizeJson({ n: Number.NaN }), /non-finite/i);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeJson(cyclic), /Circular/i);

  // 2. Fail safely when crypto.subtle is unavailable
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) },
    configurable: true,
    writable: true,
  });
  try {
    await assert.rejects(() => computeSha256Hex('test'), PacketCryptoUnavailableError);
    const unavailableRes = await verifyCanonicalSha256({ a: 1 }, hashA);
    assert.equal(unavailableRes.valid, false);
    assert.match(unavailableRes.error ?? '', /Web Crypto SHA-256 is unavailable/i);
  } finally {
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    }
  }

  // 3. Seed Device A and verify built-in sample packets export cleanly as v2
  const deviceA = new RecordingMemoryAdapter();
  await deviceA.init();
  storageService.setAdapterForTesting(deviceA);
  await lessonService.ensureSubjectsSeeded();
  await quizService.ensureQuizzesSeeded();

  const sampleLessons = await lessonService.getAllLessons();
  const sampleQuizzes = await quizService.getQuizzesFromDb();
  const sampleQuestions = await quizService.getAllQuestionsFromDb();

  for (const samplePkt of SAMPLE_PACKETS) {
    const bundle = await packetService.buildVerifiedPacketV2(
      samplePkt,
      sampleLessons,
      sampleQuizzes,
      sampleQuestions
    );
    assert.equal(bundle.schema, PACKET_SCHEMA_V2);
    assert.equal(bundle.integrity.algorithm, 'SHA-256');
    assert.ok(bundle.payload.lessons.length === 4, `Expected 4 lessons in ${samplePkt.id}`);
    assert.ok(bundle.payload.quizzes.length >= 1, `Expected linked quizzes in ${samplePkt.id}`);
    assert.ok(
      bundle.payload.quizQuestions.length > 0,
      `Expected linked adaptive questions in ${samplePkt.id}`
    );
    const serialized = packetService.serializeVerifiedPacketV2(bundle);
    const validated = await validateAndVerifyPacketJson(serialized);
    assert.equal(validated.ok, true, `Sample packet ${samplePkt.id} must validate cleanly`);
  }

  // 4. Create custom lesson + quiz + adaptive question on Device A, plus private student progress (must NEVER export)
  const customLesson: Lesson = {
    id: 'lesson-local-decimals-01',
    subjectId: 'math',
    grade: 7,
    topic: { en: 'Decimals', kn: 'ದಶಮಾಂಶಗಳು', hi: 'दशमलव' },
    topicKey: 'decimals',
    title: { en: 'Place Value in Decimals', kn: 'ದಶಮಾಂಶ ಸ್ಥಾನ ಮೌಲ್ಯ', hi: 'दशमलव में स्थानीय मान' },
    summary: { en: 'Learn tenths and hundredths offline.', kn: 'ದಶಾಂಶ ಕಲಿಯಿರಿ.', hi: 'दशांश सीखें।' },
    estimatedMinutes: 15,
    sizeKB: 42,
    sections: [
      {
        heading: { en: 'Tenths', kn: 'ದಶಾಂಶ', hi: 'दशांश' },
        body: { en: '0.1 equals one tenth (1/10).', kn: '0.1 ಎಂದರೆ 1/10.', hi: '0.1 का अर्थ 1/10 है।' },
        keyTakeaway: { en: 'Move right for smaller parts.', kn: 'ಬಲಕ್ಕೆ ಸಣ್ಣ ಭಾಗಗಳು.', hi: 'दाएँ छोटे भाग होते हैं।' },
      },
    ],
    origin: 'local',
    authoredLanguage: 'en',
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
  };
  await deviceA.put('materials', customLesson.id, customLesson);

  const customQuestion: StoredQuizQuestion = {
    id: 'q-local-dec-1',
    quizId: 'quiz-local-decimals-01',
    subjectId: 'math',
    lessonId: customLesson.id,
    orderIndex: 0,
    topicKey: 'decimals',
    topicLabel: { en: 'Decimals', kn: 'ದಶಮಾಂಶಗಳು', hi: 'दशमलव' },
    difficulty: 'Easy',
    language: 'en',
    languages: ['en', 'kn', 'hi'],
    prompt: { en: 'What is 3/10 as a decimal?', kn: '3/10 ದಶಮಾಂಶ ರೂಪ?', hi: '3/10 का दशमलव रूप?' },
    options: [
      { en: '0.3', kn: '0.3', hi: '0.3' },
      { en: '0.03', kn: '0.03', hi: '0.03' },
      { en: '3.0', kn: '3.0', hi: '3.0' },
    ],
    correctIndex: 0,
    explanation: { en: 'Three tenths is written 0.3.', kn: 'ಮೂರು ದಶಾಂಶ 0.3.', hi: 'तीन दशांश 0.3 है।' },
    origin: 'local',
    createdAt: '2026-06-01T10:05:00.000Z',
  };
  const customAdaptiveQuestion: StoredQuizQuestion = {
    ...customQuestion,
    id: 'q-local-dec-adaptive-2',
    quizId: 'teacher-bank',
    difficulty: 'Medium',
    prompt: { en: 'What is 25/100 as a decimal?', kn: '25/100?', hi: '25/100?' },
    options: [
      { en: '0.25', kn: '0.25', hi: '0.25' },
      { en: '2.5', kn: '2.5', hi: '2.5' },
    ],
    correctIndex: 0,
  };
  const customQuiz: Quiz = {
    id: 'quiz-local-decimals-01',
    subjectId: 'math',
    lessonId: customLesson.id,
    grade: 7,
    title: { en: 'Decimals Quick Check', kn: 'ದಶಮಾಂಶ ಪರೀಕ್ಷೆ', hi: 'दशमलव जाँच' },
    description: { en: 'Practice tenths.', kn: 'ಅಭ್ಯಾಸ.', hi: 'अभ्यास।' },
    questions: [customQuestion],
    origin: 'local',
  };
  await deviceA.put('quizzes', customQuiz.id, customQuiz);
  await deviceA.put('quizQuestions', customQuestion.id, customQuestion);
  await deviceA.put('quizQuestions', customAdaptiveQuestion.id, customAdaptiveQuestion);

  // Add sensitive/private records on Device A to prove none leak into exported bundle
  await progressService.markLessonCompleted('student-secret-1', 'math-fractions-01');
  await syncService.enqueueLocalMutation({
    entityType: 'progress',
    entityId: 'math-fractions-01',
    action: 'update',
    summary: 'SECRET_SYNC_EVENT',
    payload: { studentId: 'student-secret-1', pin: '999888' },
  });

  const localPkt = await packetService.createLocalPacket(
    'Grade 7 Decimals Bundle',
    'math',
    [customLesson],
    [customQuiz],
    2
  );
  const v2Bundle = await packetService.buildVerifiedPacketV2(
    localPkt,
    await lessonService.getAllLessons(),
    await quizService.getQuizzesFromDb(),
    await quizService.getAllQuestionsFromDb(),
    { senderLabel: 'Teacher Asha' }
  );
  const v2Json = packetService.serializeVerifiedPacketV2(v2Bundle);

  assert.equal(v2Bundle.payload.lessons.length, 1);
  assert.equal(v2Bundle.payload.quizzes.length, 1);
  assert.equal(v2Bundle.payload.quizQuestions.length, 2, 'Should include quiz + adaptive question');
  for (const forbidden of [
    'student-secret-1',
    'SECRET_SYNC_EVENT',
    '999888',
    'passwordHash',
    'pw_session',
    'syncQueue',
    'quizAttempts',
  ]) {
    assert.equal(v2Json.includes(forbidden), false, `Export leaked forbidden token: ${forbidden}`);
  }

  // 5. Corrupted packet rejection
  const tamperedContent = v2Json.replace('Place Value in Decimals', 'Place Value in TAMPERED');
  const tamperedRes = await validateAndVerifyPacketJson(tamperedContent);
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.code, 'INTEGRITY_MISMATCH');

  const flippedDigestObj = JSON.parse(v2Json);
  const firstChar = flippedDigestObj.integrity.digest[0] === 'a' ? 'b' : 'a';
  flippedDigestObj.integrity.digest = firstChar + flippedDigestObj.integrity.digest.slice(1);
  const flippedRes = await validateAndVerifyPacketJson(JSON.stringify(flippedDigestObj));
  assert.equal(flippedRes.ok, false);
  assert.equal(flippedRes.code, 'INTEGRITY_MISMATCH');

  const badSummaryObj = JSON.parse(v2Json);
  badSummaryObj.summary.lessonCount = 99;
  const badSummaryRes = await validateAndVerifyPacketJson(JSON.stringify(badSummaryObj));
  assert.equal(badSummaryRes.ok, false);
  assert.equal(badSummaryRes.code, 'INVALID_STRUCTURE');

  // 6. Invalid & sensitive-field packet rejections
  const expectValidationError = async (input: string, expectedCode: string) => {
    const res = await validateAndVerifyPacketJson(input);
    assert.equal(res.ok, false, `Expected failure code ${expectedCode}`);
    assert.equal(res.code, expectedCode);
  };

  await expectValidationError('', 'INVALID_JSON');
  await expectValidationError('{not-json', 'INVALID_JSON');
  await expectValidationError(
    JSON.stringify({ schema: 'unknown.v9', exportedAt: new Date().toISOString() }),
    'UNSUPPORTED_SCHEMA'
  );
  const injectedSensitive = JSON.parse(v2Json);
  injectedSensitive.syncQueue = [{ id: 'evt_1' }];
  await expectValidationError(JSON.stringify(injectedSensitive), 'SENSITIVE_DATA_REJECTED');

  const injectedHashKey = JSON.parse(v2Json);
  injectedHashKey.payload.passwordHash = 'scrypt$bad';
  await expectValidationError(JSON.stringify(injectedHashKey), 'SENSITIVE_DATA_REJECTED');

  // Invalid field inside re-signed v2 payload
  const badGradePayload = structuredClone(v2Bundle.payload);
  badGradePayload.lessons[0].grade = 15;
  const badGradePacket = {
    ...v2Bundle,
    integrity: { algorithm: 'SHA-256', digest: await computeCanonicalSha256(badGradePayload) },
    payload: badGradePayload,
  };
  await expectValidationError(JSON.stringify(badGradePacket), 'INVALID_STRUCTURE');

  // 7. Oversized packet rejection (> 5 MB)
  const oversizedJson = `{"pad":"${'x'.repeat(MAX_PACKET_BYTES + 128)}"}`;
  const oversizedRes = await validateAndVerifyPacketJson(oversizedJson);
  assert.equal(oversizedRes.ok, false);
  assert.equal(oversizedRes.code, 'OVERSIZED');

  // 8. Setup Device B with existing student progress, quiz attempt, and pending sync event
  const deviceB = new RecordingMemoryAdapter();
  await deviceB.init();
  storageService.setAdapterForTesting(deviceB);
  await lessonService.ensureSubjectsSeeded();
  await quizService.ensureQuizzesSeeded();

  const bProgress = await progressService.markLessonCompleted('student-b', 'math-fractions-01');
  const bQuizzesBefore = await quizService.getQuizzesFromDb();
  const bAttempt = await quizService.submitQuizAttempt(bQuizzesBefore[0], 'student-b', {
    [bQuizzesBefore[0].questions[0].id]: bQuizzesBefore[0].questions[0].correctIndex,
  });
  await syncService.enqueueLocalMutation({
    entityType: 'quiz_attempt',
    entityId: bAttempt.id,
    action: 'create',
    summary: 'Existing offline attempt',
    payload: bAttempt,
  });
  const syncCountBefore = (await syncService.getQueuedItems()).length;
  assert.equal(syncCountBefore, 1);

  // 9. Inspect & import verified v2 packet onto Device B
  const inspection = await packetService.inspectPacketJson(v2Json);
  assert.equal(inspection.ok, true);
  assert.equal(inspection.preview.bundle.integrityStatus, 'verified_sha256');
  assert.equal(inspection.preview.conflicts.isDuplicatePacket, false);
  assert.equal(inspection.preview.conflicts.requiresOverwriteConfirmation, false);
  assert.deepEqual(inspection.preview.conflicts.newLessonIds, [customLesson.id]);
  assert.deepEqual(inspection.preview.conflicts.newQuizIds, [customQuiz.id]);
  assert.equal(inspection.preview.conflicts.newQuestionIds.length, 2);

  deviceB.writeLog = [];
  const importRes = await packetService.importVerifiedPacket(inspection.preview, {
    conflictPolicy: 'abort',
    receivedVia: 'file_import',
    actorRole: 'student',
    actorName: 'Student B',
  });
  assert.equal(importRes.imported, true);
  assert.equal(importRes.status, 'imported');
  assert.equal(importRes.lessonsSaved, 1);
  assert.equal(importRes.quizzesSaved, 1);
  assert.equal(importRes.questionsSaved, 2);

  // Verify packet metadata was written STRICTLY AFTER all lessons, downloads, quizzes, and questions
  const packetWriteIdx = deviceB.writeLog.findIndex((w) => w.store === 'packets');
  assert.ok(packetWriteIdx > 0, 'Packet metadata must be written after content writes');
  const contentStores = new Set<StoreName>([
    'materials',
    'downloadedLessons',
    'downloads',
    'quizzes',
    'quizQuestions',
  ]);
  for (let i = packetWriteIdx + 1; i < deviceB.writeLog.length; i += 1) {
    assert.equal(
      contentStores.has(deviceB.writeLog[i].store),
      false,
      `Content store ${deviceB.writeLog[i].store} was written after packet metadata!`
    );
  }

  // Verify offline readability & survival across ensureQuizzesSeeded()
  const bLessonsAfter = await lessonService.getAllLessons();
  assert.ok(bLessonsAfter.some((l) => l.id === customLesson.id));
  const bDownloadedAfter = await lessonService.getDownloadedMaterials();
  assert.ok(bDownloadedAfter.some((d) => d.lessonId === customLesson.id));
  await quizService.ensureQuizzesSeeded();
  const bQuizzesAfter = await quizService.getQuizzesFromDb();
  const importedQuiz = bQuizzesAfter.find((q) => q.id === customQuiz.id);
  assert.ok(importedQuiz, 'Imported quiz must persist after ensureQuizzesSeeded');
  assert.equal(importedQuiz.questions.length, 1);
  const bQuestionsAfter = await quizService.getAllQuestionsFromDb();
  const importedAdaptive = bQuestionsAfter.find((q) => q.id === customAdaptiveQuestion.id);
  assert.ok(importedAdaptive && importedAdaptive.origin === 'local');

  // Verify existing progress, quiz attempts, and syncQueue are untouched (zero new syncQueue items!)
  const bProgressAfter = await progressService.getStudentLessonProgress('student-b');
  assert.equal(bProgressAfter.length, 1);
  assert.equal(bProgressAfter[0].completedAt, bProgress.completedAt);
  const bAttemptsAfter = await quizService.getAttemptsForStudent('student-b');
  assert.equal(bAttemptsAfter.length, 1);
  assert.equal(bAttemptsAfter[0].id, bAttempt.id);
  assert.equal((await syncService.getQueuedItems()).length, syncCountBefore, 'syncQueue must NOT grow on packet import');

  // 10. Duplicate packet detection
  const dupInspect = await packetService.inspectPacketJson(v2Json);
  assert.equal(dupInspect.ok, true);
  assert.equal(dupInspect.preview.conflicts.isDuplicatePacket, true);
  deviceB.writeLog = [];
  const dupImport = await packetService.importVerifiedPacket(dupInspect.preview);
  assert.equal(dupImport.imported, false);
  assert.equal(dupImport.status, 'duplicate_skipped');
  assert.equal(deviceB.writeLog.length, 0, 'Duplicate packet must not write to IndexedDB');

  // 11. Conflict detection & explicit overwrite confirmation
  const updatedLesson: Lesson = {
    ...customLesson,
    title: { en: 'Place Value in Decimals (Rev 2)', kn: 'ಪರಿಷ್ಕೃತ 2', hi: 'संशोधित 2' },
    updatedAt: '2026-06-02T10:00:00.000Z',
  };
  const brandNewLesson: Lesson = {
    ...customLesson,
    id: 'lesson-local-decimals-02',
    title: { en: 'Comparing Decimals', kn: 'ಹೋಲಿಕೆ', hi: 'तुलना' },
  };
  const updatedPacketMeta = {
    ...localPkt,
    lessonIds: [updatedLesson.id, brandNewLesson.id],
    version: '2.1.0-local',
  };
  const rev2Bundle = await packetService.buildVerifiedPacketV2(
    updatedPacketMeta,
    [updatedLesson, brandNewLesson],
    [customQuiz],
    [customQuestion, customAdaptiveQuestion]
  );
  const rev2Json = packetService.serializeVerifiedPacketV2(rev2Bundle);
  const rev2Inspect = await packetService.inspectPacketJson(rev2Json);
  assert.equal(rev2Inspect.ok, true);
  assert.equal(rev2Inspect.preview.conflicts.isDuplicatePacket, false);
  assert.equal(rev2Inspect.preview.conflicts.requiresOverwriteConfirmation, true);
  assert.equal(rev2Inspect.preview.conflicts.conflictingLessons.length, 1);
  assert.deepEqual(rev2Inspect.preview.conflicts.newLessonIds, [brandNewLesson.id]);

  // Default abort policy must refuse to overwrite
  const abortRes = await packetService.importVerifiedPacket(rev2Inspect.preview);
  assert.equal(abortRes.imported, false);
  assert.equal(abortRes.status, 'confirmation_required');
  assert.equal(
    (await lessonService.getLessonById(customLesson.id))?.title.en,
    'Place Value in Decimals'
  );

  // skip_conflicts imports only the brand new lesson, keeping existing modified lesson intact
  const skipRes = await packetService.importVerifiedPacket(rev2Inspect.preview, {
    conflictPolicy: 'skip_conflicts',
  });
  assert.equal(skipRes.imported, true);
  assert.equal(skipRes.status, 'imported_partial');
  assert.equal(skipRes.lessonsSaved, 1);
  assert.equal(skipRes.lessonsSkipped, 1);
  assert.equal(
    (await lessonService.getLessonById(customLesson.id))?.title.en,
    'Place Value in Decimals'
  );
  assert.ok(await lessonService.getLessonById(brandNewLesson.id));

  // Explicit overwrite_conflicts replaces conflicting lesson while preserving student progress
  const overwriteInspect = await packetService.inspectPacketJson(rev2Json);
  assert.equal(overwriteInspect.ok, true);
  const overwriteRes = await packetService.importVerifiedPacket(overwriteInspect.preview, {
    conflictPolicy: 'overwrite_conflicts',
  });
  assert.equal(overwriteRes.imported, true);
  assert.equal(
    (await lessonService.getLessonById(customLesson.id))?.title.en,
    'Place Value in Decimals (Rev 2)'
  );
  assert.equal((await progressService.getStudentLessonProgress('student-b')).length, 1);
  assert.equal((await quizService.getAttemptsForStudent('student-b')).length, 1);
  assert.equal((await syncService.getQueuedItems()).length, syncCountBefore);

  // 12. Legacy v1 read-only compatibility
  const legacyV1Lesson: Lesson = {
    ...customLesson,
    id: 'lesson-v1-legacy-01',
    subjectId: 'science',
    topic: { en: 'Magnetism', kn: 'ಕಾಂತತ್ವ', hi: 'चुंबकत्व' },
    topicKey: 'magnetism',
    title: { en: 'Intro to Magnets (v1)', kn: 'ಕಾಂತಗಳು', hi: 'चुंबक परिचय' },
  };
  const legacyV1Json = JSON.stringify({
    schema: PACKET_SCHEMA_V1,
    exportedAt: '2026-02-01T08:00:00.000Z',
    packet: {
      id: 'pkt-legacy-v1-magnets',
      title: 'Legacy Magnets Packet',
      subjectId: 'science',
      lessonIds: [legacyV1Lesson.id],
      version: '1.0.0-local',
      totalSizeKB: 42,
      createdAt: '2026-02-01T08:00:00.000Z',
      status: 'staged_local',
      origin: 'local',
    },
    lessons: [legacyV1Lesson],
  });
  const v1Inspect = await packetService.inspectPacketJson(legacyV1Json);
  assert.equal(v1Inspect.ok, true);
  assert.equal(v1Inspect.preview.bundle.schemaVersion, 'v1');
  assert.equal(v1Inspect.preview.bundle.integrityStatus, 'legacy_v1_unhashed');
  const v1Import = await packetService.importVerifiedPacket(v1Inspect.preview);
  assert.equal(v1Import.imported, true);
  assert.equal(v1Import.lessonsSaved, 1);
  assert.ok(await lessonService.getLessonById(legacyV1Lesson.id));
  assert.equal((await syncService.getQueuedItems()).length, syncCountBefore);

  // 13. Mid-import write failure must NOT commit packet metadata
  const failLesson: Lesson = { ...customLesson, id: 'lesson-fail-atomic-01' };
  const failMeta = {
    ...localPkt,
    id: 'pkt-fail-atomic-01',
    lessonIds: [failLesson.id],
  };
  const failBundle = await packetService.buildVerifiedPacketV2(failMeta, [failLesson], [], []);
  const failInspect = await packetService.inspectPacketJson(
    packetService.serializeVerifiedPacketV2(failBundle)
  );
  assert.equal(failInspect.ok, true);
  deviceB.failOnPut = (store) => store === 'downloadedLessons';
  await assert.rejects(
    () => packetService.importVerifiedPacket(failInspect.preview),
    /Simulated write failure/
  );
  deviceB.failOnPut = null;
  assert.equal(
    await deviceB.get('packets', 'pkt-fail-atomic-01'),
    undefined,
    'Packet metadata must NOT be saved if a content write fails'
  );

  console.log(
    'ALL STAGE 5.4A VERIFIED PACKET TESTS PASSED (crypto, SHA-256, corruption, oversized, sensitive-key guard, v1 compatibility, duplicate/conflict policy, atomic metadata order, progress & syncQueue preservation)'
  );
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
