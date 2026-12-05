import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

export type SqlClient = NeonQueryFunction<false, false>;

let cachedSqlClient: SqlClient | null = null;
let cachedConnectionUrl: string | null = null;
let testSqlClientOverride: SqlClient | null = null;
let schemaReadyPromise: Promise<void> | null = null;
let syncSchemaReadyPromise: Promise<void> | null = null;

const SCHEMA_INIT_LOCK_KEY = 7042000;
export const TEACHER_SETUP_LOCK_KEY = 7042001;
const SYNC_SCHEMA_INIT_LOCK_KEY = 7042002;

export class DatabaseConfigError extends Error {
  constructor(message = 'Server database configuration is missing.') {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

export function setSqlClientForTesting(client: SqlClient | null): void {
  testSqlClientOverride = client;
  schemaReadyPromise = null;
  syncSchemaReadyPromise = null;
}

export function getSql(): SqlClient {
  if (testSqlClientOverride) {
    return testSqlClientOverride;
  }

  const connectionUrl = process.env.DATABASE_POSTGRES_URL?.trim();
  if (!connectionUrl) {
    throw new DatabaseConfigError('Server database configuration is missing.');
  }

  if (!cachedSqlClient || cachedConnectionUrl !== connectionUrl) {
    cachedSqlClient = neon(connectionUrl);
    cachedConnectionUrl = connectionUrl;
  }

  return cachedSqlClient;
}

export function isDatabaseUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const pgCode = (error as { code?: unknown }).code;
  return pgCode === '23505';
}

export function getDatabaseConstraintName(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return '';
  }
  const constraint = (error as { constraint?: unknown }).constraint;
  if (typeof constraint === 'string') {
    return constraint.toLowerCase();
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' ? message.toLowerCase() : '';
}

export async function ensureAuthSchema(): Promise<void> {
  if (schemaReadyPromise) {
    return schemaReadyPromise;
  }

  const sql = getSql();

  schemaReadyPromise = (async () => {
    await sql.transaction(
      (txn) => [
        txn`SELECT pg_advisory_xact_lock(${SCHEMA_INIT_LOCK_KEY})`,
        txn`
          CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            login_code TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('student', 'teacher')),
            grade INTEGER NULL CHECK (grade IS NULL OR (grade >= 1 AND grade <= 12)),
            preferred_language TEXT NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en', 'kn', 'hi')),
            teacher_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
            password_hash TEXT NOT NULL,
            is_initial_teacher BOOLEAN NOT NULL DEFAULT FALSE,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT users_login_code_normalized_chk CHECK (login_code = UPPER(BTRIM(login_code)))
          )
        `,
        txn`
          ALTER TABLE users
          ADD COLUMN IF NOT EXISTS email TEXT NULL
        `,
        txn`
          ALTER TABLE users
          ADD COLUMN IF NOT EXISTS phone TEXT NULL
        `,
        txn`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
          ON users (LOWER(email))
          WHERE email IS NOT NULL
        `,
        txn`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique
          ON users (phone)
          WHERE phone IS NOT NULL
        `,
        txn`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_initial_teacher
          ON users ((1))
          WHERE is_initial_teacher = TRUE
        `,
        txn`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_code_lower
          ON users (LOWER(login_code))
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_users_role
          ON users (role)
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_users_teacher_id
          ON users (teacher_id)
          WHERE teacher_id IS NOT NULL
        `,
        txn`
          CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_hash TEXT NOT NULL UNIQUE,
            expires_at TIMESTAMPTZ NOT NULL,
            revoked_at TIMESTAMPTZ NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_sessions_user_active
          ON sessions (user_id, expires_at)
          WHERE revoked_at IS NULL
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
          ON sessions (expires_at)
        `,
        txn`
          CREATE TABLE IF NOT EXISTS auth_rate_limits (
            bucket_key TEXT PRIMARY KEY,
            scope TEXT NOT NULL CHECK (scope IN ('account', 'ip')),
            attempt_count INTEGER NOT NULL DEFAULT 0,
            window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            blocked_until TIMESTAMPTZ NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_updated_at
          ON auth_rate_limits (updated_at)
        `,
      ],
      { isolationLevel: 'Serializable' }
    );
  })().catch((error) => {
    schemaReadyPromise = null;
    throw error;
  });

  return schemaReadyPromise;
}

export async function ensureSyncSchema(): Promise<void> {
  if (syncSchemaReadyPromise) {
    return syncSchemaReadyPromise;
  }

  await ensureAuthSchema();
  const sql = getSql();

  syncSchemaReadyPromise = (async () => {
    await sql.transaction(
      (txn) => [
        txn`SELECT pg_advisory_xact_lock(${SYNC_SCHEMA_INIT_LOCK_KEY})`,
        txn`
          CREATE TABLE IF NOT EXISTS sync_events (
            event_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            entity_type TEXT NOT NULL CHECK (
              entity_type IN ('quiz_attempt', 'progress', 'topic_progress', 'adaptive_recommendation')
            ),
            entity_id TEXT NOT NULL,
            action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
            client_created_at TIMESTAMPTZ NOT NULL,
            processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_sync_events_user_processed
          ON sync_events (user_id, processed_at DESC)
        `,
        txn`
          CREATE TABLE IF NOT EXISTS quiz_attempts (
            id TEXT PRIMARY KEY,
            student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            quiz_id TEXT NOT NULL,
            subject_id TEXT NOT NULL CHECK (subject_id IN ('math', 'science')),
            score INTEGER NOT NULL CHECK (score >= 0),
            total_questions INTEGER NOT NULL CHECK (total_questions > 0 AND score <= total_questions),
            percentage INTEGER NOT NULL CHECK (percentage >= 0 AND percentage <= 100),
            answers JSONB NOT NULL,
            topic_results JSONB NOT NULL,
            mode TEXT NOT NULL DEFAULT 'standard_quiz' CHECK (
              mode IN ('standard_quiz', 'adaptive_practice')
            ),
            target_difficulty TEXT NULL CHECK (
              target_difficulty IS NULL OR target_difficulty IN ('Easy', 'Medium', 'Hard')
            ),
            submitted_at TIMESTAMPTZ NOT NULL,
            synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            source_event_id TEXT NOT NULL
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_quiz_attempts_student_submitted
          ON quiz_attempts (student_id, submitted_at DESC)
        `,
        txn`
          CREATE TABLE IF NOT EXISTS lesson_progress (
            student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            lesson_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('not_started', 'in_progress', 'completed')),
            completion_percent INTEGER NOT NULL CHECK (
              completion_percent >= 0 AND completion_percent <= 100
            ),
            last_viewed_at TIMESTAMPTZ NOT NULL,
            completed_at TIMESTAMPTZ NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            source_event_id TEXT NOT NULL,
            PRIMARY KEY (student_id, lesson_id)
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_lesson_progress_student_viewed
          ON lesson_progress (student_id, last_viewed_at DESC)
        `,
        txn`
          CREATE TABLE IF NOT EXISTS topic_progress (
            student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            topic_key TEXT NOT NULL,
            subject_id TEXT NOT NULL CHECK (subject_id IN ('math', 'science')),
            topic_label JSONB NOT NULL,
            attempts_count INTEGER NOT NULL CHECK (attempts_count >= 0),
            questions_answered INTEGER NOT NULL CHECK (questions_answered >= 0),
            correct_count INTEGER NOT NULL CHECK (
              correct_count >= 0 AND correct_count <= questions_answered
            ),
            accuracy_percent INTEGER NOT NULL CHECK (
              accuracy_percent >= 0 AND accuracy_percent <= 100
            ),
            last_practiced_at TIMESTAMPTZ NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            source_event_id TEXT NOT NULL,
            PRIMARY KEY (student_id, topic_key)
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_topic_progress_student_accuracy
          ON topic_progress (student_id, accuracy_percent ASC)
        `,
        txn`
          CREATE TABLE IF NOT EXISTS adaptive_recommendations (
            student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            topic_key TEXT NOT NULL,
            subject_id TEXT NOT NULL CHECK (subject_id IN ('math', 'science')),
            topic_label JSONB NOT NULL,
            recommended_difficulty TEXT NOT NULL CHECK (
              recommended_difficulty IN ('Easy', 'Medium', 'Hard')
            ),
            previous_difficulty TEXT NOT NULL CHECK (
              previous_difficulty IN ('Easy', 'Medium', 'Hard')
            ),
            is_weak_topic BOOLEAN NOT NULL,
            meets_minimum_question_threshold BOOLEAN NOT NULL,
            needs_prerequisite_revision BOOLEAN NOT NULL,
            recent_accuracy_percent INTEGER NOT NULL CHECK (
              recent_accuracy_percent >= 0 AND recent_accuracy_percent <= 100
            ),
            cumulative_accuracy_percent INTEGER NOT NULL CHECK (
              cumulative_accuracy_percent >= 0 AND cumulative_accuracy_percent <= 100
            ),
            attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
            questions_attempted INTEGER NOT NULL CHECK (questions_attempted >= 0),
            rule_applied TEXT NOT NULL,
            recommendation_data JSONB NOT NULL,
            generated_at TIMESTAMPTZ NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            source_event_id TEXT NOT NULL,
            PRIMARY KEY (student_id, topic_key)
          )
        `,
        txn`
          CREATE INDEX IF NOT EXISTS idx_adaptive_recs_student_generated
          ON adaptive_recommendations (student_id, generated_at DESC)
        `,
      ],
      { isolationLevel: 'Serializable' }
    );
  })().catch((error) => {
    syncSchemaReadyPromise = null;
    throw error;
  });

  return syncSchemaReadyPromise;
}
