import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  extractSessionToken,
  isSameOriginRequest,
  readJsonBody,
  requireAuthenticatedSession,
  sendJson,
} from './_lib/auth.js';
import {
  DatabaseConfigError,
  ensureSyncSchema,
  getSql,
  isDatabaseUniqueViolation,
  type SqlClient,
} from './_lib/db.js';
import {
  MAX_SYNC_BATCH_SIZE,
  MAX_SYNC_BODY_BYTES,
  validateStudentSyncEvent,
  type ValidatedAdaptiveRecommendationEvent,
  type ValidatedLessonProgressEvent,
  type ValidatedQuizAttemptEvent,
  type ValidatedSyncEvent,
  type ValidatedTopicProgressEvent,
} from './_lib/syncValidation.js';

interface RejectedSyncEvent {
  id: string | null;
  reason: string;
}

type EventPersistOutcome =
  | { status: 'acknowledged' }
  | { status: 'rejected'; reason: string };

const SAFE_QUERY_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;

function toIsoString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function toNullableIsoString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoString(value);
}

function getQueryParam(req: IncomingMessage, key: string): string | null {
  const rawUrl = req.url;
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const val = parsed.searchParams.get(key);
    return val !== null ? val.trim() : null;
  } catch {
    return null;
  }
}

async function resolveEventIdRace(
  sql: SqlClient,
  eventId: string,
  verifiedStudentId: string
): Promise<EventPersistOutcome> {
  const rows = await sql.query(
    `SELECT user_id FROM sync_events WHERE event_id = $1 LIMIT 1`,
    [eventId]
  );
  const owner = rows[0]?.user_id;
  if (typeof owner === 'string') {
    if (owner === verifiedStudentId) {
      return { status: 'acknowledged' };
    }
    return {
      status: 'rejected',
      reason: 'Event ID conflicts with another student account.',
    };
  }
  return {
    status: 'rejected',
    reason: 'Concurrent synchronization conflict; retained for retry.',
  };
}

