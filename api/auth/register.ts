import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildSessionCookie,
  checkRegisterRateLimit,
  createSession,
  generateStudentLoginCode,
  generateTeacherLoginCode,
  getClientIp,
  hashSecret,
  isSameOriginRequest,
  mapDbUserToSafeProfile,
  normalizeEmail,
  normalizePhone,
  normalizePreferredLanguage,
  parseContactIdentifier,
  readJsonBody,
  recordRegisterAttempt,
  sendJson,
  type AuthUserRole,
} from '../_lib/auth.js';
import {
  DatabaseConfigError,
  ensureAuthSchema,
  getDatabaseConstraintName,
  getSql,
  isDatabaseUniqueViolation,
} from '../_lib/db.js';

const MAX_CODE_GENERATION_ATTEMPTS = 6;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

function parseOptionalGrade(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') {
    return 7;
  }
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(num) || num < 1 || num > 12) {
    return null;
  }
  return num;
}

/**
 * POST /api/auth/register
 *
 * Self-service account creation for Students and Teachers using:
 * - Full name
 * - Email address OR mobile phone number (unique, normalized)
 * - Password (+ optional confirmPassword check, min 8 chars, salted scrypt hash)
 * - Role: 'student' | 'teacher'
 *
 * Generates an internal unique login_code automatically so existing schema constraints
 * and legacy teacher/student accounts remain 100% compatible.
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

  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { error: bodyResult.error });
    return;
  }

  const body = bodyResult.data;
  const displayName = typeof body.name === 'string' ? body.name.trim() : '';
  const rawRole = typeof body.role === 'string' ? body.role.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const hasConfirmPassword = body.confirmPassword !== undefined;
  const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';
  const preferredLanguage = normalizePreferredLanguage(body.preferredLanguage);

  if (displayName.length < 2 || displayName.length > 100) {
    sendJson(res, 400, { error: 'Full name must be between 2 and 100 characters.' });
    return;
  }

  if (rawRole !== 'student' && rawRole !== 'teacher') {
    sendJson(res, 400, { error: 'Please select a valid role: Student or Teacher.' });
    return;
  }
  const role: AuthUserRole = rawRole;

  let email: string | null = null;
  let phone: string | null = null;

  if (typeof body.identifier === 'string' && body.identifier.trim().length > 0) {
    const parsed = parseContactIdentifier(body.identifier);
    if (!parsed) {
      sendJson(res, 400, {
        error: 'Enter a valid email address or mobile phone number (8 to 15 digits).',
      });
      return;
    }
    if (parsed.kind === 'email') {
      email = parsed.value;
    } else {
      phone = parsed.value;
    }
  } else {
    const rawEmail = typeof body.email === 'string' ? body.email.trim() : '';
    const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : '';

    if (!rawEmail && !rawPhone) {
      sendJson(res, 400, { error: 'An email address or mobile phone number is required.' });
      return;
    }
    if (rawEmail) {
      email = normalizeEmail(rawEmail);
      if (!email) {
        sendJson(res, 400, { error: 'Enter a valid email address.' });
        return;
      }
    }
    if (rawPhone) {
      phone = normalizePhone(rawPhone);
      if (!phone) {
        sendJson(res, 400, {
          error: 'Enter a valid mobile phone number (8 to 15 digits).',
        });
        return;
      }
    }
  }

  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    sendJson(res, 400, {
      error: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
    });
    return;
  }

  if (hasConfirmPassword && password !== confirmPassword) {
    sendJson(res, 400, { error: 'Passwords do not match.' });
    return;
  }

  let grade: number | null = null;
  if (role === 'student') {
    grade = parseOptionalGrade(body.grade);
    if (grade === null) {
      sendJson(res, 400, { error: 'Grade must be a whole number between 1 and 12.' });
      return;
    }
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
    const rateStatus = await checkRegisterRateLimit(clientIp);
    if (!rateStatus.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many registration attempts. Please wait a few minutes and try again.' },
        { 'Retry-After': String(rateStatus.retryAfterSeconds) }
      );
      return;
    }
  } catch {
    sendJson(res, 500, { error: 'Unable to verify registration rate limit.' });
    return;
  }

  const sql = getSql();

  try {
    await recordRegisterAttempt(clientIp);
  } catch {
    // Non-fatal if rate limit counter update fails
  }

  try {
    if (email) {
      const existingEmail = await sql.query(
        `SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`,
        [email]
      );
      if (existingEmail.length > 0) {
        sendJson(res, 409, {
          error: 'An account with this email address already exists. Please sign in instead.',
        });
        return;
      }
    }

    if (phone) {
      const existingPhone = await sql.query(`SELECT id FROM users WHERE phone = $1 LIMIT 1`, [
        phone,
      ]);
      if (existingPhone.length > 0) {
        sendJson(res, 409, {
          error: 'An account with this mobile phone number already exists. Please sign in instead.',
        });
        return;
      }
    }
  } catch {
    sendJson(res, 500, { error: 'Unable to verify account availability right now.' });
    return;
  }

  let passwordHash: string;
  try {
    passwordHash = await hashSecret(password);
  } catch {
    sendJson(res, 500, { error: 'Unable to secure your password right now.' });
    return;
  }

  const userId = `${role}-${crypto.randomUUID()}`;

  for (let attempt = 0; attempt < MAX_CODE_GENERATION_ATTEMPTS; attempt += 1) {
    const internalLoginCode =
      role === 'teacher'
        ? generateTeacherLoginCode(displayName)
        : generateStudentLoginCode(displayName, grade ?? 7);

    try {
      const rows = await sql.query(
        `
          INSERT INTO users (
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
            is_initial_teacher,
            is_active
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, FALSE, TRUE)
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
        [
          userId,
          internalLoginCode,
          email,
          phone,
          displayName,
          role,
          grade,
          preferredLanguage,
          passwordHash,
        ]
      );

      const created = rows[0];
      if (!created) {
        sendJson(res, 500, { error: 'Unable to create account.' });
        return;
      }

      const { rawToken, expiresAt } = await createSession(String(created.id));

      sendJson(
        res,
        201,
        {
          user: mapDbUserToSafeProfile(created),
          expiresAt,
        },
        {
          'Set-Cookie': buildSessionCookie(rawToken),
        }
      );
      return;
    } catch (error) {
      if (isDatabaseUniqueViolation(error)) {
        const constraint = getDatabaseConstraintName(error);
        if (constraint.includes('email')) {
          sendJson(res, 409, {
            error: 'An account with this email address already exists. Please sign in instead.',
          });
          return;
        }
        if (constraint.includes('phone')) {
          sendJson(res, 409, {
            error: 'An account with this mobile phone number already exists. Please sign in instead.',
          });
          return;
        }
        if (constraint.includes('login_code')) {
          continue;
        }
        // Double-check if a concurrent insert claimed the same email/phone
        if (email) {
          const check = await sql.query(`SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`, [
            email,
          ]);
          if (check.length > 0) {
            sendJson(res, 409, {
              error: 'An account with this email address already exists. Please sign in instead.',
            });
            return;
          }
        }
        if (phone) {
          const check = await sql.query(`SELECT id FROM users WHERE phone = $1 LIMIT 1`, [phone]);
          if (check.length > 0) {
            sendJson(res, 409, {
              error:
                'An account with this mobile phone number already exists. Please sign in instead.',
            });
            return;
          }
        }
        continue;
      }

      sendJson(res, 500, { error: 'Unable to complete registration right now.' });
      return;
    }
  }

  sendJson(res, 500, { error: 'Unable to create account right now. Please try again.' });
}
