import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildClearSessionCookie,
  extractSessionToken,
  isSameOriginRequest,
  revokeSessionByToken,
  sendJson,
} from '../_lib/auth.js';
import { DatabaseConfigError, ensureAuthSchema } from '../_lib/db.js';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    return;
  }

  if (!isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Cross-origin request rejected.' });
    return;
  }

  const rawToken = extractSessionToken(req);

  if (rawToken) {
    try {
      await ensureAuthSchema();
      await revokeSessionByToken(rawToken);
    } catch (error) {
      if (error instanceof DatabaseConfigError) {
        sendJson(
          res,
          503,
          { error: 'Server database configuration is missing.' },
          { 'Set-Cookie': buildClearSessionCookie() }
        );
        return;
      }
      sendJson(
        res,
        500,
        { error: 'Unable to revoke session.' },
        { 'Set-Cookie': buildClearSessionCookie() }
      );
      return;
    }
  }

  sendJson(
    res,
    200,
    { ok: true },
    {
      'Set-Cookie': buildClearSessionCookie(),
    }
  );
}
