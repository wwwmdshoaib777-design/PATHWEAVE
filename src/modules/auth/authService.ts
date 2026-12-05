import { AuthUser, LanguageCode, ManagedStudentAccount } from '../../types/domain';
import { storageService } from '../storage/storageService';

const PREF_CACHED_AUTH_USER_KEY = 'auth_cached_user';
const REQUEST_TIMEOUT_MS = 10000;

export interface SetupTeacherInput {
  bootstrapCode: string;
  name: string;
  loginCode: string;
  password: string;
  preferredLanguage: LanguageCode;
}

export interface ProvisionStudentInput {
  name: string;
  grade: number;
  preferredLanguage: LanguageCode;
  loginCode?: string;
}

export interface RegisterAccountInput {
  name: string;
  identifier: string;
  password: string;
  confirmPassword: string;
  role: 'student' | 'teacher';
  grade?: number;
  preferredLanguage?: LanguageCode;
}

export interface LinkContactInput {
  currentPassword: string;
  identifier?: string;
  email?: string;
  phone?: string;
  newPassword?: string;
  confirmNewPassword?: string;
}

export type AuthModalMode = 'login' | 'register' | 'recover';

export interface ProvisionedStudentResult {
  student: ManagedStudentAccount;
  temporaryPin: string;
}

export interface TeacherRecoveryResult {
  user: AuthUser;
  loginCode: string;
  temporaryPassword: string;
  previousSessionsRevoked: boolean;
}

export type SessionCheckResult =
  | { status: 'authenticated'; user: AuthUser; expiresAt: string }
  | { status: 'unauthenticated' }
  | { status: 'unreachable'; httpStatus?: number; reason?: string };

export class AuthApiError extends Error {
  status: number;
  retryAfterSeconds?: number;