async function persistQuizAttemptEvent(
  sql: SqlClient,
  event: ValidatedQuizAttemptEvent,
  verifiedStudentId: string
): Promise<EventPersistOutcome> {
  const { payload } = event;

  let rows: Record<string, unknown>[];
  try {
    rows = await sql.query(
      `
        WITH existing_event AS (
          SELECT user_id
          FROM sync_events
          WHERE event_id = $1
        ),
        existing_attempt AS (
          SELECT student_id
          FROM quiz_attempts
          WHERE id = $6
        ),
        ins_event AS (
          INSERT INTO sync_events (
            event_id,
            user_id,
            entity_type,
            entity_id,
            action,
            client_created_at
          )
          SELECT $1, $2, 'quiz_attempt', $3, $4, $5::timestamptz
          WHERE NOT EXISTS (SELECT 1 FROM existing_event)
            AND NOT EXISTS (SELECT 1 FROM existing_attempt WHERE student_id <> $2)
          RETURNING event_id
        ),
        ins_attempt AS (
          INSERT INTO quiz_attempts (
            id,
            student_id,
            quiz_id,
            subject_id,
            score,
            total_questions,
            percentage,
            answers,
            topic_results,
            mode,
            target_difficulty,
            submitted_at,
            synced_at,
            source_event_id
          )
          SELECT
            $6,
            $2,
            $7,
            $8,
            $9,
            $10,
            $11,
            $12::jsonb,
            $13::jsonb,
            $14,
            $15,
            $16::timestamptz,
            NOW(),
            $1
          FROM ins_event
          WHERE NOT EXISTS (SELECT 1 FROM existing_attempt)
          RETURNING id
        )
        SELECT
          EXISTS (SELECT 1 FROM existing_event WHERE user_id = $2) AS already_synced_by_owner,
          EXISTS (SELECT 1 FROM existing_event WHERE user_id <> $2) AS event_id_conflict,
          EXISTS (SELECT 1 FROM existing_attempt WHERE student_id <> $2) AS attempt_id_conflict,
          EXISTS (SELECT 1 FROM ins_event) AS inserted_event,
          EXISTS (SELECT 1 FROM ins_attempt) AS inserted_attempt
      `,
      [
        event.eventId,
        verifiedStudentId,
        event.entityId,
        event.action,
        event.clientCreatedAt,
        payload.id,
        payload.quizId,
        payload.subjectId,
        payload.score,
        payload.totalQuestions,
        payload.percentage,
        JSON.stringify(payload.answers),
        JSON.stringify(payload.topicResults),
        payload.mode,
        payload.targetDifficulty,
        payload.submittedAt,
      ]
    );
  } catch (error) {
    if (!isDatabaseUniqueViolation(error)) {
      throw error;
    }
    // Statement rolled back atomically on concurrent PK collision (zero orphans).
    // Check event_id first, then attempt_id ownership to classify the outcome safely.
    const eventOutcome = await resolveEventIdRace(sql, event.eventId, verifiedStudentId);
    if (eventOutcome.status === 'acknowledged') {
      return eventOutcome;
    }
    if (eventOutcome.reason.includes('another student account')) {
      return eventOutcome;
    }

    const attemptRows = await sql.query(
      `SELECT student_id FROM quiz_attempts WHERE id = $1 LIMIT 1`,
      [payload.id]
    );
    const attemptOwner = attemptRows[0]?.student_id;
    if (typeof attemptOwner === 'string' && attemptOwner !== verifiedStudentId) {
      return { status: 'rejected', reason: 'Quiz attempt ID belongs to another student account.' };
    }

    return eventOutcome;
  }

  const result = rows[0];
  if (!result) {
    return { status: 'rejected', reason: 'Database write did not return a confirmation row.' };
  }

  if (result.already_synced_by_owner || result.inserted_event) {
    return { status: 'acknowledged' };
  }
  if (result.event_id_conflict) {
    return { status: 'rejected', reason: 'Event ID conflicts with another student account.' };
  }
  if (result.attempt_id_conflict) {
    return { status: 'rejected', reason: 'Quiz attempt ID belongs to another student account.' };
  }

  return {
    status: 'rejected',
    reason: 'Concurrent synchronization conflict; retained for retry.',
  };
}

async function persistLessonProgressEvent(
  sql: SqlClient,
  event: ValidatedLessonProgressEvent,
  verifiedStudentId: string
): Promise<EventPersistOutcome> {
  const { payload } = event;
  const rows = await sql.query(
    `
      WITH existing_event AS (
        SELECT user_id
        FROM sync_events
        WHERE event_id = $1
      ),
      ins_event AS (
        INSERT INTO sync_events (
          event_id,
          user_id,
          entity_type,
          entity_id,
          action,
          client_created_at
        )
        SELECT $1, $2, 'progress', $3, $4, $5::timestamptz
        WHERE NOT EXISTS (SELECT 1 FROM existing_event)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
      ),
      upsert_progress AS (
        INSERT INTO lesson_progress (
          student_id,
          lesson_id,
          status,
          completion_percent,
          last_viewed_at,
          completed_at,
          updated_at,
          source_event_id
        )
        SELECT $2, $6, $7, $8, $9::timestamptz, $10::timestamptz, NOW(), $1
        FROM ins_event
        ON CONFLICT (student_id, lesson_id) DO UPDATE SET
          status = CASE
            WHEN lesson_progress.status = 'completed' OR EXCLUDED.status = 'completed' THEN 'completed'
            WHEN lesson_progress.status = 'in_progress' OR EXCLUDED.status = 'in_progress' THEN 'in_progress'
            ELSE 'not_started'
          END,
          completion_percent = GREATEST(lesson_progress.completion_percent, EXCLUDED.completion_percent),
          last_viewed_at = GREATEST(lesson_progress.last_viewed_at, EXCLUDED.last_viewed_at),
          completed_at = COALESCE(
            LEAST(lesson_progress.completed_at, EXCLUDED.completed_at),
            lesson_progress.completed_at,
            EXCLUDED.completed_at
          ),
          updated_at = NOW(),
          source_event_id = EXCLUDED.source_event_id
        RETURNING lesson_id
      )
      SELECT
        EXISTS (SELECT 1 FROM existing_event WHERE user_id = $2) AS already_synced_by_owner,
        EXISTS (SELECT 1 FROM existing_event WHERE user_id <> $2) AS event_id_conflict,
        EXISTS (SELECT 1 FROM ins_event) AS inserted_event,
        EXISTS (SELECT 1 FROM upsert_progress) AS upserted
    `,
    [
      event.eventId,
      verifiedStudentId,
      event.entityId,
      event.action,
      event.clientCreatedAt,
      payload.lessonId,
      payload.status,
      payload.completionPercent,
      payload.lastViewedAt,
      payload.completedAt,
    ]
  );

  const result = rows[0];
  if (!result) {
    return { status: 'rejected', reason: 'Database write did not return a confirmation row.' };
  }
  if (result.already_synced_by_owner || (result.inserted_event && result.upserted)) {
    return { status: 'acknowledged' };
  }
  if (result.event_id_conflict) {
    return { status: 'rejected', reason: 'Event ID conflicts with another student account.' };
  }
  return resolveEventIdRace(sql, event.eventId, verifiedStudentId);
}

