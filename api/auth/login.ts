import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildSessionCookie,
  checkLoginRateLimit,
  clearAccountRateLimit,
  createSession,
  dummyVerifySecret,
  getClientIp,
  isSameOriginRequest,
  mapDbUserToSafeProfile,
  normalizeLoginCode,
  readJsonBody,
  recordFailedLoginAttempt,
  sendJson,
  verifySecret,
} from '../_lib/auth.js';
import { DatabaseConfigError, ensureAuthSchema, getSql } from '../_lib/db.js';

const GENERIC_INVALID_CREDENTIALS_MESSAGE = 'Invalid login code or passcode.';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    return;
  }

  if (!isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Cross-origin request rejected.' });
    return;
  }

  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { error: bodyResult.error });
    return;
  }

  const body = bodyResult.data;
  const normalizedLoginCode = normalizeLoginCode(body.loginCode);
  const rawSecret =
    typeof body.password === 'string'
      ? body.password
      : typeof body.passcode === 'string'
        ? body.passcode
        : typeof body.pin === 'string'
          ? body.pin
          : '';

  if (!normalizedLoginCode || normalizedLoginCode.length > 64 || !rawSecret || rawSecret.length > 128) {
    sendJson(res, 400, { error: 'Login code and passcode are required.' });
    return;
  }

  try {
    await ensureAuthSchema();
  } catch (error) {
    if (error instanceof DatabaseConfigError) {
      sendJson(res, 503, { error: 'Server database configuration is missing.' });
      return;
    }
    sendJson(res, 500, { error: 'Authentication service is temporarily unavailable.' });
    return;
  }

  const clientIp = getClientIp(req);

  try {
    const rateLimit = await checkLoginRateLimit(normalizedLoginCode, clientIp);
    if (!rateLimit.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many failed login attempts. Please wait a few minutes and try again.' },
        { 'Retry-After': String(rateLimit.retryAfterSeconds) }
      );
      return;
    }

    const sql = getSql();
    const rows = await sql.query(
      `
        SELECT
          id,
          login_code,
          display_name,
          role,
          grade,
          preferred_language,
          teacher_id,
          password_hash,
          is_active,
          created_at
        FROM users
        WHERE login_code = $1
        LIMIT 1
      `,
      [normalizedLoginCode]
    );

    const userRow = rows[0];
    if (!userRow || userRow.is_active !== true || typeof userRow.password_hash !== 'string') {
      await dummyVerifySecret(rawSecret);
      const postFailure = await recordFailedLoginAttempt(normalizedLoginCode, clientIp);
      if (!postFailure.allowed) {
        sendJson(
          res,
          429,
          { error: 'Too many failed login attempts. Please wait a few minutes and try again.' },
          { 'Retry-After': String(postFailure.retryAfterSeconds) }
        );
        return;
      }
      sendJson(res, 401, { error: GENERIC_INVALID_CREDENTIALS_MESSAGE });
      return;
    }

    const passwordMatched = await verifySecret(rawSecret, userRow.password_hash);
    if (!passwordMatched) {
      const postFailure = await recordFailedLoginAttempt(normalizedLoginCode, clientIp);
      if (!postFailure.allowed) {
        sendJson(
          res,
          429,
          { error: 'Too many failed login attempts. Please wait a few minutes and try again.' },
          { 'Retry-After': String(postFailure.retryAfterSeconds) }
        );
        return;
      }
      sendJson(res, 401, { error: GENERIC_INVALID_CREDENTIALS_MESSAGE });
      return;
    }

    await clearAccountRateLimit(normalizedLoginCode);
    const { rawToken, expiresAt } = await createSession(String(userRow.id));

    sendJson(
      res,
      200,
      {
        user: mapDbUserToSafeProfile(userRow),
        expiresAt,
      },
      {
        'Set-Cookie': buildSessionCookie(rawToken),
      }
    );
  } catch {
    sendJson(res, 500, { error: 'Unable to complete sign-in right now.' });
  }
}
