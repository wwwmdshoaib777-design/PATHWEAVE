import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import {
  generateTeacherLoginCode,
  generateTeacherRecoveryPassword,
  hashSecret,
  isSameOriginRequest,
  isValidLoginCode,
  SESSION_COOKIE_NAME,
  verifySecret,
} from '../api/_lib/auth.js';
import { setSqlClientForTesting, type SqlClient } from '../api/_lib/db.js';
import loginHandler from '../api/auth/login.js';
import logoutHandler from '../api/auth/logout.js';
import meHandler from '../api/auth/me.js';
import recoverTeacherHandler from '../api/auth/recover-teacher.js';
import setupTeacherHandler from '../api/auth/setup-teacher.js';
import teacherStudentsHandler from '../api/teacher/students.js';

interface UserRow {
  id: string;
  login_code: string;
  display_name: string;
  role: 'student' | 'teacher';
  grade: number | null;
  preferred_language: 'en' | 'kn' | 'hi';
  teacher_id: string | null;
  password_hash: string;
  is_initial_teacher: boolean;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
  last_seen_at: Date;
}

interface RateLimitRow {
  bucket_key: string;
  scope: 'account' | 'ip';
  attempt_count: number;
  window_started_at: Date;
  blocked_until: Date | null;
  updated_at: Date;
}

/**
 * In-memory PostgreSQL emulator matching the exact queries and constraints
 * used by api/auth/* and api/teacher/students.ts (without needing live Neon access).
 */
class InMemoryAuthSql {
  users: UserRow[] = [];
  sessions: SessionRow[] = [];
  rateLimits = new Map<string, RateLimitRow>();

  private exec(sqlText: string, params: unknown[] = []): Record<string, unknown>[] {
    const q = sqlText.replace(/\s+/g, ' ').trim();

    if (
      q.startsWith('SELECT pg_advisory_xact_lock') ||
      q.startsWith('CREATE TABLE IF NOT EXISTS') ||
      q.startsWith('ALTER TABLE users ADD COLUMN IF NOT EXISTS') ||
      q.startsWith('CREATE UNIQUE INDEX IF NOT EXISTS') ||
      q.startsWith('CREATE INDEX IF NOT EXISTS')
    ) {
      return [];
    }

    // auth_rate_limits SELECT
    if (q.includes('FROM auth_rate_limits') && q.startsWith('SELECT')) {
      const bucketKey = String(params[0]);
      const row = this.rateLimits.get(bucketKey);
      const now = Date.now();
      if (!row || !row.blocked_until || row.blocked_until.getTime() <= now) {
        return [];
      }
      const retryAfter = Math.max(0, Math.ceil((row.blocked_until.getTime() - now) / 1000));
      return [{ retry_after: retryAfter }];
    }

    // auth_rate_limits UPSERT
    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      const [bucketKey, scope, windowSec, maxAttempts, blockSec] = params as [
        string,
        'account' | 'ip',
        number,
        number,
        number,
      ];
      // Enforce CHECK (scope IN ('account', 'ip'))
      assert.ok(scope === 'account' || scope === 'ip', `Invalid rate-limit scope: ${scope}`);
      const now = new Date();
      const existing = this.rateLimits.get(bucketKey);
      if (!existing) {
        const blockedUntil = 1 >= maxAttempts ? new Date(now.getTime() + blockSec * 1000) : null;
        this.rateLimits.set(bucketKey, {
          bucket_key: bucketKey,
          scope,
          attempt_count: 1,
          window_started_at: now,
          blocked_until: blockedUntil,
          updated_at: now,
        });
        return [{ retry_after: blockedUntil ? blockSec : 0 }];
      }

      const expired = existing.window_started_at.getTime() < now.getTime() - windowSec * 1000;
      const nextCount = expired ? 1 : existing.attempt_count + 1;
      const nextWindow = expired ? now : existing.window_started_at;
      const blockedUntil =
        nextCount >= maxAttempts ? new Date(now.getTime() + blockSec * 1000) : null;
      existing.attempt_count = nextCount;
      existing.window_started_at = nextWindow;
      existing.blocked_until = blockedUntil;
      existing.updated_at = now;
      return [{ retry_after: blockedUntil ? blockSec : 0 }];
    }

