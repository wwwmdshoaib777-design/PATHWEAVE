import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

export type SqlClient = NeonQueryFunction<false, false>;

let cachedSqlClient: SqlClient | null = null;
let cachedConnectionUrl: string | null = null;
let schemaReadyPromise: Promise<void> | null = null;

const SCHEMA_INIT_LOCK_KEY = 7042000;
export const TEACHER_SETUP_LOCK_KEY = 7042001;

export class DatabaseConfigError extends Error {
  constructor(message = 'Server database configuration is missing.') {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

export function getSql(): SqlClient {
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
