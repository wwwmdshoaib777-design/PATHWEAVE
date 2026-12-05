import type { IncomingMessage, ServerResponse } from 'node:http';
import { extractSessionToken, sendJson, verifySessionRequest } from '../_lib/auth.js';
import { DatabaseConfigError, ensureAuthSchema, getSql } from '../_lib/db.js';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' });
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

  try {
    const verified = await verifySessionRequest(req);
    if (!verified) {
      sendJson(res, 401, { error: 'Authentication required.' });
      return;
    }

    const sql = getSql();
    await sql.query(`UPDATE sessions SET last_seen_at = NOW() WHERE id = $1`, [verified.sessionId]);

    sendJson(res, 200, {
      user: verified.user,
      expiresAt: verified.expiresAt,
    });
  } catch {
    sendJson(res, 500, { error: 'Unable to verify active session.' });
  }
}
