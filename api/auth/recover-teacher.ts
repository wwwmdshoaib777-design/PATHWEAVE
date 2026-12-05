import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildClearSessionCookie,
  checkRecoveryRateLimit,
  clearAccountRateLimit,
  clearRecoveryRateLimit,
  generateTeacherLoginCode,
  generateTeacherRecoveryPassword,
  getClientIp,
  hashSecret,
  isSameOriginRequest,
  mapDbUserToSafeProfile,
  readJsonBody,
  recordFailedRecoveryAttempt,
  sendJson,
  timingSafeSecretMatch,
} from '../_lib/auth.js';
import {
  DatabaseConfigError,
  ensureAuthSchema,
  getSql,
  isDatabaseUniqueViolation,
  TEACHER_SETUP_LOCK_KEY,
} from '../_lib/db.js';

const MAX_LOGIN_CODE_GENERATION_ATTEMPTS = 6;

/**
 * POST /api/auth/recover-teacher
 *
 * Safely recovers the existing teacher account using server-side TEACHER_BOOTSTRAP_CODE:
 * - Never creates a duplicate teacher account (UPDATE only).
 * - Never deletes student accounts, lessons, quizzes, adaptive data, or progress.
 * - Generates a fresh teacher login code + high-entropy password hashed with salted scrypt.
 * - Atomically revokes all prior sessions for that teacher and clears any active cookie.
 * - Returns plaintext credentials strictly once (no-store, no-cache).
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    return;
  }

  if (!isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Cross-origin request rejected.' });
    return;
  }

  const configuredBootstrapCode = process.env.TEACHER_BOOTSTRAP_CODE?.trim();
  if (!configuredBootstrapCode) {
    sendJson(res, 503, {
      error: 'Teacher credential recovery is disabled because bootstrap configuration is missing.',
    });
    return;
  }

  try {
    await ensureAuthSchema();
  } catch (error) {
    if (error instanceof DatabaseConfigError) {
      sendJson(res, 503, { error: 'Server database configuration is missing.' });
      return;
    }
    sendJson(res, 500, { error: 'Unable to initialize authentication service.' });
    return;
  }

  const clientIp = getClientIp(req);
  try {
    const rateStatus = await checkRecoveryRateLimit(clientIp);
    if (!rateStatus.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many recovery attempts. Please wait a few minutes and try again.' },
        { 'Retry-After': String(rateStatus.retryAfterSeconds) }
      );
      return;
    }
  } catch {
    sendJson(res, 500, { error: 'Unable to verify recovery rate limit.' });
    return;
  }

  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { error: bodyResult.error });
    return;
  }

  const body = bodyResult.data;
  const providedBootstrap =
    typeof body.bootstrapCode === 'string' ? body.bootstrapCode.trim() : '';

  if (
    !providedBootstrap ||
    providedBootstrap.length > 256 ||
    !timingSafeSecretMatch(providedBootstrap, configuredBootstrapCode)
  ) {
    try {
      const failedStatus = await recordFailedRecoveryAttempt(clientIp);
      if (!failedStatus.allowed) {
        sendJson(
          res,
          429,
          { error: 'Too many recovery attempts. Please wait a few minutes and try again.' },
          { 'Retry-After': String(failedStatus.retryAfterSeconds) }
        );
        return;
      }
    } catch {
      // Do not leak internal errors if rate-limit recording fails
    }
    sendJson(res, 403, { error: 'Invalid bootstrap authorization code.' });
    return;
  }

  const sql = getSql();

  let existingTeacher: Record<string, unknown> | undefined;
  try {
    const rows = await sql.query(
      `
        SELECT id, login_code, display_name, is_active, is_initial_teacher
        FROM users
        WHERE role = 'teacher'
        ORDER BY is_initial_teacher DESC, created_at ASC
        LIMIT 1
      `
    );
    existingTeacher = rows[0];
  } catch {
    sendJson(res, 500, { error: 'Unable to look up existing teacher account.' });
    return;
  }

  if (!existingTeacher) {
    sendJson(res, 404, {
      error: 'No existing teacher account was found. Use Teacher Setup to create one.',
    });
    return;
  }

  if (existingTeacher.is_active !== true) {
    sendJson(res, 403, { error: 'The existing teacher account is currently inactive.' });
    return;
  }

  const teacherId = String(existingTeacher.id);
  const previousLoginCode = String(existingTeacher.login_code);
  const displayName = String(existingTeacher.display_name || 'Teacher');

  const temporaryPassword = generateTeacherRecoveryPassword();
  let passwordHash: string;
  try {
    passwordHash = await hashSecret(temporaryPassword);
  } catch {
    sendJson(res, 500, { error: 'Unable to generate secure teacher credentials.' });
    return;
  }

  for (let attempt = 0; attempt < MAX_LOGIN_CODE_GENERATION_ATTEMPTS; attempt += 1) {
    const newLoginCode = generateTeacherLoginCode(displayName);
    if (newLoginCode === previousLoginCode && attempt < MAX_LOGIN_CODE_GENERATION_ATTEMPTS - 1) {
      continue;
    }

    try {
      const txResults = await sql.transaction(
        (txn) => [
          txn`SELECT pg_advisory_xact_lock(${TEACHER_SETUP_LOCK_KEY})`,
          txn`
            UPDATE users
            SET login_code = ${newLoginCode},
                password_hash = ${passwordHash},
                updated_at = NOW()
            WHERE id = ${teacherId}
              AND role = 'teacher'
              AND is_active = TRUE
            RETURNING id, login_code, email, phone, display_name, role, grade, preferred_language, teacher_id, created_at
          `,
          txn`
            UPDATE sessions
            SET revoked_at = NOW()
            WHERE user_id = ${teacherId}
              AND revoked_at IS NULL
          `,
        ],
        { isolationLevel: 'Serializable' }
      );

      const updatedRows = txResults[1] ?? [];
      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        sendJson(res, 404, { error: 'Existing teacher account could not be updated.' });
        return;
      }

      // Clear prior failed-attempt buckets so the recovered teacher can sign in right away
      await Promise.all([
        clearRecoveryRateLimit(clientIp),
        clearAccountRateLimit(previousLoginCode),
        clearAccountRateLimit(newLoginCode),
      ]).catch(() => {
        // Non-fatal: credentials and session revocation are already committed
      });

      sendJson(
        res,
        200,
        {
          user: mapDbUserToSafeProfile(updatedRow),
          loginCode: String(updatedRow.login_code),
          temporaryPassword,
          previousSessionsRevoked: true,
        },
        {
          'Set-Cookie': buildClearSessionCookie(),
          Pragma: 'no-cache',
        }
      );
      return;
    } catch (error) {
      if (isDatabaseUniqueViolation(error)) {
        continue;
      }
      sendJson(res, 500, { error: 'Unable to complete teacher credential recovery.' });
      return;
    }
  }

  sendJson(res, 500, { error: 'Unable to allocate a unique teacher login code. Please retry.' });
}
