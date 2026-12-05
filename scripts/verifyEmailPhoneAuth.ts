import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import {
  normalizeEmail,
  normalizePhone,
  parseContactIdentifier,
  parseLoginIdentifier,
  SESSION_COOKIE_NAME,
  verifySecret,
} from '../api/_lib/auth.js';
import { setSqlClientForTesting, type SqlClient } from '../api/_lib/db.js';
import linkContactHandler from '../api/auth/link-contact.js';
import loginHandler from '../api/auth/login.js';
import logoutHandler from '../api/auth/logout.js';
import meHandler from '../api/auth/me.js';
import recoverTeacherHandler from '../api/auth/recover-teacher.js';
import registerHandler from '../api/auth/register.js';
import setupTeacherHandler from '../api/auth/setup-teacher.js';
import teacherStudentsHandler from '../api/teacher/students.js';

interface UserRow {
  id: string;
  login_code: string;
  email: string | null;
  phone: string | null;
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

function makeUniqueError(constraint: string): Error & { code: string; constraint: string } {
  const err = new Error(`duplicate key violates unique constraint "${constraint}"`) as Error & {
    code: string;
    constraint: string;
  };
  err.code = '23505';
  err.constraint = constraint;
  return err;
}

class InMemoryFullAuthSql {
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

    // auth_rate_limits
    if (q.includes('FROM auth_rate_limits') && q.startsWith('SELECT')) {
      const row = this.rateLimits.get(String(params[0]));
      const now = Date.now();
      if (!row || !row.blocked_until || row.blocked_until.getTime() <= now) {
        return [];
      }
      return [{ retry_after: Math.max(1, Math.ceil((row.blocked_until.getTime() - now) / 1000)) }];
    }

    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      const [bucketKey, scope, windowSec, maxAttempts, blockSec] = params as [
        string,
        'account' | 'ip',
        number,
        number,
        number,
      ];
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
      const blockedUntil =
        nextCount >= maxAttempts ? new Date(now.getTime() + blockSec * 1000) : null;
      existing.attempt_count = nextCount;
      existing.window_started_at = expired ? now : existing.window_started_at;
      existing.blocked_until = blockedUntil;
      existing.updated_at = now;
      return [{ retry_after: blockedUntil ? blockSec : 0 }];
    }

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
        throw makeUniqueError('idx_users_login_code_lower');
      }
      const now = new Date();
      const row: UserRow = {
        id,
        login_code: loginCode,
        email: null,
        phone: null,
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

    // register INSERT (includes email, phone in column list)
    if (q.startsWith('INSERT INTO users') && q.includes('VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9')) {
      const [
        id,
        loginCode,
        email,
        phone,
        displayName,
        role,
        grade,
        preferredLanguage,
        passwordHash,
      ] = params as [
        string,
        string,
        string | null,
        string | null,
        string,
        'student' | 'teacher',
        number | null,
        'en' | 'kn' | 'hi',
        string,
      ];
      if (email && this.users.some((u) => u.email?.toLowerCase() === email.toLowerCase())) {
        throw makeUniqueError('idx_users_email_lower');
      }
      if (phone && this.users.some((u) => u.phone === phone)) {
        throw makeUniqueError('idx_users_phone_unique');
      }
      if (this.users.some((u) => u.login_code.toLowerCase() === loginCode.toLowerCase())) {
        throw makeUniqueError('idx_users_login_code_lower');
      }
      const now = new Date();
      const row: UserRow = {
        id,
        login_code: loginCode,
        email,
        phone,
        display_name: displayName,
        role,
        grade,
        preferred_language: preferredLanguage,
        teacher_id: null,
        password_hash: passwordHash,
        is_initial_teacher: false,
        is_active: true,
        created_at: now,
        updated_at: now,
      };
      this.users.push(row);
      return [{ ...row }];
    }

    // teacher-provisioned student INSERT
    if (q.startsWith('INSERT INTO users') && q.includes("'student'")) {
      const [id, loginCode, displayName, grade, preferredLanguage, teacherId, passwordHash] =
        params as [string, string, string, number, 'en' | 'kn' | 'hi', string, string];
      if (this.users.some((u) => u.login_code.toLowerCase() === loginCode.toLowerCase())) {
        throw makeUniqueError('idx_users_login_code_lower');
      }
      const now = new Date();
      const row: UserRow = {
        id,
        login_code: loginCode,
        email: null,
        phone: null,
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

    // users SELECT: email conflict with id <> $2
    if (q.includes('FROM users') && q.includes('LOWER(email) = $1 AND id <> $2')) {
      const email = String(params[0]).toLowerCase();
      const excludeId = String(params[1]);
      return this.users
        .filter((u) => u.email?.toLowerCase() === email && u.id !== excludeId)
        .map((u) => ({ id: u.id }));
    }

    // users SELECT: phone conflict with id <> $2
    if (q.includes('FROM users') && q.includes('phone = $1 AND id <> $2')) {
      const phone = String(params[0]);
      const excludeId = String(params[1]);
      return this.users
        .filter((u) => u.phone === phone && u.id !== excludeId)
        .map((u) => ({ id: u.id }));
    }

    // users SELECT: by email
    if (q.includes('FROM users') && q.includes('WHERE LOWER(email) = $1')) {
      const email = String(params[0]).toLowerCase();
      const found = this.users.find((u) => u.email?.toLowerCase() === email);
      return found ? [{ ...found }] : [];
    }

    // users SELECT: by phone
    if (q.includes('FROM users') && q.includes('WHERE phone = $1')) {
      const phone = String(params[0]);
      const found = this.users.find((u) => u.phone === phone);
      return found ? [{ ...found }] : [];
    }

    // users SELECT: by login_code
    if (q.includes('FROM users') && q.includes('WHERE login_code = $1')) {
      const code = String(params[0]);
      const found = this.users.find((u) => u.login_code === code);
      return found ? [{ ...found }] : [];
    }

    // users SELECT: by id
    if (q.includes('FROM users') && q.includes('WHERE id = $1')) {
      const id = String(params[0]);
      const found = this.users.find((u) => u.id === id);
      return found ? [{ ...found }] : [];
    }

    // users SELECT: teacher roster
    if (q.includes('FROM users') && q.includes("WHERE role = 'student' AND teacher_id = $1")) {
      const teacherId = String(params[0]);
      return this.users
        .filter((u) => u.role === 'student' && u.teacher_id === teacherId)
        .map((u) => ({ ...u }));
    }

    // users SELECT: primary teacher for recovery
    if (q.includes('FROM users') && q.includes("WHERE role = 'teacher' ORDER BY is_initial_teacher DESC")) {
      const sorted = this.users
        .filter((u) => u.role === 'teacher')
        .sort((a, b) => {
          if (a.is_initial_teacher !== b.is_initial_teacher) {
            return a.is_initial_teacher ? -1 : 1;
          }
          return a.created_at.getTime() - b.created_at.getTime();
        });
      return sorted[0] ? [{ ...sorted[0] }] : [];
    }

    // users UPDATE: link-contact
    if (q.startsWith('UPDATE users SET email = $1, phone = $2, password_hash = $3')) {
      const [email, phone, passwordHash, userId] = params as [
        string | null,
        string | null,
        string,
        string,
      ];
      const row = this.users.find((u) => u.id === userId && u.is_active);
      if (!row) return [];
      if (email && this.users.some((u) => u.id !== userId && u.email?.toLowerCase() === email.toLowerCase())) {
        throw makeUniqueError('idx_users_email_lower');
      }
      if (phone && this.users.some((u) => u.id !== userId && u.phone === phone)) {
        throw makeUniqueError('idx_users_phone_unique');
      }
      row.email = email;
      row.phone = phone;
      row.password_hash = passwordHash;
      row.updated_at = new Date();
      return [{ ...row }];
    }

    // users UPDATE: recover-teacher
    if (q.startsWith('UPDATE users SET login_code = $1, password_hash = $2')) {
      const [newCode, passwordHash, teacherId] = params as [string, string, string];
      const row = this.users.find((u) => u.id === teacherId && u.role === 'teacher' && u.is_active);
      if (!row) return [];
      if (this.users.some((u) => u.id !== teacherId && u.login_code.toLowerCase() === newCode.toLowerCase())) {
        throw makeUniqueError('idx_users_login_code_lower');
      }
      row.login_code = newCode;
      row.password_hash = passwordHash;
      row.updated_at = new Date();
      return [{ ...row }];
    }

    // sessions INSERT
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

    // sessions JOIN users verify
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

    // sessions UPDATE last_seen_at
    if (q.startsWith('UPDATE sessions SET last_seen_at = NOW()')) {
      const sess = this.sessions.find((s) => s.id === String(params[0]));
      if (sess) sess.last_seen_at = new Date();
      return [];
    }

    // sessions revoke other sessions (id <> $2)
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND id <> $2')) {
      const [userId, keepSessionId] = params as [string, string];
      const now = new Date();
      for (const s of this.sessions) {
        if (s.user_id === userId && s.id !== keepSessionId && s.revoked_at === null) {
          s.revoked_at = now;
        }
      }
      return [];
    }

    // sessions revoke all for user
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1')) {
      const userId = String(params[0]);
      const now = new Date();
      for (const s of this.sessions) {
        if (s.user_id === userId && s.revoked_at === null) {
          s.revoked_at = now;
        }
      }
      return [];
    }

    // sessions revoke by token_hash
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE token_hash = $1')) {
      const tokenHash = String(params[0]);
      const now = new Date();
      for (const s of this.sessions) {
        if (s.token_hash === tokenHash && s.revoked_at === null) {
          s.revoked_at = now;
        }
      }
      return [];
    }

    throw new Error(`Unhandled SQL in test emulator: ${q}`);
  }

  asSqlClient(): SqlClient {
    const tagFn = (strings: TemplateStringsArray, ...values: unknown[]) => {
      let text = '';
      for (let i = 0; i < strings.length; i += 1) {
        text += strings[i];
        if (i < values.length) text += `$${i + 1}`;
      }
      return { text, values };
    };

    interface MockSqlFn {
      (strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>;
      query: (sqlText: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
      transaction: (
        builder: (txn: typeof tagFn) => Array<{ text: string; values: unknown[] }>
      ) => Promise<Array<Record<string, unknown>[]>>;
    }

    const fn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const compiled = tagFn(strings, ...values);
      return Promise.resolve(this.exec(compiled.text, compiled.values));
    }) as MockSqlFn;

    fn.query = (sqlText: string, params?: unknown[]) => Promise.resolve(this.exec(sqlText, params));
    fn.transaction = (builder) => {
      const queries = builder(tagFn);
      const results = queries.map((item) => this.exec(item.text, item.values));
      return Promise.resolve(results);
    };

    return fn as unknown as SqlClient;
  }
}