async function persistTopicProgressEvent(
  sql: SqlClient,
  event: ValidatedTopicProgressEvent,
  verifiedStudentId: string
): Promise<EventPersistOutcome> {
  const { payload } = event;
  const rows = await sql.query(
    `
      WITH existing_event AS (
        SELECT user_id
        FROM sync_events
        WHERE event_id = $1
      ),
      ins_event AS (
        INSERT INTO sync_events (
          event_id,
          user_id,
          entity_type,
          entity_id,
          action,
          client_created_at
        )
        SELECT $1, $2, 'topic_progress', $3, $4, $5::timestamptz
        WHERE NOT EXISTS (SELECT 1 FROM existing_event)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
      ),
      upsert_topic AS (
        INSERT INTO topic_progress (
          student_id,
          topic_key,
          subject_id,
          topic_label,
          attempts_count,
          questions_answered,
          correct_count,
          accuracy_percent,
          last_practiced_at,
          updated_at,
          source_event_id
        )
        SELECT $2, $6, $7, $8::jsonb, $9, $10, $11, $12, $13::timestamptz, NOW(), $1
        FROM ins_event
        ON CONFLICT (student_id, topic_key) DO UPDATE SET
          subject_id = EXCLUDED.subject_id,
          topic_label = EXCLUDED.topic_label,
          attempts_count = EXCLUDED.attempts_count,
          questions_answered = EXCLUDED.questions_answered,
          correct_count = EXCLUDED.correct_count,
          accuracy_percent = EXCLUDED.accuracy_percent,
          last_practiced_at = EXCLUDED.last_practiced_at,
          updated_at = NOW(),
          source_event_id = EXCLUDED.source_event_id
        WHERE EXCLUDED.last_practiced_at >= topic_progress.last_practiced_at
           OR EXCLUDED.questions_answered > topic_progress.questions_answered
        RETURNING topic_key
      )
      SELECT
        EXISTS (SELECT 1 FROM existing_event WHERE user_id = $2) AS already_synced_by_owner,
        EXISTS (SELECT 1 FROM existing_event WHERE user_id <> $2) AS event_id_conflict,
        EXISTS (SELECT 1 FROM ins_event) AS inserted_event
    `,
    [
      event.eventId,
      verifiedStudentId,
      event.entityId,
      event.action,
      event.clientCreatedAt,
      payload.topicKey,
      payload.subjectId,
      JSON.stringify(payload.topicLabel),
      payload.attemptsCount,
      payload.questionsAnswered,
      payload.correctCount,
      payload.accuracyPercent,
      payload.lastPracticedAt,
    ]
  );

  const result = rows[0];
  if (!result) {
    return { status: 'rejected', reason: 'Database write did not return a confirmation row.' };
  }
  if (result.already_synced_by_owner || result.inserted_event) {
    return { status: 'acknowledged' };
  }
  if (result.event_id_conflict) {
    return { status: 'rejected', reason: 'Event ID conflicts with another student account.' };
  }
  return resolveEventIdRace(sql, event.eventId, verifiedStudentId);
}

