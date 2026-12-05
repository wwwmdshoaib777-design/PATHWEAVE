import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getSql } from './db.js';

export type AuthUserRole = 'student' | 'teacher';
export type AuthLanguageCode = 'en' | 'kn' | 'hi';

export interface SafeUserProfile {
  id: string;
  loginCode: string;
  email: string | null;
  phone: string | null;
  name: string;
  role: AuthUserRole;
  grade: number | null;
  preferredLanguage: AuthLanguageCode;
  teacherId: string | null;
  createdAt: string;
}

export type ParsedContactIdentifier =
  | { kind: 'email'; value: string }
  | { kind: 'phone'; value: string };

export type ParsedLoginIdentifier =
  | ParsedContactIdentifier
  | { kind: 'login_code'; value: string };

export interface SafeManagedStudent extends SafeUserProfile {
  role: 'student';
  isActive: boolean;
}

export interface VerifiedSessionContext {
  sessionId: string;
  expiresAt: string;
  user: SafeUserProfile;
}

export interface RateLimitStatus {
  allowed: boolean;
  retryAfterSeconds: number;
}

export const SESSION_COOKIE_NAME = 'pw_session';
export const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60; // 14 days for offline-first continuity

const SCRYPT_KEYLEN = 64;
const SCRYPT_COST = 16384;
const SCRYPT_BLOCK_SIZE = 8;
const SCRYPT_PARALLELIZATION = 1;
const DUMMY_SCRYPT_SALT = '00112233445566778899aabbccddeeff';

const RATE_WINDOW_SECONDS = 15 * 60; // 15 minutes
const RATE_BLOCK_SECONDS = 5 * 60; // 5 minutes temporary cooldown (never permanent)
const ACCOUNT_MAX_FAILED_ATTEMPTS = 5;
const IP_MAX_FAILED_ATTEMPTS = 20;
const REGISTER_IP_MAX_ATTEMPTS = 10;
const BOOTSTRAP_IP_MAX_FAILED_ATTEMPTS = 5;
const RECOVERY_IP_MAX_FAILED_ATTEMPTS = 5;
const RECOVERY_GLOBAL_MAX_FAILED_ATTEMPTS = 15;
const RECOVERY_PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (5 bits/char)

const LOGIN_CODE_PATTERN = /^[A-Z0-9][A-Z0-9._-]{2,31}$/;
const EMAIL_LOCAL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const PHONE_CHARS_PATTERN = /^\+?[\d\s().-]+$/;
const MAX_JSON_BODY_BYTES = 16 * 1024;