async function invoke(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: {
    method: string;
    body?: unknown;
    cookie?: string | null;
    ip?: string;
    origin?: string;
    fetchSite?: string;
  }
): Promise<{
  status: number;
  headers: Record<string, string | string[]>;
  json: Record<string, unknown>;
  bodyText: string;
  sessionCookie: string | null;
}> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as IncomingMessage;
  req.method = opts.method;
  req.url = '/api/test';
  req.headers = {
    host: 'pathweave.example.com',
    'x-forwarded-for': opts.ip ?? '198.51.100.10',
    ...(opts.origin ? { origin: opts.origin } : { origin: 'https://pathweave.example.com' }),
    ...(opts.fetchSite ? { 'sec-fetch-site': opts.fetchSite } : {}),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
  };

  const headers: Record<string, string | string[]> = {};
  let bodyText = '';
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | string[]) {
      headers[name.toLowerCase()] = value;
    },
    end(chunk?: string | Buffer) {
      if (chunk) bodyText += chunk.toString();
    },
  } as unknown as ServerResponse;

  await handler(req, res);

  const setCookie = headers['set-cookie'];
  const cookieList = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  let sessionCookie: string | null = null;
  for (const raw of cookieList) {
    if (raw.startsWith(`${SESSION_COOKIE_NAME}=`) && !raw.includes('Max-Age=0')) {
      sessionCookie = raw.split(';')[0];
    }
  }

  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    json = {};
  }

  return { status: res.statusCode, headers, json, bodyText, sessionCookie };
}