async function persistAdaptiveRecommendationEvent(
  sql: SqlClient,
  event: ValidatedAdaptiveRecommendationEvent,
  verifiedStudentId: string
): Promise<EventPersistOutcome> {
  const { payload } = event;
  const rows = await sql.query(
    `
      WITH existing_event AS (
        SELECT user_id
        FROM sync_events
        WHERE event_id = $1
      ),
      ins_event AS (
        INSERT INTO sync_events (
          event_id,
          user_id,
          entity_type,
          entity_id,
          action,
          client_created_at
        )
        SELECT $1, $2, 'adaptive_recommendation', $3, $4, $5::timestamptz
        WHERE NOT EXISTS (SELECT 1 FROM existing_event)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
      ),
      upsert_rec AS (
        INSERT INTO adaptive_recommendations (
          student_id,
          topic_key,
          subject_id,
          topic_label,
          recommended_difficulty,
          previous_difficulty,
          is_weak_topic,
          meets_minimum_question_threshold,
          needs_prerequisite_revision,
          recent_accuracy_percent,
          cumulative_accuracy_percent,
          attempt_count,
          questions_attempted,
          rule_applied,
          recommendation_data,
          generated_at,
          updated_at,
          source_event_id
        )
        SELECT
          $2,
          $6,
          $7,
          $8::jsonb,
          $9,
          $10,
          $11,
          $12,
          $13,
          $14,
          $15,
          $16,
          $17,
          $18,
          $19::jsonb,
          $20::timestamptz,
          NOW(),
          $1
        FROM ins_event
        ON CONFLICT (student_id, topic_key) DO UPDATE SET
          subject_id = EXCLUDED.subject_id,
          topic_label = EXCLUDED.topic_label,
          recommended_difficulty = EXCLUDED.recommended_difficulty,
          previous_difficulty = EXCLUDED.previous_difficulty,
          is_weak_topic = EXCLUDED.is_weak_topic,
          meets_minimum_question_threshold = EXCLUDED.meets_minimum_question_threshold,
          needs_prerequisite_revision = EXCLUDED.needs_prerequisite_revision,
          recent_accuracy_percent = EXCLUDED.recent_accuracy_percent,
          cumulative_accuracy_percent = EXCLUDED.cumulative_accuracy_percent,
          attempt_count = EXCLUDED.attempt_count,
          questions_attempted = EXCLUDED.questions_attempted,
          rule_applied = EXCLUDED.rule_applied,
          recommendation_data = EXCLUDED.recommendation_data,
          generated_at = EXCLUDED.generated_at,
          updated_at = NOW(),
          source_event_id = EXCLUDED.source_event_id
        WHERE EXCLUDED.generated_at >= adaptive_recommendations.generated_at
        RETURNING topic_key
      )
      SELECT
        EXISTS (SELECT 1 FROM existing_event WHERE user_id = $2) AS already_synced_by_owner,
        EXISTS (SELECT 1 FROM existing_event WHERE user_id <> $2) AS event_id_conflict,
        EXISTS (SELECT 1 FROM ins_event) AS inserted_event
    `,
    [
      event.eventId,
      verifiedStudentId,
      event.entityId,
      event.action,
      event.clientCreatedAt,
      payload.topicKey,
      payload.subjectId,
      JSON.stringify(payload.topicLabel),
      payload.recommendedDifficulty,
      payload.previousDifficulty,
      payload.isWeakTopic,
      payload.meetsMinimumQuestionThreshold,
      payload.needsPrerequisiteRevision,
      payload.recentAccuracyPercent,
      payload.cumulativeAccuracyPercent,
      payload.attemptCount,
      payload.questionsAttempted,
      payload.ruleApplied,
      JSON.stringify(payload.recommendationData),
      payload.generatedAt,
    ]
  );

  const result = rows[0];
  if (!result) {
    return { status: 'rejected', reason: 'Database write did not return a confirmation row.' };
  }
  if (result.already_synced_by_owner || result.inserted_event) {
    return { status: 'acknowledged' };
  }
  if (result.event_id_conflict) {
    return { status: 'rejected', reason: 'Event ID conflicts with another student account.' };
  }
  return resolveEventIdRace(sql, event.eventId, verifiedStudentId);
}