function scryptDerive(secret: string, saltHex: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      secret,
      saltHex,
      SCRYPT_KEYLEN,
      { N: SCRYPT_COST, r: SCRYPT_BLOCK_SIZE, p: SCRYPT_PARALLELIZATION },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

export async function hashSecret(plainSecret: string): Promise<string> {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const derivedKey = await scryptDerive(plainSecret, saltHex);
  return `scrypt$${saltHex}$${derivedKey.toString('hex')}`;
}

export async function verifySecret(plainSecret: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }

  const [, saltHex, expectedHex] = parts;
  if (!saltHex || !expectedHex || expectedHex.length !== SCRYPT_KEYLEN * 2) {
    return false;
  }

  const expectedBuffer = Buffer.from(expectedHex, 'hex');
  if (expectedBuffer.length !== SCRYPT_KEYLEN) {
    return false;
  }

  const derivedKey = await scryptDerive(plainSecret, saltHex);
  if (derivedKey.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(derivedKey, expectedBuffer);
}

export async function dummyVerifySecret(plainSecret: string): Promise<void> {
  await scryptDerive(plainSecret, DUMMY_SCRYPT_SALT);
}

export function timingSafeSecretMatch(provided: string, expected: string): boolean {
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function buildSessionCookie(rawToken: string, maxAgeSeconds = SESSION_TTL_SECONDS): string {
  return `${SESSION_COOKIE_NAME}=${rawToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function buildClearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export function parseCookies(cookieHeader: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (!raw) {
    return {};
  }

  const parsed: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (name && value) {
      try {
        parsed[name] = decodeURIComponent(value);
      } catch {
        parsed[name] = value;
      }
    }
  }
  return parsed;
}

export function extractSessionToken(req: IncomingMessage): string | null {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token || token.length < 20 || token.length > 256) {
    return null;
  }
  return token;
}

export function normalizeLoginCode(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().toUpperCase();
}

export function isValidLoginCode(normalizedCode: string): boolean {
  return LOGIN_CODE_PATTERN.test(normalizedCode);
}

/**
 * Validates and normalizes an email address without backtracking regexes.
 */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 5 || trimmed.length > 254 || /\s/.test(trimmed)) {
    return null;
  }
  const atParts = trimmed.split('@');
  if (atParts.length !== 2) {
    return null;
  }
  const [local, domain] = atParts;
  if (
    !local ||
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !EMAIL_LOCAL_PATTERN.test(local)
  ) {
    return null;
  }
  if (!domain || domain.length > 253 || !domain.includes('.')) {
    return null;
  }
  const labels = domain.split('.');
  const tld = labels[labels.length - 1];
  if (!tld || tld.length < 2 || !/^[a-z]{2,}$/.test(tld)) {
    return null;
  }
  for (const label of labels) {
    if (!EMAIL_LABEL_PATTERN.test(label)) {
      return null;
    }
  }
  return trimmed;
}

/**
 * Validates and normalizes a mobile phone number (8-15 digits, optional leading '+').
 * Strips formatting characters (spaces, hyphens, parentheses, dots).
 */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32 || !PHONE_CHARS_PATTERN.test(trimmed)) {
    return null;
  }
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    return null;
  }
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Strictly parses an email address or mobile phone number (used for registration & account linking).
 */
export function parseContactIdentifier(raw: unknown): ParsedContactIdentifier | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254) {
    return null;
  }
  if (trimmed.includes('@')) {
    const email = normalizeEmail(trimmed);
    return email ? { kind: 'email', value: email } : null;
  }
  const phone = normalizePhone(trimmed);
  return phone ? { kind: 'phone', value: phone } : null;
}

/**
 * Parses a login identifier: email, mobile phone number, or legacy login code (for existing accounts).
 */
export function parseLoginIdentifier(raw: unknown): ParsedLoginIdentifier | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254) {
    return null;
  }
  if (trimmed.includes('@')) {
    const email = normalizeEmail(trimmed);
    return email ? { kind: 'email', value: email } : null;
  }
  if (PHONE_CHARS_PATTERN.test(trimmed)) {
    const phone = normalizePhone(trimmed);
    if (phone) {
      return { kind: 'phone', value: phone };
    }
  }
  const normalizedCode = normalizeLoginCode(trimmed);
  if (normalizedCode && normalizedCode.length <= 64 && isValidLoginCode(normalizedCode)) {
    return { kind: 'login_code', value: normalizedCode };
  }
  return null;
}

export function normalizePreferredLanguage(raw: unknown): AuthLanguageCode {
  if (raw === 'kn' || raw === 'hi' || raw === 'en') {
    return raw;
  }
  return 'en';
}

export function mapDbUserToSafeProfile(row: Record<string, unknown>): SafeUserProfile {
  return {
    id: String(row.id),
    loginCode: String(row.login_code),
    email: typeof row.email === 'string' && row.email.trim().length > 0 ? row.email.trim() : null,
    phone: typeof row.phone === 'string' && row.phone.trim().length > 0 ? row.phone.trim() : null,
    name: String(row.display_name),
    role: row.role === 'teacher' ? 'teacher' : 'student',
    grade: typeof row.grade === 'number' ? row.grade : null,
    preferredLanguage: normalizePreferredLanguage(row.preferred_language),
    teacherId: typeof row.teacher_id === 'string' ? row.teacher_id : null,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at ?? new Date().toISOString()),
  };
}

export function mapDbRowToManagedStudent(row: Record<string, unknown>): SafeManagedStudent {
  const base = mapDbUserToSafeProfile(row);
  return {
    ...base,
    role: 'student',
    isActive: row.is_active === true,
  };
}

export function generateSecureSixDigitPin(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export function generateStudentLoginCode(displayName: string, grade: number): string {
  const asciiAlphaNum = displayName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const namePrefix = (asciiAlphaNum.slice(0, 6) || 'STU').replace(/^[^A-Z0-9]+/, '') || 'STU';
  const suffix = String(crypto.randomInt(1000, 10000));
  return `${namePrefix}-G${grade}-${suffix}`.slice(0, 32);
}

export function generateTeacherLoginCode(displayName: string): string {
  const asciiAlphaNum = displayName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const namePrefix = (asciiAlphaNum.slice(0, 6) || 'MAIN').replace(/^[^A-Z0-9]+/, '') || 'MAIN';
  const suffix = String(crypto.randomInt(1000, 10000));
  return `TCH-${namePrefix}-${suffix}`.slice(0, 32);
}

/**
 * Generates a 12-character CSPRNG password formatted as XXXX-XXXX-XXXX
 * (60 bits of entropy, unambiguous uppercase/digits, satisfies 8-128 char policy).
 */
export function generateTeacherRecoveryPassword(): string {
  const groups: string[] = [];
  for (let g = 0; g < 3; g += 1) {
    let segment = '';
    for (let i = 0; i < 4; i += 1) {
      segment += RECOVERY_PASSWORD_ALPHABET[crypto.randomInt(0, RECOVERY_PASSWORD_ALPHABET.length)];
    }
    groups.push(segment);
  }
  return groups.join('-');
}

export async function createSession(
  userId: string
): Promise<{ sessionId: string; rawToken: string; expiresAt: string }> {
  const sql = getSql();
  const sessionId = `sess_${crypto.randomUUID()}`;
  const rawToken = generateSessionToken();
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

  await sql.query(
    `
      INSERT INTO sessions (id, user_id, token_hash, expires_at)
      VALUES ($1, $2, $3, $4::timestamptz)
    `,
    [sessionId, userId, tokenHash, expiresAt]
  );

  return { sessionId, rawToken, expiresAt };
}

export async function verifySessionRequest(
  req: IncomingMessage
): Promise<VerifiedSessionContext | null> {
  const rawToken = extractSessionToken(req);
  if (!rawToken) {
    return null;
  }

  const tokenHash = hashSessionToken(rawToken);
  const sql = getSql();

  const rows = await sql.query(
    `
      SELECT
        s.id AS session_id,
        s.expires_at AS session_expires_at,
        u.id,
        u.login_code,
        u.email,
        u.phone,
        u.display_name,
        u.role,
        u.grade,
        u.preferred_language,
        u.teacher_id,
        u.created_at
      FROM sessions s
      INNER JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > NOW()
        AND u.is_active = TRUE
      LIMIT 1
    `,
    [tokenHash]
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  const sessionId = String(row.session_id);
  const expiresAt =
    row.session_expires_at instanceof Date
      ? row.session_expires_at.toISOString()
      : String(row.session_expires_at);

  return {
    sessionId,
    expiresAt,
    user: mapDbUserToSafeProfile(row),
  };
}

export async function revokeSessionByToken(rawToken: string | null): Promise<void> {
  if (!rawToken) {
    return;
  }
  const tokenHash = hashSessionToken(rawToken);
  const sql = getSql();
  await sql.query(
    `
      UPDATE sessions
      SET revoked_at = NOW()
      WHERE token_hash = $1
        AND revoked_at IS NULL
    `,
    [tokenHash]
  );
}

export async function revokeAllSessionsForUser(userId: string): Promise<void> {
  const sql = getSql();
  await sql.query(
    `
      UPDATE sessions
      SET revoked_at = NOW()
      WHERE user_id = $1
        AND revoked_at IS NULL
    `,
    [userId]
  );
}

export async function requireAuthenticatedSession(
  req: IncomingMessage,
  res: ServerResponse
): Promise<VerifiedSessionContext | null> {
  const verified = await verifySessionRequest(req);
  if (!verified) {
    sendJson(res, 401, { error: 'Authentication required.' });
    return null;
  }
  return verified;
}

export async function requireTeacherSession(
  req: IncomingMessage,
  res: ServerResponse
): Promise<VerifiedSessionContext | null> {
  const verified = await requireAuthenticatedSession(req, res);
  if (!verified) {
    return null;
  }
  if (verified.user.role !== 'teacher') {
    sendJson(res, 403, { error: 'Teacher authorization is required.' });
    return null;
  }
  return verified;
}

function hashBucketIdentifier(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildAccountBucketKey(normalizedLoginCode: string): string {
  return `acct:${hashBucketIdentifier(normalizedLoginCode)}`;
}

function buildIpBucketKey(ip: string, prefix = 'login'): string {
  return `${prefix}_ip:${hashBucketIdentifier(ip)}`;
}

async function getBucketRetryAfter(bucketKey: string): Promise<number> {
  const sql = getSql();
  const rows = await sql.query(
    `
      SELECT GREATEST(0, CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW()))))::INTEGER AS retry_after
      FROM auth_rate_limits
      WHERE bucket_key = $1
        AND blocked_until IS NOT NULL
        AND blocked_until > NOW()
      LIMIT 1
    `,
    [bucketKey]
  );

  const retryAfter = Number(rows[0]?.retry_after ?? 0);
  return Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0;
}

async function recordFailureForBucket(
  bucketKey: string,
  scope: 'account' | 'ip',
  maxAttempts: number
): Promise<number> {
  const sql = getSql();
  const rows = await sql.query(
    `
      INSERT INTO auth_rate_limits (bucket_key, scope, attempt_count, window_started_at, blocked_until, updated_at)
      VALUES ($1, $2, 1, NOW(), NULL, NOW())
      ON CONFLICT (bucket_key) DO UPDATE SET
        attempt_count = CASE
          WHEN auth_rate_limits.window_started_at < NOW() - ($3 * INTERVAL '1 second') THEN 1
          ELSE auth_rate_limits.attempt_count + 1
        END,
        window_started_at = CASE
          WHEN auth_rate_limits.window_started_at < NOW() - ($3 * INTERVAL '1 second') THEN NOW()
          ELSE auth_rate_limits.window_started_at
        END,
        blocked_until = CASE
          WHEN (
            CASE
              WHEN auth_rate_limits.window_started_at < NOW() - ($3 * INTERVAL '1 second') THEN 1
              ELSE auth_rate_limits.attempt_count + 1
            END
          ) >= $4 THEN NOW() + ($5 * INTERVAL '1 second')
          ELSE NULL
        END,
        updated_at = NOW()
      RETURNING
        CASE
          WHEN blocked_until IS NOT NULL AND blocked_until > NOW()
          THEN GREATEST(1, CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW()))))::INTEGER
          ELSE 0
        END AS retry_after
    `,
    [bucketKey, scope, RATE_WINDOW_SECONDS, maxAttempts, RATE_BLOCK_SECONDS]
  );

  const retryAfter = Number(rows[0]?.retry_after ?? 0);
  return Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0;
}

export async function checkLoginRateLimit(
  normalizedLoginCode: string,
  clientIp: string
): Promise<RateLimitStatus> {
  const [accountRetry, ipRetry] = await Promise.all([
    getBucketRetryAfter(buildAccountBucketKey(normalizedLoginCode)),
    getBucketRetryAfter(buildIpBucketKey(clientIp, 'login')),
  ]);

  const retryAfterSeconds = Math.max(accountRetry, ipRetry);
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function recordFailedLoginAttempt(
  normalizedLoginCode: string,
  clientIp: string
): Promise<RateLimitStatus> {
  const [accountRetry, ipRetry] = await Promise.all([
    recordFailureForBucket(
      buildAccountBucketKey(normalizedLoginCode),
      'account',
      ACCOUNT_MAX_FAILED_ATTEMPTS
    ),
    recordFailureForBucket(buildIpBucketKey(clientIp, 'login'), 'ip', IP_MAX_FAILED_ATTEMPTS),
  ]);

  const retryAfterSeconds = Math.max(accountRetry, ipRetry);
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function clearAccountRateLimit(normalizedLoginCode: string): Promise<void> {
  const sql = getSql();
  await sql.query(`DELETE FROM auth_rate_limits WHERE bucket_key = $1`, [
    buildAccountBucketKey(normalizedLoginCode),
  ]);
}

export async function checkRegisterRateLimit(clientIp: string): Promise<RateLimitStatus> {
  const retryAfterSeconds = await getBucketRetryAfter(buildIpBucketKey(clientIp, 'register'));
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function recordRegisterAttempt(clientIp: string): Promise<RateLimitStatus> {
  const retryAfterSeconds = await recordFailureForBucket(
    buildIpBucketKey(clientIp, 'register'),
    'ip',
    REGISTER_IP_MAX_ATTEMPTS
  );
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function checkBootstrapRateLimit(clientIp: string): Promise<RateLimitStatus> {
  const retryAfterSeconds = await getBucketRetryAfter(buildIpBucketKey(clientIp, 'bootstrap'));
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function recordFailedBootstrapAttempt(clientIp: string): Promise<RateLimitStatus> {
  const retryAfterSeconds = await recordFailureForBucket(
    buildIpBucketKey(clientIp, 'bootstrap'),
    'ip',
    BOOTSTRAP_IP_MAX_FAILED_ATTEMPTS
  );
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function clearBootstrapRateLimit(clientIp: string): Promise<void> {
  const sql = getSql();
  await sql.query(`DELETE FROM auth_rate_limits WHERE bucket_key = $1`, [
    buildIpBucketKey(clientIp, 'bootstrap'),
  ]);
}

const RECOVERY_GLOBAL_BUCKET_KEY = 'recover_global:primary_teacher';

export async function checkRecoveryRateLimit(clientIp: string): Promise<RateLimitStatus> {
  const [ipRetry, globalRetry] = await Promise.all([
    getBucketRetryAfter(buildIpBucketKey(clientIp, 'recover')),
    getBucketRetryAfter(RECOVERY_GLOBAL_BUCKET_KEY),
  ]);

  const retryAfterSeconds = Math.max(ipRetry, globalRetry);
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function recordFailedRecoveryAttempt(clientIp: string): Promise<RateLimitStatus> {
  const [ipRetry, globalRetry] = await Promise.all([
    recordFailureForBucket(
      buildIpBucketKey(clientIp, 'recover'),
      'ip',
      RECOVERY_IP_MAX_FAILED_ATTEMPTS
    ),
    recordFailureForBucket(
      RECOVERY_GLOBAL_BUCKET_KEY,
      'account',
      RECOVERY_GLOBAL_MAX_FAILED_ATTEMPTS
    ),
  ]);

  const retryAfterSeconds = Math.max(ipRetry, globalRetry);
  return {
    allowed: retryAfterSeconds === 0,
    retryAfterSeconds,
  };
}

export async function clearRecoveryRateLimit(clientIp: string): Promise<void> {
  const sql = getSql();
  await Promise.all([
    sql.query(`DELETE FROM auth_rate_limits WHERE bucket_key = $1`, [
      buildIpBucketKey(clientIp, 'recover'),
    ]),
    sql.query(`DELETE FROM auth_rate_limits WHERE bucket_key = $1`, [RECOVERY_GLOBAL_BUCKET_KEY]),
  ]);
}

export function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0 && forwarded[0]) {
    return forwarded[0].split(',')[0].trim();
  }

  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim().length > 0) {
    return realIp.trim();
  }

  return req.socket?.remoteAddress?.trim() || 'unknown';
}

export function isSameOriginRequest(req: IncomingMessage): boolean {
  const fetchSiteHeader = req.headers['sec-fetch-site'];
  const fetchSite = (Array.isArray(fetchSiteHeader) ? fetchSiteHeader[0] : fetchSiteHeader)
    ?.trim()
    .toLowerCase();
  if (fetchSite === 'cross-site') {
    return false;
  }

  const hostHeader = req.headers['x-forwarded-host'] ?? req.headers.host;
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const expectedHost = rawHost?.split(',')[0]?.trim().toLowerCase();

  const originHeader = req.headers.origin;
  if (originHeader) {
    if (!expectedHost) {
      return false;
    }
    const originValue = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    try {
      const parsedOrigin = new URL(originValue);
      return parsedOrigin.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const refererHeader = req.headers.referer;
  if (refererHeader) {
    if (!expectedHost) {
      return false;
    }
    const refererValue = Array.isArray(refererHeader) ? refererHeader[0] : refererHeader;
    try {
      const parsedReferer = new URL(refererValue);
      return parsedReferer.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return true;
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>
): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }

  res.end(JSON.stringify(payload));
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  const maybeParsed = (req as IncomingMessage & { body?: unknown }).body;
  if (maybeParsed !== undefined) {
    if (typeof maybeParsed === 'string') {
      if (Buffer.byteLength(maybeParsed, 'utf8') > maxBytes) {
        return { ok: false, status: 413, error: 'Request payload is too large.' };
      }
      try {
        const parsed = JSON.parse(maybeParsed) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
        }
        return { ok: true, data: parsed as Record<string, unknown> };
      } catch {
        return { ok: false, status: 400, error: 'Invalid JSON request body.' };
      }
    }

    if (Buffer.isBuffer(maybeParsed)) {
      if (maybeParsed.length > maxBytes) {
        return { ok: false, status: 413, error: 'Request payload is too large.' };
      }
      try {
        const parsed = JSON.parse(maybeParsed.toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
        }
        return { ok: true, data: parsed as Record<string, unknown> };
      } catch {
        return { ok: false, status: 400, error: 'Invalid JSON request body.' };
      }
    }

    if (typeof maybeParsed === 'object' && maybeParsed !== null && !Array.isArray(maybeParsed)) {
      return { ok: true, data: maybeParsed as Record<string, unknown> };
    }

    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        return { ok: false, status: 413, error: 'Request payload is too large.' };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, status: 400, error: 'Failed to read request body.' };
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    return { ok: false, status: 400, error: 'Request body is required.' };
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body.' };
  }
}