async function main() {
  const originalBootstrap = process.env.TEACHER_BOOTSTRAP_CODE;
  process.env.TEACHER_BOOTSTRAP_CODE = 'TEST-BOOTSTRAP-SECRET-2026';

  const db = new InMemoryFullAuthSql();
  setSqlClientForTesting(db.asSqlClient());

  let passed = 0;
  const pass = (label: string) => {
    passed += 1;
    console.log(`  [PASS ${passed}] ${label}`);
  };

  try {
    // 1. Contact & login identifier normalization
    assert.equal(normalizeEmail('  Asha.Rao@School.ORG '), 'asha.rao@school.org');
    assert.equal(normalizeEmail('bad@@email.com'), null);
    assert.equal(normalizeEmail('no-tld@localhost'), null);
    assert.equal(normalizePhone(' +91 98765-43210 '), '+919876543210');
    assert.equal(normalizePhone('(987) 654-3210'), '9876543210');
    assert.equal(normalizePhone('123456'), null); // 6-digit PIN is NOT a phone number
    assert.deepEqual(parseContactIdentifier('student@example.com'), {
      kind: 'email',
      value: 'student@example.com',
    });
    assert.deepEqual(parseContactIdentifier('98765 43210'), {
      kind: 'phone',
      value: '9876543210',
    });
    assert.equal(parseContactIdentifier('TEACHER-01'), null); // registration requires email or phone
    assert.deepEqual(parseLoginIdentifier('teacher-01'), {
      kind: 'login_code',
      value: 'TEACHER-01',
    });
    pass('Email, mobile phone, and legacy login-code parsing validated');

    // 2. Same-origin protection on register, login, and link-contact
    const crossRegister = await invoke(registerHandler, {
      method: 'POST',
      origin: 'https://evil.example.net',
      body: {
        name: 'Mallory',
        identifier: 'mallory@example.com',
        password: 'StrongPassword123',
        confirmPassword: 'StrongPassword123',
        role: 'student',
      },
    });
    assert.equal(crossRegister.status, 403);
    const crossSiteLink = await invoke(linkContactHandler, {
      method: 'POST',
      fetchSite: 'cross-site',
      body: {},
    });
    assert.equal(crossSiteLink.status, 403);
    pass('Same-origin & cross-site protections enforced on new auth endpoints');

    // 3. Seed existing legacy teacher + legacy student BEFORE new self-registrations
    const setupRes = await invoke(setupTeacherHandler, {
      method: 'POST',
      ip: '198.51.100.1',
      body: {
        bootstrapCode: 'TEST-BOOTSTRAP-SECRET-2026',
        name: 'Raghavendra Kulkarni',
        loginCode: 'TEACHER-LEGACY-01',
        password: 'LegacyTeacherPass!9',
        preferredLanguage: 'kn',
      },
    });
    assert.equal(setupRes.status, 201);
    const legacyTeacherId = String((setupRes.json.user as { id: string }).id);
    const legacyTeacherCookie1 = setupRes.sessionCookie!;
    assert.ok(legacyTeacherCookie1);

    const provStudentRes = await invoke(teacherStudentsHandler, {
      method: 'POST',
      cookie: legacyTeacherCookie1,
      body: { name: 'Chinmayi S', grade: 7, preferredLanguage: 'kn' },
    });
    assert.equal(provStudentRes.status, 201);
    const legacyStudent = provStudentRes.json.student as { id: string; loginCode: string };
    const legacyStudentPin = String(provStudentRes.json.temporaryPin);
    pass('Legacy login-code teacher and provisioned student created');

    // 4. Student self-registration with Email
    const regStudent = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.2',
      body: {
        name: 'Deepa Rao',
        identifier: 'Deepa.Rao@Example.com',
        password: 'StudentPass!2026',
        confirmPassword: 'StudentPass!2026',
        role: 'student',
        grade: 8,
        preferredLanguage: 'en',
      },
    });
    assert.equal(regStudent.status, 201);
    assert.ok(regStudent.sessionCookie);
    assert.equal(regStudent.bodyText.includes('scrypt$'), false);
    assert.equal(regStudent.bodyText.includes('StudentPass!2026'), false);
    const newStudent = regStudent.json.user as {
      id: string;
      email: string;
      phone: string | null;
      role: string;
      grade: number;
    };
    assert.equal(newStudent.email, 'deepa.rao@example.com');
    assert.equal(newStudent.phone, null);
    assert.equal(newStudent.role, 'student');
    assert.equal(newStudent.grade, 8);
    const storedStudentRow = db.users.find((u) => u.id === newStudent.id)!;
    assert.ok(storedStudentRow.password_hash.startsWith('scrypt$'));
    assert.equal(await verifySecret('StudentPass!2026', storedStudentRow.password_hash), true);
    pass('Student email registration stores salted scrypt hash and issues session cookie');

    // 5. Teacher self-registration with Mobile Phone (multiple teachers allowed alongside legacy teacher)
    const regTeacher = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.3',
      body: {
        name: 'Meena Patil',
        identifier: '+91 98765 43210',
        password: 'TeacherPass!2026',
        confirmPassword: 'TeacherPass!2026',
        role: 'teacher',
        preferredLanguage: 'hi',
      },
    });
    assert.equal(regTeacher.status, 201);
    assert.ok(regTeacher.sessionCookie);
    const newTeacher = regTeacher.json.user as {
      id: string;
      email: string | null;
      phone: string;
      role: string;
    };
    assert.equal(newTeacher.email, null);
    assert.equal(newTeacher.phone, '+919876543210');
    assert.equal(newTeacher.role, 'teacher');
    assert.equal(db.users.find((u) => u.id === newTeacher.id)!.is_initial_teacher, false);
    pass('Teacher mobile phone registration succeeds alongside existing initial teacher');

    // 6. Duplicate account prevention & validation checks
    const dupEmail = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.4',
      body: {
        name: 'Duplicate Student',
        identifier: 'DEEPA.RAO@example.com',
        password: 'AnotherPassword1',
        confirmPassword: 'AnotherPassword1',
        role: 'student',
      },
    });
    assert.equal(dupEmail.status, 409);

    const dupPhone = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.4',
      body: {
        name: 'Duplicate Teacher',
        identifier: '+91-98765-43210',
        password: 'AnotherPassword1',
        confirmPassword: 'AnotherPassword1',
        role: 'teacher',
      },
    });
    assert.equal(dupPhone.status, 409);

    const badConfirm = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.5',
      body: {
        name: 'Valid Name',
        identifier: 'fresh@example.com',
        password: 'Password123',
        confirmPassword: 'Password999',
        role: 'student',
      },
    });
    assert.equal(badConfirm.status, 400);

    const shortPass = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.5',
      body: {
        name: 'Valid Name',
        identifier: 'fresh@example.com',
        password: 'short',
        confirmPassword: 'short',
        role: 'student',
      },
    });
    assert.equal(shortPass.status, 400);

    const badRole = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.5',
      body: {
        name: 'Valid Name',
        identifier: 'fresh@example.com',
        password: 'Password123',
        confirmPassword: 'Password123',
        role: 'admin',
      },
    });
    assert.equal(badRole.status, 400);
    pass('Duplicate email/phone (409) and invalid registration inputs (400) rejected');

    // 7. Login with email & phone + role check without enumeration
    const studentEmailLogin = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.6',
      body: {
        identifier: 'DEEPA.RAO@EXAMPLE.COM',
        password: 'StudentPass!2026',
        expectedRole: 'student',
      },
    });
    assert.equal(studentEmailLogin.status, 200);
    assert.ok(studentEmailLogin.sessionCookie);

    const teacherPhoneLogin = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.7',
      body: {
        identifier: '+91 (98765) 43210',
        password: 'TeacherPass!2026',
        expectedRole: 'teacher',
      },
    });
    assert.equal(teacherPhoneLogin.status, 200);
    assert.ok(teacherPhoneLogin.sessionCookie);

    // Role mismatch after valid password -> 403, no cookie
    const studentAsTeacher = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.8',
      body: {
        identifier: 'deepa.rao@example.com',
        password: 'StudentPass!2026',
        expectedRole: 'teacher',
      },
    });
    assert.equal(studentAsTeacher.status, 403);
    assert.equal(studentAsTeacher.sessionCookie, null);

    // Wrong password with mismatched role -> generic 401 (no role enumeration!)
    const wrongPassAsTeacher = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.9',
      body: {
        identifier: 'deepa.rao@example.com',
        password: 'WrongPassword!1',
        expectedRole: 'teacher',
      },
    });
    assert.equal(wrongPassAsTeacher.status, 401);
    assert.equal(wrongPassAsTeacher.sessionCookie, null);
    pass('Email & phone logins work; role mismatch returns 403 only after password verification');

    // 8. Role-based access control & teacher isolation
    const unauthRoster = await invoke(teacherStudentsHandler, { method: 'GET' });
    assert.equal(unauthRoster.status, 401);

    const studentRosterGet = await invoke(teacherStudentsHandler, {
      method: 'GET',
      cookie: studentEmailLogin.sessionCookie,
    });
    assert.equal(studentRosterGet.status, 403);

    const studentRosterPost = await invoke(teacherStudentsHandler, {
      method: 'POST',
      cookie: studentEmailLogin.sessionCookie,
      body: { name: 'Hack Attempt', grade: 7 },
    });
    assert.equal(studentRosterPost.status, 403);

    // New teacher sees 0 students (cannot see legacy teacher's student!)
    const newTeacherRoster = await invoke(teacherStudentsHandler, {
      method: 'GET',
      cookie: teacherPhoneLogin.sessionCookie,
    });
    assert.equal(newTeacherRoster.status, 200);
    assert.equal((newTeacherRoster.json.students as unknown[]).length, 0);
    pass('RBAC enforces student 403, unauthenticated 401, and strict teacher roster isolation');

    // 9. Logout revokes session & re-login works
    const logoutStudent = await invoke(logoutHandler, {
      method: 'POST',
      cookie: studentEmailLogin.sessionCookie,
    });
    assert.equal(logoutStudent.status, 200);

    const meAfterLogout = await invoke(meHandler, {
      method: 'GET',
      cookie: studentEmailLogin.sessionCookie,
    });
    assert.equal(meAfterLogout.status, 401);

    const studentRelogin = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.11',
      body: {
        identifier: 'deepa.rao@example.com',
        password: 'StudentPass!2026',
        expectedRole: 'student',
      },
    });
    assert.equal(studentRelogin.status, 200);
    assert.ok(studentRelogin.sessionCookie);
    pass('Logout invalidates server session and re-login succeeds cleanly');

    // 10. Existing legacy login-code accounts work & link email/phone in-place without duplicates
    const legacyTeacherLogin2 = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.12',
      body: {
        identifier: 'TEACHER-LEGACY-01',
        password: 'LegacyTeacherPass!9',
        expectedRole: 'teacher',
      },
    });
    assert.equal(legacyTeacherLogin2.status, 200);
    const legacyTeacherCookie2 = legacyTeacherLogin2.sessionCookie!;

    // Unauthenticated link rejected
    const unauthLink = await invoke(linkContactHandler, {
      method: 'POST',
      body: { identifier: 'x@example.com', currentPassword: 'LegacyTeacherPass!9' },
    });
    assert.equal(unauthLink.status, 401);

    // Wrong current password rejected
    const badPassLink = await invoke(linkContactHandler, {
      method: 'POST',
      ip: '198.51.100.13',
      cookie: legacyTeacherCookie2,
      body: { identifier: 'raghav@school.org', currentPassword: 'WrongPassword' },
    });
    assert.equal(badPassLink.status, 401);

    // Duplicate email rejected with 409
    const conflictLink = await invoke(linkContactHandler, {
      method: 'POST',
      ip: '198.51.100.13',
      cookie: legacyTeacherCookie2,
      body: { identifier: 'deepa.rao@example.com', currentPassword: 'LegacyTeacherPass!9' },
    });
    assert.equal(conflictLink.status, 409);

    // Valid link + password upgrade on legacy teacher in-place
    const teacherCountBefore = db.users.filter((u) => u.role === 'teacher').length;
    const linkTeacherOk = await invoke(linkContactHandler, {
      method: 'POST',
      ip: '198.51.100.13',
      cookie: legacyTeacherCookie2,
      body: {
        identifier: 'Raghav@School.ORG',
        currentPassword: 'LegacyTeacherPass!9',
        newPassword: 'UpgradedTeacher!2026',
        confirmNewPassword: 'UpgradedTeacher!2026',
      },
    });
    assert.equal(linkTeacherOk.status, 200);
    assert.equal(linkTeacherOk.json.passwordUpdated, true);
    assert.equal((linkTeacherOk.json.user as { id: string }).id, legacyTeacherId);
    assert.equal((linkTeacherOk.json.user as { email: string }).email, 'raghav@school.org');
    assert.equal(db.users.filter((u) => u.role === 'teacher').length, teacherCountBefore);

    // Other older teacher session revoked when password updated; current stays valid
    const oldSessCheck = await invoke(meHandler, { method: 'GET', cookie: legacyTeacherCookie1 });
    assert.equal(oldSessCheck.status, 401);
    const currSessCheck = await invoke(meHandler, { method: 'GET', cookie: legacyTeacherCookie2 });
    assert.equal(currSessCheck.status, 200);

    // Legacy teacher can now log in with email + new password and still owns legacy student!
    const migratedTeacherLogin = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.14',
      body: {
        identifier: 'raghav@school.org',
        password: 'UpgradedTeacher!2026',
        expectedRole: 'teacher',
      },
    });
    assert.equal(migratedTeacherLogin.status, 200);
    const migratedRoster = await invoke(teacherStudentsHandler, {
      method: 'GET',
      cookie: migratedTeacherLogin.sessionCookie,
    });
    assert.equal(migratedRoster.status, 200);
    assert.equal((migratedRoster.json.students as Array<{ id: string }>)[0].id, legacyStudent.id);

    // Legacy student signs in with code + 6-digit PIN, links mobile phone + new password
    const legacyStudentLogin = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.15',
      body: {
        identifier: legacyStudent.loginCode,
        password: legacyStudentPin,
        expectedRole: 'student',
      },
    });
    assert.equal(legacyStudentLogin.status, 200);

    const linkStudentOk = await invoke(linkContactHandler, {
      method: 'POST',
      ip: '198.51.100.15',
      cookie: legacyStudentLogin.sessionCookie,
      body: {
        identifier: '91234 56789',
        currentPassword: legacyStudentPin,
        newPassword: 'ChinmayiNewPass!9',
        confirmNewPassword: 'ChinmayiNewPass!9',
      },
    });
    assert.equal(linkStudentOk.status, 200);
    assert.equal((linkStudentOk.json.user as { id: string }).id, legacyStudent.id);
    assert.equal((linkStudentOk.json.user as { phone: string }).phone, '9123456789');
    assert.equal((linkStudentOk.json.user as { teacherId: string }).teacherId, legacyTeacherId);

    // Legacy student now logs in with phone + new password
    const migratedStudentLogin = await invoke(loginHandler, {
      method: 'POST',
      ip: '198.51.100.16',
      body: {
        identifier: '91234-56789',
        password: 'ChinmayiNewPass!9',
        expectedRole: 'student',
      },
    });
    assert.equal(migratedStudentLogin.status, 200);
    assert.equal((migratedStudentLogin.json.user as { id: string }).id, legacyStudent.id);
    pass('Legacy teacher & student link email/phone + upgrade passwords in-place preserving IDs & ownership');

    // 11. Existing teacher recovery still targets initial teacher cleanly without disturbing linked email or other teachers
    const recoverRes = await invoke(recoverTeacherHandler, {
      method: 'POST',
      ip: '198.51.100.17',
      body: { bootstrapCode: 'TEST-BOOTSTRAP-SECRET-2026' },
    });
    assert.equal(recoverRes.status, 200);
    assert.equal((recoverRes.json.user as { id: string }).id, legacyTeacherId);
    assert.equal((recoverRes.json.user as { email: string }).email, 'raghav@school.org');
    pass('Legacy teacher recovery remains intact and preserves linked email & students');

    // 12. Registration rate limiting blocks excessive attempts from same IP
    for (let i = 0; i < 10; i += 1) {
      await invoke(registerHandler, {
        method: 'POST',
        ip: '198.51.100.99',
        body: {
          name: `Burst User ${i}`,
          identifier: `burst${i}@example.com`,
          password: 'BurstPassword!123',
          confirmPassword: 'BurstPassword!123',
          role: 'student',
        },
      });
    }
    const rateBlocked = await invoke(registerHandler, {
      method: 'POST',
      ip: '198.51.100.99',
      body: {
        name: 'Burst Blocked',
        identifier: 'burst_blocked@example.com',
        password: 'BurstPassword!123',
        confirmPassword: 'BurstPassword!123',
        role: 'student',
      },
    });
    assert.equal(rateBlocked.status, 429);
    assert.ok(Number(rateBlocked.headers['retry-after']) > 0);
    pass('Registration IP rate limiting returns 429 with Retry-After');

    console.log(`\nALL EMAIL/PHONE AUTH & MIGRATION TESTS PASSED (${passed}/12 suites).`);
  } finally {
    setSqlClientForTesting(null);
    if (originalBootstrap === undefined) {
      delete process.env.TEACHER_BOOTSTRAP_CODE;
    } else {
      process.env.TEACHER_BOOTSTRAP_CODE = originalBootstrap;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