async function persistValidatedEvent(
  sql: SqlClient,
  event: ValidatedSyncEvent,
  verifiedStudentId: string
): Promise<EventPersistOutcome> {
  switch (event.entityType) {
    case 'quiz_attempt':
      return persistQuizAttemptEvent(sql, event, verifiedStudentId);
    case 'progress':
      return persistLessonProgressEvent(sql, event, verifiedStudentId);
    case 'topic_progress':
      return persistTopicProgressEvent(sql, event, verifiedStudentId);
    case 'adaptive_recommendation':
      return persistAdaptiveRecommendationEvent(sql, event, verifiedStudentId);
  }
}

async function handleGetSync(
  req: IncomingMessage,
  res: ServerResponse,
  sessionUserId: string,
  sessionRole: 'student' | 'teacher'
): Promise<void> {
  const sql = getSql();

  if (sessionRole === 'student') {
    const [attemptRows, progressRows, topicRows, recRows] = await Promise.all([
      sql.query(
        `
          SELECT id, student_id, quiz_id, subject_id, score, total_questions, percentage,
                 answers, topic_results, mode, target_difficulty, submitted_at, synced_at
          FROM quiz_attempts
          WHERE student_id = $1
          ORDER BY submitted_at DESC
          LIMIT 200
        `,
        [sessionUserId]
      ),
      sql.query(
        `
          SELECT student_id, lesson_id, status, completion_percent, last_viewed_at, completed_at, updated_at
          FROM lesson_progress
          WHERE student_id = $1
          ORDER BY last_viewed_at DESC
          LIMIT 500
        `,
        [sessionUserId]
      ),
      sql.query(
        `
          SELECT student_id, topic_key, subject_id, topic_label, attempts_count,
                 questions_answered, correct_count, accuracy_percent, last_practiced_at, updated_at
          FROM topic_progress
          WHERE student_id = $1
          ORDER BY last_practiced_at DESC
          LIMIT 500
        `,
        [sessionUserId]
      ),
      sql.query(
        `
          SELECT student_id, topic_key, subject_id, topic_label, recommended_difficulty,
                 previous_difficulty, is_weak_topic, meets_minimum_question_threshold,
                 needs_prerequisite_revision, recent_accuracy_percent, cumulative_accuracy_percent,
                 attempt_count, questions_attempted, rule_applied, recommendation_data, generated_at
          FROM adaptive_recommendations
          WHERE student_id = $1
          ORDER BY generated_at DESC
          LIMIT 500
        `,
        [sessionUserId]
      ),
    ]);

    sendJson(res, 200, {
      quizAttempts: attemptRows.map((r) => ({
        id: String(r.id),
        studentId: String(r.student_id),
        quizId: String(r.quiz_id),
        subjectId: String(r.subject_id),
        score: Number(r.score),
        totalQuestions: Number(r.total_questions),
        percentage: Number(r.percentage),
        answers: r.answers,
        topicResults: r.topic_results,
        mode: String(r.mode),
        targetDifficulty: r.target_difficulty ? String(r.target_difficulty) : null,
        submittedAt: toIsoString(r.submitted_at),
        syncedAt: toIsoString(r.synced_at),
      })),
      lessonProgress: progressRows.map((r) => ({
        studentId: String(r.student_id),
        lessonId: String(r.lesson_id),
        status: String(r.status),
        completionPercent: Number(r.completion_percent),
        lastViewedAt: toIsoString(r.last_viewed_at),
        completedAt: toNullableIsoString(r.completed_at),
        updatedAt: toIsoString(r.updated_at),
      })),
      topicProgress: topicRows.map((r) => ({
        studentId: String(r.student_id),
        topicKey: String(r.topic_key),
        subjectId: String(r.subject_id),
        topicLabel: r.topic_label,
        attemptsCount: Number(r.attempts_count),
        questionsAnswered: Number(r.questions_answered),
        correctCount: Number(r.correct_count),
        accuracyPercent: Number(r.accuracy_percent),
        lastPracticedAt: toIsoString(r.last_practiced_at),
        updatedAt: toIsoString(r.updated_at),
      })),
      adaptiveRecommendations: recRows.map((r) => ({
        studentId: String(r.student_id),
        topicKey: String(r.topic_key),
        subjectId: String(r.subject_id),
        topicLabel: r.topic_label,
        recommendedDifficulty: String(r.recommended_difficulty),
        previousDifficulty: String(r.previous_difficulty),
        isWeakTopic: Boolean(r.is_weak_topic),
        meetsMinimumQuestionThreshold: Boolean(r.meets_minimum_question_threshold),
        needsPrerequisiteRevision: Boolean(r.needs_prerequisite_revision),
        recentAccuracyPercent: Number(r.recent_accuracy_percent),
        cumulativeAccuracyPercent: Number(r.cumulative_accuracy_percent),
        attemptCount: Number(r.attempt_count),
        questionsAttempted: Number(r.questions_attempted),
        ruleApplied: String(r.rule_applied),
        recommendationData: r.recommendation_data,
        generatedAt: toIsoString(r.generated_at),
      })),
    });
    return;
  }

  // Teacher read view: strictly scoped to students assigned to this verified teacher.
  const requestedStudentId = getQueryParam(req, 'studentId');
  if (requestedStudentId !== null && requestedStudentId.length > 0) {
    if (!SAFE_QUERY_ID_PATTERN.test(requestedStudentId)) {
      sendJson(res, 400, { error: 'Invalid studentId query parameter.' });
      return;
    }

    const ownedStudent = await sql.query(
      `
        SELECT id
        FROM users
        WHERE id = $1
          AND role = 'student'
          AND teacher_id = $2
        LIMIT 1
      `,
      [requestedStudentId, sessionUserId]
    );

    if (ownedStudent.length === 0) {
      sendJson(res, 404, { error: 'Student not found in your classroom.' });
      return;
    }
  }

  const filterByStudent = Boolean(requestedStudentId && requestedStudentId.length > 0);
  const params = filterByStudent ? [sessionUserId, requestedStudentId] : [sessionUserId];
  const studentFilterClause = filterByStudent ? 'AND u.id = $2' : '';

  const [attemptRows, progressRows, topicRows, recRows] = await Promise.all([
    sql.query(
      `
        SELECT qa.id, qa.student_id, qa.quiz_id, qa.subject_id, qa.score, qa.total_questions,
               qa.percentage, qa.answers, qa.topic_results, qa.mode, qa.target_difficulty,
               qa.submitted_at, qa.synced_at
        FROM quiz_attempts qa
        INNER JOIN users u ON u.id = qa.student_id
        WHERE u.role = 'student'
          AND u.teacher_id = $1
          ${studentFilterClause}
        ORDER BY qa.submitted_at DESC
        LIMIT 500
      `,
      params
    ),
    sql.query(
      `
        SELECT lp.student_id, lp.lesson_id, lp.status, lp.completion_percent,
               lp.last_viewed_at, lp.completed_at, lp.updated_at
        FROM lesson_progress lp
        INNER JOIN users u ON u.id = lp.student_id
        WHERE u.role = 'student'
          AND u.teacher_id = $1
          ${studentFilterClause}
        ORDER BY lp.last_viewed_at DESC
        LIMIT 1000
      `,
      params
    ),
    sql.query(
      `
        SELECT tp.student_id, tp.topic_key, tp.subject_id, tp.topic_label, tp.attempts_count,
               tp.questions_answered, tp.correct_count, tp.accuracy_percent,
               tp.last_practiced_at, tp.updated_at
        FROM topic_progress tp
        INNER JOIN users u ON u.id = tp.student_id
        WHERE u.role = 'student'
          AND u.teacher_id = $1
          ${studentFilterClause}
        ORDER BY tp.last_practiced_at DESC
        LIMIT 1000
      `,
      params
    ),
    sql.query(
      `
        SELECT ar.student_id, ar.topic_key, ar.subject_id, ar.topic_label,
               ar.recommended_difficulty, ar.previous_difficulty, ar.is_weak_topic,
               ar.meets_minimum_question_threshold, ar.needs_prerequisite_revision,
               ar.recent_accuracy_percent, ar.cumulative_accuracy_percent,
               ar.attempt_count, ar.questions_attempted, ar.rule_applied,
               ar.recommendation_data, ar.generated_at
        FROM adaptive_recommendations ar
        INNER JOIN users u ON u.id = ar.student_id
        WHERE u.role = 'student'
          AND u.teacher_id = $1
          ${studentFilterClause}
        ORDER BY ar.generated_at DESC
        LIMIT 1000
      `,
      params
    ),
  ]);

  sendJson(res, 200, {
    quizAttempts: attemptRows.map((r) => ({
      id: String(r.id),
      studentId: String(r.student_id),
      quizId: String(r.quiz_id),
      subjectId: String(r.subject_id),
      score: Number(r.score),
      totalQuestions: Number(r.total_questions),
      percentage: Number(r.percentage),
      answers: r.answers,
      topicResults: r.topic_results,
      mode: String(r.mode),
      targetDifficulty: r.target_difficulty ? String(r.target_difficulty) : null,
      submittedAt: toIsoString(r.submitted_at),
      syncedAt: toIsoString(r.synced_at),
    })),
    lessonProgress: progressRows.map((r) => ({
      studentId: String(r.student_id),
      lessonId: String(r.lesson_id),
      status: String(r.status),
      completionPercent: Number(r.completion_percent),
      lastViewedAt: toIsoString(r.last_viewed_at),
      completedAt: toNullableIsoString(r.completed_at),
      updatedAt: toIsoString(r.updated_at),
    })),
    topicProgress: topicRows.map((r) => ({
      studentId: String(r.student_id),
      topicKey: String(r.topic_key),
      subjectId: String(r.subject_id),
      topicLabel: r.topic_label,
      attemptsCount: Number(r.attempts_count),
      questionsAnswered: Number(r.questions_answered),
      correctCount: Number(r.correct_count),
      accuracyPercent: Number(r.accuracy_percent),
      lastPracticedAt: toIsoString(r.last_practiced_at),
      updatedAt: toIsoString(r.updated_at),
    })),
    adaptiveRecommendations: recRows.map((r) => ({
      studentId: String(r.student_id),
      topicKey: String(r.topic_key),
      subjectId: String(r.subject_id),
      topicLabel: r.topic_label,
      recommendedDifficulty: String(r.recommended_difficulty),
      previousDifficulty: String(r.previous_difficulty),
      isWeakTopic: Boolean(r.is_weak_topic),
      meetsMinimumQuestionThreshold: Boolean(r.meets_minimum_question_threshold),
      needsPrerequisiteRevision: Boolean(r.needs_prerequisite_revision),
      recentAccuracyPercent: Number(r.recent_accuracy_percent),
      cumulativeAccuracyPercent: Number(r.cumulative_accuracy_percent),
      attemptCount: Number(r.attempt_count),
      questionsAttempted: Number(r.questions_attempted),
      ruleApplied: String(r.rule_applied),
      recommendationData: r.recommendation_data,
      generatedAt: toIsoString(r.generated_at),
    })),
  });
}

