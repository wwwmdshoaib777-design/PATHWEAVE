import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  clearAccountRateLimit,
  extractSessionToken,
  generateSecureSixDigitPin,
  generateStudentLoginCode,
  hashSecret,
  isSameOriginRequest,
  isValidLoginCode,
  mapDbRowToManagedStudent,
  normalizeLoginCode,
  normalizePreferredLanguage,
  readJsonBody,
  requireTeacherSession,
  revokeAllSessionsForUser,
  sendJson,
} from '../_lib/auth.js';
import {
  DatabaseConfigError,
  ensureAuthSchema,
  getSql,
  isDatabaseUniqueViolation,
} from '../_lib/db.js';

const MAX_LOGIN_CODE_GENERATION_ATTEMPTS = 6;
const MIN_GRADE = 1;
const MAX_GRADE = 12;

function parseGrade(raw: unknown): number | null {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isInteger(num) || num < MIN_GRADE || num > MAX_GRADE) {
    return null;
  }
  return num;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PATCH') {
    sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST, PATCH' });
    return;
  }

  if ((req.method === 'POST' || req.method === 'PATCH') && !isSameOriginRequest(req)) {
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

  let teacherId: string;
  try {
    const session = await requireTeacherSession(req, res);
    if (!session) {
      return;
    }
    teacherId = session.user.id;
  } catch {
    sendJson(res, 500, { error: 'Unable to verify teacher session.' });
    return;
  }

  const sql = getSql();

  if (req.method === 'GET') {
    try {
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
            is_active,
            created_at
          FROM users
          WHERE role = 'student'
            AND teacher_id = $1
          ORDER BY created_at DESC
        `,
        [teacherId]
      );

      sendJson(res, 200, {
        students: rows.map((row) => mapDbRowToManagedStudent(row)),
      });
    } catch {
      sendJson(res, 500, { error: 'Unable to load student accounts.' });
    }
    return;
  }

  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { error: bodyResult.error });
    return;
  }
  const body = bodyResult.data;

  if (req.method === 'POST') {
    const displayName = typeof body.name === 'string' ? body.name.trim() : '';
    const grade = parseGrade(body.grade);
    const preferredLanguage = normalizePreferredLanguage(body.preferredLanguage);
    const rawCustomCode = typeof body.loginCode === 'string' ? body.loginCode.trim() : '';
    const hasCustomCode = rawCustomCode.length > 0;

    if (displayName.length < 2 || displayName.length > 100) {
      sendJson(res, 400, { error: 'Student name must be between 2 and 100 characters.' });
      return;
    }

    if (grade === null) {
      sendJson(res, 400, { error: 'Grade must be a whole number between 1 and 12.' });
      return;
    }

    let customNormalizedCode = '';
    if (hasCustomCode) {
      customNormalizedCode = normalizeLoginCode(rawCustomCode);
      if (!isValidLoginCode(customNormalizedCode)) {
        sendJson(res, 400, {
          error:
            'Login code must be 3 to 32 characters and use only letters, numbers, dots, underscores, or hyphens.',
        });
        return;
      }
    }

    const temporaryPin = generateSecureSixDigitPin();
    let passwordHash: string;
    try {
      passwordHash = await hashSecret(temporaryPin);
    } catch {
      sendJson(res, 500, { error: 'Unable to generate secure student credentials.' });
      return;
    }

    const studentId = `student-${crypto.randomUUID()}`;
    const maxAttempts = hasCustomCode ? 1 : MAX_LOGIN_CODE_GENERATION_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const loginCode = hasCustomCode
        ? customNormalizedCode
        : generateStudentLoginCode(displayName, grade);

      try {
        const rows = await sql.query(
          `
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
            VALUES ($1, $2, $3, 'student', $4, $5, $6, $7, FALSE, TRUE)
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
              is_active,
              created_at
          `,
          [studentId, loginCode, displayName, grade, preferredLanguage, teacherId, passwordHash]
        );

        const created = rows[0];
        if (!created) {
          sendJson(res, 500, { error: 'Unable to create student account.' });
          return;
        }

        sendJson(res, 201, {
          student: mapDbRowToManagedStudent(created),
          temporaryPin,
        });
        return;
      } catch (error) {
        if (isDatabaseUniqueViolation(error)) {
          if (hasCustomCode) {
            sendJson(res, 409, {
              error: 'That login code is already in use. Choose another or leave it blank to auto-generate.',
            });
            return;
          }
          continue;
        }
        sendJson(res, 500, { error: 'Unable to create student account.' });
        return;
      }
    }

    sendJson(res, 500, { error: 'Unable to allocate a unique student login code. Please retry.' });
    return;
  }

  // PATCH: teacher-owned PIN reset or activation toggle
  const studentId = typeof body.studentId === 'string' ? body.studentId.trim() : '';
  const action = typeof body.action === 'string' ? body.action.trim() : '';

  if (!studentId || studentId.length > 100) {
    sendJson(res, 400, { error: 'A valid studentId is required.' });
    return;
  }

  if (action === 'reset_pin') {
    try {
      const temporaryPin = generateSecureSixDigitPin();
      const passwordHash = await hashSecret(temporaryPin);

      const rows = await sql.query(
        `
          UPDATE users
          SET password_hash = $1,
              updated_at = NOW()
          WHERE id = $2
            AND role = 'student'
            AND teacher_id = $3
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
            is_active,
            created_at
        `,
        [passwordHash, studentId, teacherId]
      );

      const updated = rows[0];
      if (!updated) {
        sendJson(res, 404, { error: 'Student account not found.' });
        return;
      }

      await Promise.all([
        revokeAllSessionsForUser(studentId),
        clearAccountRateLimit(String(updated.login_code)),
      ]);

      sendJson(res, 200, {
        student: mapDbRowToManagedStudent(updated),
        temporaryPin,
      });
    } catch {
      sendJson(res, 500, { error: 'Unable to reset student PIN.' });
    }
    return;
  }

  if (action === 'set_active') {
    if (typeof body.isActive !== 'boolean') {
      sendJson(res, 400, { error: 'isActive boolean value is required.' });
      return;
    }

    try {
      const rows = await sql.query(
        `
          UPDATE users
          SET is_active = $1,
              updated_at = NOW()
          WHERE id = $2
            AND role = 'student'
            AND teacher_id = $3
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
            is_active,
            created_at
        `,
        [body.isActive, studentId, teacherId]
      );

      const updated = rows[0];
      if (!updated) {
        sendJson(res, 404, { error: 'Student account not found.' });
        return;
      }

      if (!body.isActive) {
        await revokeAllSessionsForUser(studentId);
      }

      sendJson(res, 200, {
        student: mapDbRowToManagedStudent(updated),
      });
    } catch {
      sendJson(res, 500, { error: 'Unable to update student status.' });
    }
    return;
  }

  sendJson(res, 400, { error: 'Unsupported action. Use reset_pin or set_active.' });
}