    // auth_rate_limits DELETE
    if (q.startsWith('DELETE FROM auth_rate_limits')) {
      this.rateLimits.delete(String(params[0]));
      return [];
    }

    // setup-teacher conditional INSERT
    if (q.startsWith('INSERT INTO users') && q.includes('WHERE NOT EXISTS')) {
      const [id, loginCode, displayName, preferredLanguage, passwordHash] = params as [
        string,
        string,
        string,
        'en' | 'kn' | 'hi',
        string,
      ];
      if (this.users.some((u) => u.role === 'teacher' || u.is_initial_teacher)) {
        return [];
      }
      if (this.users.some((u) => u.login_code.toLowerCase() === loginCode.toLowerCase())) {
        const err = new Error('duplicate key') as Error & { code?: string };
        err.code = '23505';
        throw err;
      }
      assert.equal(loginCode, loginCode.trim().toUpperCase());
      const now = new Date();
      const row: UserRow = {
        id,
        login_code: loginCode,
        display_name: displayName,
        role: 'teacher',
        grade: null,
        preferred_language: preferredLanguage,
        teacher_id: null,
        password_hash: passwordHash,
        is_initial_teacher: true,
        is_active: true,
        created_at: now,
        updated_at: now,
      };
      this.users.push(row);
      return [{ ...row }];
    }

    // student provisioning INSERT
    if (q.startsWith('INSERT INTO users') && q.includes("'student'")) {
      const [id, loginCode, displayName, grade, preferredLanguage, teacherId, passwordHash] =
        params as [string, string, string, number, 'en' | 'kn' | 'hi', string, string];
      if (this.users.some((u) => u.login_code.toLowerCase() === loginCode.toLowerCase())) {
        const err = new Error('duplicate key') as Error & { code?: string };
        err.code = '23505';
        throw err;
      }
      const now = new Date();
      const row: UserRow = {
        id,
        login_code: loginCode,
        display_name: displayName,
        role: 'student',
        grade,
        preferred_language: preferredLanguage,
        teacher_id: teacherId,
        password_hash: passwordHash,
        is_initial_teacher: false,
        is_active: true,
        created_at: now,
        updated_at: now,
      };
      this.users.push(row);
      return [{ ...row }];
    }

    // login lookup by login_code
    if (q.includes('FROM users WHERE login_code = $1')) {
      const code = String(params[0]);
      const found = this.users.find((u) => u.login_code === code);
      return found ? [{ ...found }] : [];
    }

    // recover-teacher lookup existing primary teacher
    if (
      q.includes('FROM users WHERE role = \'teacher\'') &&
      q.includes('ORDER BY is_initial_teacher DESC')
    ) {
      const teachers = this.users
        .filter((u) => u.role === 'teacher')
        .sort((a, b) => {
          if (a.is_initial_teacher !== b.is_initial_teacher) {
            return a.is_initial_teacher ? -1 : 1;
          }
          return a.created_at.getTime() - b.created_at.getTime();
        });
      return teachers[0] ? [{ ...teachers[0] }] : [];
    }

    // teacher students list
    if (q.includes("FROM users WHERE role = 'student' AND teacher_id = $1")) {
      const teacherId = String(params[0]);
      return this.users
        .filter((u) => u.role === 'student' && u.teacher_id === teacherId)
        .map((u) => ({ ...u }));
    }

    // recover-teacher UPDATE users
    if (
      q.startsWith('UPDATE users SET login_code =') &&
      q.includes("AND role = 'teacher' AND is_active = TRUE")
    ) {
      const [newLoginCode, passwordHash, teacherId] = params as [string, string, string];
      const target = this.users.find(
        (u) => u.id === teacherId && u.role === 'teacher' && u.is_active
      );
      if (!target) {
        return [];
      }
      if (
        this.users.some(
          (u) => u.id !== teacherId && u.login_code.toLowerCase() === newLoginCode.toLowerCase()
        )
      ) {
        const err = new Error('duplicate key') as Error & { code?: string };
        err.code = '23505';
        throw err;
      }
      assert.equal(newLoginCode, newLoginCode.trim().toUpperCase());
      target.login_code = newLoginCode;
      target.password_hash = passwordHash;
      target.updated_at = new Date();
      return [{ ...target }];
    }