async function handlePostSync(
  req: IncomingMessage,
  res: ServerResponse,
  verifiedStudentId: string
): Promise<void> {
  const bodyResult = await readJsonBody(req, MAX_SYNC_BODY_BYTES);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { error: bodyResult.error });
    return;
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(bodyResult.data), 'utf8');
  if (serializedBytes > MAX_SYNC_BODY_BYTES) {
    sendJson(res, 413, { error: 'Synchronization batch payload exceeds size limit.' });
    return;
  }

  const rawEvents = bodyResult.data.events;
  if (!Array.isArray(rawEvents)) {
    sendJson(res, 400, { error: 'Request body must include an "events" array.' });
    return;
  }

  if (rawEvents.length > MAX_SYNC_BATCH_SIZE) {
    sendJson(res, 400, {
      error: `Synchronization batch exceeds maximum of ${MAX_SYNC_BATCH_SIZE} events.`,
    });
    return;
  }

  const syncedAt = new Date().toISOString();
  if (rawEvents.length === 0) {
    sendJson(res, 200, {
      acknowledgedIds: [],
      rejected: [],
      syncedAt,
    });
    return;
  }

  const sql = getSql();
  const acknowledgedIds: string[] = [];
  const acknowledgedSet = new Set<string>();
  const rejected: RejectedSyncEvent[] = [];
  const nowMs = Date.now();

  for (const rawEvent of rawEvents) {
    const validation = validateStudentSyncEvent(rawEvent, verifiedStudentId, nowMs);
    if (!validation.ok) {
      rejected.push({ id: validation.eventId, reason: validation.reason });
      continue;
    }

    const validEvent = validation.event;
    if (acknowledgedSet.has(validEvent.eventId)) {
      continue;
    }

    try {
      const outcome = await persistValidatedEvent(sql, validEvent, verifiedStudentId);
      if (outcome.status === 'acknowledged') {
        acknowledgedSet.add(validEvent.eventId);
        acknowledgedIds.push(validEvent.eventId);
      } else {
        rejected.push({ id: validEvent.eventId, reason: outcome.reason });
      }
    } catch {
      rejected.push({
        id: validEvent.eventId,
        reason: 'Database storage error. Event retained locally for retry.',
      });
    }
  }

  sendJson(res, 200, {
    acknowledgedIds,
    rejected,
    syncedAt,
  });
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST' && req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' });
    return;
  }

  if (req.method === 'POST' && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Cross-origin synchronization requests are not allowed.' });
    return;
  }

  if (!extractSessionToken(req)) {
    sendJson(res, 401, { error: 'Authentication required.' });
    return;
  }

  try {
    await ensureSyncSchema();
  } catch (error) {
    if (error instanceof DatabaseConfigError) {
      sendJson(res, 503, { error: 'Server database configuration is missing.' });
      return;
    }
    sendJson(res, 500, { error: 'Unable to initialize synchronization service.' });
    return;
  }

  try {
    const session = await requireAuthenticatedSession(req, res);
    if (!session) {
      return;
    }

    if (req.method === 'GET') {
      await handleGetSync(req, res, session.user.id, session.user.role);
      return;
    }

    if (session.user.role !== 'student') {
      sendJson(res, 403, {
        error: 'Only authenticated student accounts can submit learning synchronization events.',
      });
      return;
    }

    await handlePostSync(req, res, session.user.id);
  } catch (error) {
    if (error instanceof DatabaseConfigError) {
      sendJson(res, 503, { error: 'Server database configuration is missing.' });
      return;
    }
    sendJson(res, 500, { error: 'Synchronization request failed. Please retry later.' });
  }
}