  constructor(message: string, status: number, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AuthApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function isJsonResponse(res: Response): boolean {
  const contentType = res.headers.get('content-type') ?? '';
  return contentType.toLowerCase().includes('application/json');
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function createNetworkError(error: unknown, offlineMessage: string): AuthApiError {
  if (isAbortError(error)) {
    return new AuthApiError('Authentication request timed out. Please try again.', 0);
  }
  return new AuthApiError(offlineMessage, 0);
}

function describeNonJsonResponse(status: number): string {
  if (status === 401) {
    return 'Authentication required. Please sign in again.';
  }
  if (status === 403) {
    return 'Access denied by the authentication server (HTTP 403).';
  }
  if (status === 404) {
    return 'This authentication endpoint was not found on the server (HTTP 404). The deployment may need to be updated.';
  }
  if (status === 405) {
    return 'Request method is not supported by this authentication endpoint (HTTP 405).';
  }
  if (status >= 500) {
    return `Authentication server error (HTTP ${status}). Please try again shortly.`;
  }
  if (status >= 200 && status < 300) {
    return 'Authentication endpoint returned an unexpected non-JSON response. Ensure the API server is running.';
  }
  return `Authentication endpoint returned an unexpected response (HTTP ${status}).`;
}

function sanitizeCachedUser(user: AuthUser): AuthUser {
  return {
    id: String(user.id),
    loginCode: String(user.loginCode),
    email: typeof user.email === 'string' && user.email.trim().length > 0 ? user.email.trim() : null,
    phone: typeof user.phone === 'string' && user.phone.trim().length > 0 ? user.phone.trim() : null,
    name: String(user.name),
    role: user.role === 'teacher' ? 'teacher' : 'student',
    grade: typeof user.grade === 'number' ? user.grade : null,
    preferredLanguage:
      user.preferredLanguage === 'kn' || user.preferredLanguage === 'hi'
        ? user.preferredLanguage
        : 'en',
    teacherId: typeof user.teacherId === 'string' ? user.teacherId : null,
    createdAt: String(user.createdAt),
  };
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  try {
    return await fetch(url, {
      ...init,
      headers,
      credentials: 'include',
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timeout);
  }
}

async function parseErrorResponse(res: Response, fallbackMessage: string): Promise<AuthApiError> {
  const retryHeader = res.headers.get('retry-after');
  const retryAfterSeconds = retryHeader ? Number(retryHeader) : undefined;

  if (!isJsonResponse(res)) {
    return new AuthApiError(describeNonJsonResponse(res.status), res.status);
  }

  const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const message =
    typeof data?.error === 'string' && data.error.trim().length > 0
      ? data.error
      : fallbackMessage;

  return new AuthApiError(
    message,
    res.status,
    Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : undefined
  );
}

class AuthService {
  /**
   * Stores display-only profile metadata in IndexedDB for offline UI continuity.
   * Session tokens, passwords, and PINs are NEVER persisted in IndexedDB or localStorage.
   */
  async getCachedDisplayUser(): Promise<AuthUser | null> {
    const adapter = await storageService.getAdapter();
    const cached = await adapter.get<AuthUser>('preferences', PREF_CACHED_AUTH_USER_KEY);
    if (!cached || typeof cached.id !== 'string' || typeof cached.loginCode !== 'string') {
      return null;
    }
    return sanitizeCachedUser(cached);
  }

  async saveCachedDisplayUser(user: AuthUser): Promise<void> {
    const adapter = await storageService.getAdapter();
    await adapter.put('preferences', PREF_CACHED_AUTH_USER_KEY, sanitizeCachedUser(user));
  }

  async clearCachedDisplayUser(): Promise<void> {
    const adapter = await storageService.getAdapter();
    await adapter.delete('preferences', PREF_CACHED_AUTH_USER_KEY);
  }

  async fetchCurrentSession(): Promise<SessionCheckResult> {
    try {
      const res = await fetchWithTimeout('/api/auth/me', { method: 'GET' });
      if (!isJsonResponse(res)) {
        return {
          status: 'unreachable',
          httpStatus: res.status,
          reason: describeNonJsonResponse(res.status),
        };
      }
      if (res.status === 401) {
        return { status: 'unauthenticated' };
      }
      if (!res.ok) {
        const parsed = await parseErrorResponse(res, `Session check failed (HTTP ${res.status}).`);
        return {
          status: 'unreachable',
          httpStatus: res.status,
          reason: parsed.message,
        };
      }
      const data = (await res.json().catch(() => null)) as {
        user?: AuthUser;
        expiresAt?: string;
      } | null;
      if (!data?.user || typeof data.user.id !== 'string') {
        return {
          status: 'unreachable',
          httpStatus: res.status,
          reason: 'Server returned an incomplete session response.',
        };
      }
      const cleanUser = sanitizeCachedUser(data.user);
      await this.saveCachedDisplayUser(cleanUser);
      return {
        status: 'authenticated',
        user: cleanUser,
        expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
      };
    } catch (error) {
      return {
        status: 'unreachable',
        reason: isAbortError(error)
          ? 'Session check timed out.'
          : 'Unable to reach authentication server.',
      };
    }
  }

  async login(
    identifier: string,
    password: string,
    expectedRole?: 'student' | 'teacher'
  ): Promise<{ user: AuthUser; expiresAt: string }> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: identifier.trim(),
          password,
          ...(expectedRole ? { expectedRole } : {}),
        }),
      });
    } catch (error) {
      throw createNetworkError(
        error,
        'Unable to reach authentication server. Check your internet connection.'
      );
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Sign-in failed. Check your email, phone number, and password.');
    }

    const data = (await res.json()) as { user: AuthUser; expiresAt: string };
    const cleanUser = sanitizeCachedUser(data.user);
    await this.saveCachedDisplayUser(cleanUser);
    return { user: cleanUser, expiresAt: data.expiresAt };
  }

  async register(
    input: RegisterAccountInput
  ): Promise<{ user: AuthUser; expiresAt: string }> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: input.name.trim(),
          identifier: input.identifier.trim(),
          password: input.password,
          confirmPassword: input.confirmPassword,
          role: input.role,
          ...(input.role === 'student' && typeof input.grade === 'number'
            ? { grade: input.grade }
            : {}),
          ...(input.preferredLanguage ? { preferredLanguage: input.preferredLanguage } : {}),
        }),
      });
    } catch (error) {
      throw createNetworkError(
        error,
        'Unable to reach authentication server. Check your internet connection.'
      );
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Unable to create account right now.');
    }

    const data = (await res.json()) as { user: AuthUser; expiresAt: string };
    const cleanUser = sanitizeCachedUser(data.user);
    await this.saveCachedDisplayUser(cleanUser);
    return { user: cleanUser, expiresAt: data.expiresAt };
  }

  async linkContact(
    input: LinkContactInput
  ): Promise<{ user: AuthUser; passwordUpdated: boolean }> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/auth/link-contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: input.currentPassword,
          ...(input.identifier?.trim() ? { identifier: input.identifier.trim() } : {}),
          ...(input.email?.trim() ? { email: input.email.trim() } : {}),
          ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
          ...(input.newPassword ? { newPassword: input.newPassword } : {}),
          ...(input.confirmNewPassword !== undefined
            ? { confirmNewPassword: input.confirmNewPassword }
            : {}),
        }),
      });
    } catch (error) {
      throw createNetworkError(
        error,
        'Unable to reach authentication server. Check your internet connection.'
      );
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Unable to update account contact details.');
    }

    const data = (await res.json()) as { user: AuthUser; passwordUpdated?: boolean };
    const cleanUser = sanitizeCachedUser(data.user);
    await this.saveCachedDisplayUser(cleanUser);
    return { user: cleanUser, passwordUpdated: data.passwordUpdated === true };
  }

  async setupInitialTeacher(
    input: SetupTeacherInput
  ): Promise<{ user: AuthUser; expiresAt: string }> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/auth/setup-teacher', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bootstrapCode: input.bootstrapCode.trim(),
          name: input.name.trim(),
          loginCode: input.loginCode.trim().toUpperCase(),
          password: input.password,
          preferredLanguage: input.preferredLanguage,
        }),
      });
    } catch (error) {
      throw createNetworkError(
        error,
        'Unable to reach authentication server. Check your internet connection.'
      );
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Initial teacher setup failed.');
    }

    const data = (await res.json()) as { user: AuthUser; expiresAt: string };
    const cleanUser = sanitizeCachedUser(data.user);
    await this.saveCachedDisplayUser(cleanUser);
    return { user: cleanUser, expiresAt: data.expiresAt };
  }

  /**
   * Recovers the existing teacher account using the server-side TEACHER_BOOTSTRAP_CODE.
   * Returned credentials are kept strictly in caller memory and NEVER stored locally.
   */
  async recoverTeacherCredentials(bootstrapCode: string): Promise<TeacherRecoveryResult> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/auth/recover-teacher', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bootstrapCode: bootstrapCode.trim(),
        }),
      });
    } catch (error) {
      throw createNetworkError(
        error,
        'Unable to reach authentication server. Check your internet connection.'
      );
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Teacher credential recovery failed.');
    }

    const data = (await res.json()) as {
      user?: AuthUser;
      loginCode?: unknown;
      temporaryPassword?: unknown;
      previousSessionsRevoked?: unknown;
    };

    if (
      !data?.user ||
      typeof data.loginCode !== 'string' ||
      typeof data.temporaryPassword !== 'string' ||
      !data.loginCode ||
      !data.temporaryPassword
    ) {
      throw new AuthApiError('Server returned an incomplete recovery response.', 500);
    }

    // All prior server sessions were revoked; clear any cached offline display user
    await this.clearCachedDisplayUser();

    return {
      user: sanitizeCachedUser(data.user),
      loginCode: data.loginCode,
      temporaryPassword: data.temporaryPassword,
      previousSessionsRevoked: data.previousSessionsRevoked === true,
    };
  }

  async logout(): Promise<void> {
    try {
      await fetchWithTimeout('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local display metadata even if offline or server unreachable
    } finally {
      await this.clearCachedDisplayUser();
    }
  }

  async listTeacherStudents(): Promise<ManagedStudentAccount[]> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/teacher/students', { method: 'GET' });
    } catch (error) {
      throw createNetworkError(error, 'Unable to load student accounts while offline.');
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Unable to load student accounts.');
    }

    const data = (await res.json()) as { students?: ManagedStudentAccount[] };
    return Array.isArray(data.students) ? data.students : [];
  }

  async createTeacherStudent(input: ProvisionStudentInput): Promise<ProvisionedStudentResult> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/teacher/students', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: input.name.trim(),
          grade: input.grade,
          preferredLanguage: input.preferredLanguage,
          ...(input.loginCode?.trim()
            ? { loginCode: input.loginCode.trim().toUpperCase() }
            : {}),
        }),
      });
    } catch (error) {
      throw createNetworkError(error, 'Unable to reach server to create student account.');
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Unable to create student account.');
    }

    const data = (await res.json()) as ProvisionedStudentResult;
    return {
      student: data.student,
      temporaryPin: data.temporaryPin,
    };
  }

  async resetStudentPin(studentId: string): Promise<ProvisionedStudentResult> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/teacher/students', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          studentId,
          action: 'reset_pin',
        }),
      });
    } catch (error) {
      throw createNetworkError(error, 'Unable to reach server to reset student PIN.');
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Unable to reset student PIN.');
    }

    return (await res.json()) as ProvisionedStudentResult;
  }

  async setStudentActive(studentId: string, isActive: boolean): Promise<ManagedStudentAccount> {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/teacher/students', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          studentId,
          action: 'set_active',
          isActive,
        }),
      });
    } catch (error) {
      throw createNetworkError(error, 'Unable to reach server to update student status.');
    }

    if (!res.ok || !isJsonResponse(res)) {
      throw await parseErrorResponse(res, 'Unable to update student status.');
    }

    const data = (await res.json()) as { student: ManagedStudentAccount };
    return data.student;
  }
}

export const authService = new AuthService();