    // INSERT session
    if (q.startsWith('INSERT INTO sessions')) {
      const [id, userId, tokenHash, expiresAt] = params as [string, string, string, string];
      const now = new Date();
      this.sessions.push({
        id,
        user_id: userId,
        token_hash: tokenHash,
        expires_at: new Date(expiresAt),
        revoked_at: null,
        created_at: now,
        last_seen_at: now,
      });
      return [];
    }

    // verifySessionRequest JOIN
    if (q.includes('FROM sessions s INNER JOIN users u ON u.id = s.user_id')) {
      const tokenHash = String(params[0]);
      const now = Date.now();
      const sess = this.sessions.find(
        (s) => s.token_hash === tokenHash && s.revoked_at === null && s.expires_at.getTime() > now
      );
      if (!sess) return [];
      const user = this.users.find((u) => u.id === sess.user_id && u.is_active);
      if (!user) return [];
      return [
        {
          session_id: sess.id,
          session_expires_at: sess.expires_at,
          ...user,
        },
      ];
    }

    // UPDATE sessions last_seen_at
    if (q.startsWith('UPDATE sessions SET last_seen_at = NOW() WHERE id = $1')) {
      const sess = this.sessions.find((s) => s.id === String(params[0]));
      if (sess) sess.last_seen_at = new Date();
      return [];
    }

    // revoke session by token_hash
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE token_hash = $1')) {
      const tokenHash = String(params[0]);
      for (const s of this.sessions) {
        if (s.token_hash === tokenHash && s.revoked_at === null) {
          s.revoked_at = new Date();
        }
      }
      return [];
    }

    // revoke all sessions for user_id
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id =')) {
      const userId = String(params[0]);
      for (const s of this.sessions) {
        if (s.user_id === userId && s.revoked_at === null) {
          s.revoked_at = new Date();
        }
      }
      return [];
    }

    throw new Error(`Unhandled SQL in test emulator: ${q}`);
  }

  toClient(): SqlClient {
    const tagFn = (strings: TemplateStringsArray, ...values: unknown[]) => {
      let text = '';
      strings.forEach((s, idx) => {
        text += s;
        if (idx < values.length) {
          text += `$${idx + 1}`;
        }
      });
      return { text, values };
    };

    interface MockSqlFn {
      (strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>;
      query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
      transaction: (
        cb: (txn: typeof tagFn) => Array<{ text: string; values: unknown[] }>
      ) => Promise<Record<string, unknown>[][]>;
    }

    const fn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const built = tagFn(strings, ...values);
      return Promise.resolve(this.exec(built.text, built.values));
    }) as MockSqlFn;

    fn.query = (text: string, params: unknown[] = []) => Promise.resolve(this.exec(text, params));
    fn.transaction = async (cb) => {
      // Snapshot for atomic rollback on error
      const usersSnap = structuredClone(this.users);
      const sessionsSnap = structuredClone(this.sessions);
      try {
        const queries = cb(tagFn);
        const results: Record<string, unknown>[][] = [];
        for (const q of queries) {
          results.push(this.exec(q.text, q.values));
        }
        return results;
      } catch (err) {
        this.users = usersSnap;
        this.sessions = sessionsSnap;
        throw err;
      }
    };

    return fn as unknown as SqlClient;
  }
}

interface MockResponseResult {
  status: number;
  headers: Record<string, string | string[]>;
  bodyText: string;
  json: Record<string, unknown>;
  sessionCookie: string | null;
}

