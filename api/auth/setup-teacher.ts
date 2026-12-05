import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildSessionCookie,
  checkBootstrapRateLimit,
  clearBootstrapRateLimit,
  createSession,
  getClientIp,
  hashSecret,
  isSameOriginRequest,
  isValidLoginCode,
  mapDbUserToSafeProfile,
  normalizeLoginCode,
  normalizePreferredLanguage,
  readJsonBody,
  recordFailedBootstrapAttempt,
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
      error: 'Initial teacher setup is disabled because bootstrap configuration is missing.',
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
    const rateStatus = await checkBootstrapRateLimit(clientIp);
    if (!rateStatus.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many setup attempts. Please wait a few minutes and try again.' },
        { 'Retry-After': String(rateStatus.retryAfterSeconds) }
      );
      return;
    }
  } catch {
    sendJson(res, 500, { error: 'Unable to verify setup rate limit.' });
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

  if (!providedBootstrap || !timingSafeSecretMatch(providedBootstrap, configuredBootstrapCode)) {
    try {
      const failedStatus = await recordFailedBootstrapAttempt(clientIp);
      if (!failedStatus.allowed) {
        sendJson(
          res,
          429,
          { error: 'Too many setup attempts. Please wait a few minutes and try again.' },
          { 'Retry-After': String(failedStatus.retryAfterSeconds) }
        );
        return;
      }
    } catch {
      // Do not crash with unhandled rejection if rate-limit write fails on invalid code
    }
    sendJson(res, 403, { error: 'Invalid bootstrap authorization code.' });
    return;
  }

  const normalizedLoginCode = normalizeLoginCode(body.loginCode);
  const displayName = typeof body.name === 'string' ? body.name.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const preferredLanguage = normalizePreferredLanguage(body.preferredLanguage);

  if (!isValidLoginCode(normalizedLoginCode)) {
    sendJson(res, 400, {
      error:
        'Login code must be 3 to 32 characters and use only letters, numbers, dots, underscores, or hyphens.',
    });
    return;
  }

  if (displayName.length < 2 || displayName.length > 100) {
    sendJson(res, 400, { error: 'Teacher name must be between 2 and 100 characters.' });
    return;
  }

  if (password.length < 8 || password.length > 128) {
    sendJson(res, 400, { error: 'Password must be between 8 and 128 characters.' });
    return;
  }

  const passwordHash = await hashSecret(password);
  const teacherId = `teacher-${crypto.randomUUID()}`;
  const sql = getSql();

  try {
    const txResults = await sql.transaction(
      (txn) => [
        txn`SELECT pg_advisory_xact_lock(${TEACHER_SETUP_LOCK_KEY})`,
        txn`
          INSERT INTO users (
            id,
            login_code,
            display_name,
            role,
            grade,
            preferred_language,
            teacher_id,
            password_hash,
            is_initial_teacher,
            is_active
          )
          SELECT
            ${teacherId},
            ${normalizedLoginCode},
            ${displayName},
            'teacher',
            NULL,
            ${preferredLanguage},
            NULL,
            ${passwordHash},
            TRUE,
            TRUE
          WHERE NOT EXISTS (
            SELECT 1 FROM users WHERE role = 'teacher' OR is_initial_teacher = TRUE
          )
          RETURNING id, login_code, display_name, role, grade, preferred_language, teacher_id, created_at
        `,
      ],
      { isolationLevel: 'Serializable' }
    );

    const insertedRows = txResults[1] ?? [];
    const createdRow = insertedRows[0];
    if (!createdRow) {
      sendJson(res, 409, { error: 'Initial teacher account has already been configured.' });
      return;
    }

    await clearBootstrapRateLimit(clientIp);
    const { rawToken, expiresAt } = await createSession(String(createdRow.id));

    sendJson(
      res,
      201,
      {
        user: mapDbUserToSafeProfile(createdRow),
        expiresAt,
      },
      {
        'Set-Cookie': buildSessionCookie(rawToken),
      }
    );
  } catch (error) {
    if (isDatabaseUniqueViolation(error)) {
      sendJson(res, 409, { error: 'Initial teacher account has already been configured.' });
      return;
    }
    sendJson(res, 500, { error: 'Unable to complete initial teacher setup.' });
  }
}
