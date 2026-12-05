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
  parseLoginIdentifier,
  readJsonBody,
  recordFailedLoginAttempt,
  sendJson,
  verifySecret,
} from '../_lib/auth.js';
import { DatabaseConfigError, ensureAuthSchema, getSql } from '../_lib/db.js';

const GENERIC_INVALID_CREDENTIALS_MESSAGE = 'Invalid email, phone number, or password.';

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
  const rawIdentifier =
    typeof body.identifier === 'string' && body.identifier.trim().length > 0
      ? body.identifier
      : typeof body.email === 'string' && body.email.trim().length > 0
        ? body.email
        : typeof body.phone === 'string' && body.phone.trim().length > 0
          ? body.phone
          : typeof body.loginCode === 'string'
            ? body.loginCode
            : '';

  const rawSecret =
    typeof body.password === 'string'
      ? body.password
      : typeof body.passcode === 'string'
        ? body.passcode
        : typeof body.pin === 'string'
          ? body.pin
          : '';

  const rawExpectedRole = body.expectedRole ?? body.role;
  let expectedRole: 'student' | 'teacher' | null = null;
  if (rawExpectedRole !== undefined && rawExpectedRole !== null && rawExpectedRole !== '') {
    if (rawExpectedRole !== 'student' && rawExpectedRole !== 'teacher') {
      sendJson(res, 400, { error: 'Invalid role specified. Choose Student or Teacher.' });
      return;
    }
    expectedRole = rawExpectedRole;
  }

  const trimmedIdentifier = rawIdentifier.trim();
  if (!trimmedIdentifier || trimmedIdentifier.length > 254 || !rawSecret || rawSecret.length > 128) {
    sendJson(res, 400, { error: 'Email or phone number and password are required.' });
    return;
  }

  const parsedIdentifier = parseLoginIdentifier(trimmedIdentifier);
  const rateLimitKey = parsedIdentifier
    ? parsedIdentifier.kind === 'login_code'
      ? parsedIdentifier.value
      : `${parsedIdentifier.kind}:${parsedIdentifier.value}`
    : `raw:${trimmedIdentifier.toLowerCase()}`;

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
    const rateLimit = await checkLoginRateLimit(rateLimitKey, clientIp);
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
    let userRow: Record<string, unknown> | undefined;

    if (parsedIdentifier?.kind === 'email') {
      const rows = await sql.query(
        `
          SELECT
            id,
            login_code,
            email,
            phone,
            display_name,
            role,
            grade,
            preferred_language,
            teacher_id,
            password_hash,
            is_active,
            created_at
          FROM users
          WHERE LOWER(email) = $1
          LIMIT 1
        `,
        [parsedIdentifier.value]
      );
      userRow = rows[0];
    } else if (parsedIdentifier?.kind === 'phone') {
      const rows = await sql.query(
        `
          SELECT
            id,
            login_code,
            email,
            phone,
            display_name,
            role,
            grade,
            preferred_language,
            teacher_id,
            password_hash,
            is_active,
            created_at
          FROM users
          WHERE phone = $1
          LIMIT 1
        `,
        [parsedIdentifier.value]
      );
      userRow = rows[0];
    } else if (parsedIdentifier?.kind === 'login_code') {
      const rows = await sql.query(
        `
          SELECT
            id,
            login_code,
            email,
            phone,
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
        [parsedIdentifier.value]
      );
      userRow = rows[0];
    }

    if (!userRow || userRow.is_active !== true || typeof userRow.password_hash !== 'string') {
      await dummyVerifySecret(rawSecret);
      const postFailure = await recordFailedLoginAttempt(rateLimitKey, clientIp);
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
      const postFailure = await recordFailedLoginAttempt(rateLimitKey, clientIp);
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

    await clearAccountRateLimit(rateLimitKey);

    // Check optional expectedRole ONLY AFTER password verification so attackers cannot enumerate roles
    const actualRole = userRow.role === 'teacher' ? 'teacher' : 'student';
    if (expectedRole && actualRole !== expectedRole) {
      sendJson(res, 403, {
        error:
          actualRole === 'teacher'
            ? 'This account is registered as a Teacher. Switch role to Teacher and sign in again.'
            : 'This account is registered as a Student. Switch role to Student and sign in again.',
      });
      return;
    }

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