async function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  options: {
    method: string;
    body?: unknown;
    cookie?: string | null;
    ip?: string;
    headers?: Record<string, string>;
  }
): Promise<MockResponseResult> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : '';
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as IncomingMessage;
  stream.method = options.method;
  stream.headers = {
    host: 'pathweave-ov7y.vercel.app',
    origin: 'https://pathweave-ov7y.vercel.app',
    'x-forwarded-for': options.ip ?? '203.0.113.10',
    ...(payload ? { 'content-type': 'application/json' } : {}),
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.headers ?? {}),
  };

  const headers: Record<string, string | string[]> = {};
  let bodyText = '';
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | string[]) {
      headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        bodyText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    },
  } as unknown as ServerResponse;

  await handler(stream, res);

  const setCookie = headers['set-cookie'];
  const rawSetCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  let sessionCookie: string | null = null;
  if (rawSetCookie && rawSetCookie.startsWith(`${SESSION_COOKIE_NAME}=`)) {
    sessionCookie = rawSetCookie.split(';')[0];
  }

  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    json = {};
  }

  return {
    status: res.statusCode,
    headers,
    bodyText,
    json,
    sessionCookie,
  };
}

async function runTests() {
  const db = new InMemoryAuthSql();
  setSqlClientForTesting(db.toClient());
  const originalBootstrap = process.env.TEACHER_BOOTSTRAP_CODE;
  const TEST_BOOTSTRAP_SECRET = 'PW-TEST-BOOTSTRAP-9f8e7d6c5b4a';
  process.env.TEACHER_BOOTSTRAP_CODE = TEST_BOOTSTRAP_SECRET;

  let passed = 0;
  const pass = (label: string) => {
    passed += 1;
    console.log(`  [PASS ${passed}] ${label}`);
  };

  try {
    // 1. Credential generators follow existing conventions
    const genCode = generateTeacherLoginCode('Raghavendra Kulkarni');
    assert.ok(isValidLoginCode(genCode), `Generated code invalid: ${genCode}`);
    assert.ok(genCode.startsWith('TCH-RAGHAV-'));
    const genPwd = generateTeacherRecoveryPassword();
    assert.match(genPwd, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.ok(genPwd.length === 14 && genPwd.length >= 8);
    pass('Teacher credential generators match normalization & high-entropy conventions');

    // 2. Method & same-origin protection checks
    const badMethod = await invokeHandler(recoverTeacherHandler, { method: 'GET' });
    assert.equal(badMethod.status, 405);

    const crossOrigin = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);

    const crossSiteFetch = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
      headers: { origin: '', 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(crossSiteFetch.status, 403);

    assert.equal(
      isSameOriginRequest({
        headers: {
          host: 'pathweave-ov7y.vercel.app',
          referer: 'https://attacker.example/page',
        },
      } as unknown as IncomingMessage),
      false
    );
    pass('HTTP method and same-origin (Origin, Referer, Sec-Fetch-Site) protections enforced');

    // 3. Recovery returns 404 when no teacher account exists (never inserts a duplicate/new teacher)
    const noTeacherRes = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
    });
    assert.equal(noTeacherRes.status, 404);
    assert.equal(db.users.length, 0);
    pass('Recovery refuses to create a new teacher when none exists (404)');

    // 4. Initial teacher setup + duplicate setup returns 409 + teacher creates a student
    const setupRes = await invokeHandler(setupTeacherHandler, {
      method: 'POST',
      body: {
        bootstrapCode: TEST_BOOTSTRAP_SECRET,
        name: 'Asha Devi',
        loginCode: 'OLD-TEACHER-01',
        password: 'OldForgottenPassword!99',
        preferredLanguage: 'kn',
      },
    });
    assert.equal(setupRes.status, 201);
    assert.ok(setupRes.sessionCookie);
    const oldTeacherCookieA = setupRes.sessionCookie;
    const originalTeacherId = (setupRes.json.user as { id: string }).id;

    // Second concurrent teacher session (simulating another logged-in device)
    const secondLoginRes = await invokeHandler(loginHandler, {
      method: 'POST',
      body: { loginCode: 'OLD-TEACHER-01', passcode: 'OldForgottenPassword!99' },
    });
    assert.equal(secondLoginRes.status, 200);
    const oldTeacherCookieB = secondLoginRes.sessionCookie;
    assert.ok(oldTeacherCookieB);

    // Confirm duplicate setup fails with 409
    const dupSetupRes = await invokeHandler(setupTeacherHandler, {
      method: 'POST',
      body: {
        bootstrapCode: TEST_BOOTSTRAP_SECRET,
        name: 'Duplicate',
        loginCode: 'TEACHER-02',
        password: 'AnotherPassword123',
      },
    });
    assert.equal(dupSetupRes.status, 409);

    // Create a student owned by this teacher to verify student & ownership survive recovery
    const createStudentRes = await invokeHandler(teacherStudentsHandler, {
      method: 'POST',
      cookie: oldTeacherCookieA,
      body: { name: 'Deepa Rao', grade: 7, preferredLanguage: 'kn' },
    });
    assert.equal(createStudentRes.status, 201);
    const studentLoginCode = (createStudentRes.json.student as { loginCode: string }).loginCode;
    const studentPin = String(createStudentRes.json.temporaryPin);
    pass('Initial teacher setup, second active session, 409 guard & student provisioning');

    // 5. Invalid bootstrap code rejected & rate-limited after 5 failed attempts
    for (let i = 1; i <= 4; i += 1) {
      const badCode = await invokeHandler(recoverTeacherHandler, {
        method: 'POST',
        ip: '198.51.100.77',
        body: { bootstrapCode: 'WRONG-CODE' },
      });
      assert.equal(badCode.status, 403, `Attempt ${i} should return 403`);
    }
    const fifthBad = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      ip: '198.51.100.77',
      body: { bootstrapCode: 'WRONG-CODE' },
    });
    assert.equal(fifthBad.status, 429, '5th failed recovery attempt should trigger 429 cooldown');
    assert.ok(Number(fifthBad.headers['retry-after']) > 0);
    // Even valid bootstrap code from blocked IP stays blocked during cooldown
    const blockedValid = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      ip: '198.51.100.77',
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
    });
    assert.equal(blockedValid.status, 429);
    pass('Invalid bootstrap codes rejected (403) and rate-limited (429 with Retry-After)');

    // 6. Valid teacher credential recovery rotates login code + salted scrypt hash & revokes old sessions
    const oldStoredHash = db.users.find((u) => u.id === originalTeacherId)!.password_hash;
    const recoverRes = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      ip: '203.0.113.20',
      cookie: oldTeacherCookieA,
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
    });
    assert.equal(recoverRes.status, 200);
    assert.equal(recoverRes.headers['cache-control'], 'no-store');
    assert.equal(recoverRes.headers['pragma'], 'no-cache');
    assert.ok(String(recoverRes.headers['set-cookie']).includes('Max-Age=0'));

    // Ensure no secret leaks (bootstrap code, password_hash, session token)
    assert.equal(recoverRes.bodyText.includes(TEST_BOOTSTRAP_SECRET), false);
    assert.equal(recoverRes.bodyText.includes('scrypt$'), false);
    assert.equal(recoverRes.bodyText.includes('password_hash'), false);

    const recoveredLoginCode = String(recoverRes.json.loginCode);
    const recoveredPassword = String(recoverRes.json.temporaryPassword);
    assert.equal(recoverRes.json.previousSessionsRevoked, true);
    assert.notEqual(recoveredLoginCode, 'OLD-TEACHER-01');
    assert.ok(isValidLoginCode(recoveredLoginCode));

    // Must NOT have created a duplicate teacher account
    const teacherRows = db.users.filter((u) => u.role === 'teacher');
    assert.equal(teacherRows.length, 1, 'Exactly one teacher account must exist');
    assert.equal(teacherRows[0].id, originalTeacherId, 'Teacher ID must remain unchanged');
    assert.notEqual(teacherRows[0].password_hash, oldStoredHash);
    assert.ok(teacherRows[0].password_hash.startsWith('scrypt$'));
    assert.equal(await verifySecret(recoveredPassword, teacherRows[0].password_hash), true);
    assert.equal(await verifySecret('OldForgottenPassword!99', teacherRows[0].password_hash), false);
    pass('Recovery updates existing teacher in-place with new login code & salted scrypt hash (no duplicates, no secret leaks)');

    // 7. Old teacher sessions are rejected immediately after recovery
    const oldMeA = await invokeHandler(meHandler, { method: 'GET', cookie: oldTeacherCookieA });
    assert.equal(oldMeA.status, 401, 'Old teacher session A must be rejected');
    const oldMeB = await invokeHandler(meHandler, { method: 'GET', cookie: oldTeacherCookieB });
    assert.equal(oldMeB.status, 401, 'Old teacher session B must be rejected');

    // Old credentials rejected
    const oldCredLogin = await invokeHandler(loginHandler, {
      method: 'POST',
      body: { loginCode: 'OLD-TEACHER-01', passcode: 'OldForgottenPassword!99' },
    });
    assert.equal(oldCredLogin.status, 401);
    pass('All previous teacher sessions and old credentials rejected after recovery');

    // 8. Recovered teacher logs in, sees existing student roster, logs out, and logs back in
    const newLogin1 = await invokeHandler(loginHandler, {
      method: 'POST',
      body: { loginCode: recoveredLoginCode.toLowerCase(), passcode: recoveredPassword },
    });
    assert.equal(newLogin1.status, 200);
    assert.ok(newLogin1.sessionCookie);
    assert.equal((newLogin1.json.user as { id: string }).id, originalTeacherId);

    const meAfterLogin = await invokeHandler(meHandler, {
      method: 'GET',
      cookie: newLogin1.sessionCookie,
    });
    assert.equal(meAfterLogin.status, 200);
    assert.equal((meAfterLogin.json.user as { loginCode: string }).loginCode, recoveredLoginCode);

    // Existing student account is still owned by recovered teacher!
    const studentsList = await invokeHandler(teacherStudentsHandler, {
      method: 'GET',
      cookie: newLogin1.sessionCookie,
    });
    assert.equal(studentsList.status, 200);
    const students = studentsList.json.students as Array<{ loginCode: string }>;
    assert.equal(students.length, 1);
    assert.equal(students[0].loginCode, studentLoginCode);

    // Logout revokes session
    const logoutRes = await invokeHandler(logoutHandler, {
      method: 'POST',
      cookie: newLogin1.sessionCookie,
    });
    assert.equal(logoutRes.status, 200);
    const meAfterLogout = await invokeHandler(meHandler, {
      method: 'GET',
      cookie: newLogin1.sessionCookie,
    });
    assert.equal(meAfterLogout.status, 401);

    // Log back in again after logout using recovered credentials
    const newLogin2 = await invokeHandler(loginHandler, {
      method: 'POST',
      body: { loginCode: recoveredLoginCode, passcode: recoveredPassword },
    });
    assert.equal(newLogin2.status, 200);
    assert.ok(newLogin2.sessionCookie);
    pass('Recovered teacher login -> roster preserved -> logout -> re-login verified');

    // 9. Student login remains completely intact
    const studentLogin = await invokeHandler(loginHandler, {
      method: 'POST',
      body: { loginCode: studentLoginCode, passcode: studentPin },
    });
    assert.equal(studentLogin.status, 200);
    assert.equal((studentLogin.json.user as { role: string }).role, 'student');
    assert.equal((studentLogin.json.user as { teacherId: string }).teacherId, originalTeacherId);
    pass('Existing student account login & teacher ownership preserved');

    // 10. Inactive teacher rejected with 403; missing bootstrap env returns 503
    db.users.find((u) => u.id === originalTeacherId)!.is_active = false;
    const inactiveRes = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
    });
    assert.equal(inactiveRes.status, 403);

    delete process.env.TEACHER_BOOTSTRAP_CODE;
    const missingEnvRes = await invokeHandler(recoverTeacherHandler, {
      method: 'POST',
      body: { bootstrapCode: TEST_BOOTSTRAP_SECRET },
    });
    assert.equal(missingEnvRes.status, 503);

    // Sanity check hashSecret uses unique random salts each call
    const h1 = await hashSecret('SameSecret123');
    const h2 = await hashSecret('SameSecret123');
    assert.notEqual(h1, h2);
    pass('Inactive teacher (403), missing bootstrap env (503), and unique random salts verified');

    console.log(`\nALL TEACHER CREDENTIAL RECOVERY TESTS PASSED (${passed}/10 suites).`);
  } finally {
    setSqlClientForTesting(null);
    if (originalBootstrap === undefined) {
      delete process.env.TEACHER_BOOTSTRAP_CODE;
    } else {
      process.env.TEACHER_BOOTSTRAP_CODE = originalBootstrap;
    }
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
