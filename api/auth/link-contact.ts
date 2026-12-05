import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  checkLoginRateLimit,
  clearAccountRateLimit,
  extractSessionToken,
  getClientIp,
  hashSecret,
  isSameOriginRequest,
  mapDbUserToSafeProfile,
  normalizeEmail,
  normalizePhone,
  parseContactIdentifier,
  readJsonBody,
  recordFailedLoginAttempt,
  requireAuthenticatedSession,
  sendJson,
  verifySecret,
} from '../_lib/auth.js';
import {
  DatabaseConfigError,
  ensureAuthSchema,
  getDatabaseConstraintName,
  getSql,
  isDatabaseUniqueViolation,
} from '../_lib/db.js';

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

/**
 * POST /api/auth/link-contact
 *
 * Allows an authenticated user (including legacy login-code teachers and students)
 * to link or update their email address and/or mobile phone number in-place on their
 * existing users row, and optionally upgrade their PIN/temporary password to a new password.
 *
 * Preserves user ID, teacher-student ownership, quiz attempts, and progress records.
 * Requires both an active verified session cookie AND verification of the current password/PIN.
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

  if (!extractSessionToken(req)) {
    sendJson(res, 401, { error: 'Authentication required.' });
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

  const session = await requireAuthenticatedSession(req, res).catch(() => {
    sendJson(res, 500, { error: 'Unable to verify active session.' });
    return null;
  });
  if (!session) {
    return;
  }

  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { error: bodyResult.error });
    return;
  }

  const body = bodyResult.data;
  const currentPassword =
    typeof body.currentPassword === 'string'
      ? body.currentPassword
      : typeof body.currentPasscode === 'string'
        ? body.currentPasscode
        : '';

  if (!currentPassword || currentPassword.length > MAX_PASSWORD_LENGTH) {
    sendJson(res, 400, { error: 'Enter your current password or PIN to confirm this change.' });
    return;
  }

  let nextEmail: string | undefined;
  let nextPhone: string | undefined;

  if (typeof body.identifier === 'string' && body.identifier.trim().length > 0) {
    const parsed = parseContactIdentifier(body.identifier);
    if (!parsed) {
      sendJson(res, 400, {
        error: 'Enter a valid email address or mobile phone number (8 to 15 digits).',
      });
      return;
    }
    if (parsed.kind === 'email') {
      nextEmail = parsed.value;
    } else {
      nextPhone = parsed.value;
    }
  } else {
    if (typeof body.email === 'string' && body.email.trim().length > 0) {
      const normalized = normalizeEmail(body.email);
      if (!normalized) {
        sendJson(res, 400, { error: 'Enter a valid email address.' });
        return;
      }
      nextEmail = normalized;
    }
    if (typeof body.phone === 'string' && body.phone.trim().length > 0) {
      const normalized = normalizePhone(body.phone);
      if (!normalized) {
        sendJson(res, 400, { error: 'Enter a valid mobile phone number (8 to 15 digits).' });
        return;
      }
      nextPhone = normalized;
    }
  }

  const rawNewPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  const hasNewPassword = rawNewPassword.length > 0;
  if (hasNewPassword) {
    if (rawNewPassword.length < MIN_PASSWORD_LENGTH || rawNewPassword.length > MAX_PASSWORD_LENGTH) {
      sendJson(res, 400, {
        error: `New password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }
    if (body.confirmNewPassword !== undefined && body.confirmNewPassword !== rawNewPassword) {
      sendJson(res, 400, { error: 'New passwords do not match.' });
      return;
    }
  }

  if (nextEmail === undefined && nextPhone === undefined && !hasNewPassword) {
    sendJson(res, 400, {
      error: 'Provide an email address, mobile phone number, or new password to update.',
    });
    return;
  }

  const clientIp = getClientIp(req);
  const rateKey = `link:${session.user.id}`;
  try {
    const rateStatus = await checkLoginRateLimit(rateKey, clientIp);
    if (!rateStatus.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many failed verification attempts. Please wait a few minutes and try again.' },
        { 'Retry-After': String(rateStatus.retryAfterSeconds) }
      );
      return;
    }
  } catch {
    sendJson(res, 500, { error: 'Unable to verify rate limit.' });
    return;
  }

  const sql = getSql();

  try {
    const rows = await sql.query(
      `
        SELECT id, email, phone, password_hash, is_active
        FROM users
        WHERE id = $1
        LIMIT 1
      `,
      [session.user.id]
    );

    const existing = rows[0];
    if (!existing || existing.is_active !== true || typeof existing.password_hash !== 'string') {
      sendJson(res, 401, { error: 'Authentication required.' });
      return;
    }

    const matched = await verifySecret(currentPassword, existing.password_hash);
    if (!matched) {
      const postFailure = await recordFailedLoginAttempt(rateKey, clientIp);
      if (!postFailure.allowed) {
        sendJson(
          res,
          429,
          { error: 'Too many failed verification attempts. Please wait a few minutes and try again.' },
          { 'Retry-After': String(postFailure.retryAfterSeconds) }
        );
        return;
      }
      sendJson(res, 401, { error: 'Current password or PIN is incorrect.' });
      return;
    }

    await clearAccountRateLimit(rateKey);

    if (nextEmail !== undefined) {
      const emailConflict = await sql.query(
        `SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2 LIMIT 1`,
        [nextEmail, session.user.id]
      );
      if (emailConflict.length > 0) {
        sendJson(res, 409, { error: 'That email address is already linked to another account.' });
        return;
      }
    }

    if (nextPhone !== undefined) {
      const phoneConflict = await sql.query(
        `SELECT id FROM users WHERE phone = $1 AND id <> $2 LIMIT 1`,
        [nextPhone, session.user.id]
      );
      if (phoneConflict.length > 0) {
        sendJson(res, 409, {
          error: 'That mobile phone number is already linked to another account.',
        });
        return;
      }
    }

    const finalEmail =
      nextEmail !== undefined
        ? nextEmail
        : typeof existing.email === 'string' && existing.email
          ? existing.email
          : null;
    const finalPhone =
      nextPhone !== undefined
        ? nextPhone
        : typeof existing.phone === 'string' && existing.phone
          ? existing.phone
          : null;
    const finalPasswordHash = hasNewPassword
      ? await hashSecret(rawNewPassword)
      : existing.password_hash;

    const updatedRows = await sql.query(
      `
        UPDATE users
        SET email = $1,
            phone = $2,
            password_hash = $3,
            updated_at = NOW()
        WHERE id = $4
          AND is_active = TRUE
        RETURNING
          id,
          login_code,
          email,
          phone,
          display_name,
          role,
          grade,
          preferred_language,
          teacher_id,
          created_at
      `,
      [finalEmail, finalPhone, finalPasswordHash, session.user.id]
    );

    const updated = updatedRows[0];
    if (!updated) {
      sendJson(res, 404, { error: 'Account could not be updated.' });
      return;
    }

    if (hasNewPassword) {
      await sql.query(
        `
          UPDATE sessions
          SET revoked_at = NOW()
          WHERE user_id = $1
            AND id <> $2
            AND revoked_at IS NULL
        `,
        [session.user.id, session.sessionId]
      );
    }

    sendJson(res, 200, {
      user: mapDbUserToSafeProfile(updated),
      passwordUpdated: hasNewPassword,
    });
  } catch (error) {
    if (isDatabaseUniqueViolation(error)) {
      const constraint = getDatabaseConstraintName(error);
      if (constraint.includes('phone')) {
        sendJson(res, 409, {
          error: 'That mobile phone number is already linked to another account.',
        });
        return;
      }
      sendJson(res, 409, { error: 'That email address or phone number is already in use.' });
      return;
    }
    sendJson(res, 500, { error: 'Unable to update account contact details right now.' });
  }
}
