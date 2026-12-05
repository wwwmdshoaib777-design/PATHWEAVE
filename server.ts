import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import linkContactHandler from './api/auth/link-contact.js';
import loginHandler from './api/auth/login.js';
import logoutHandler from './api/auth/logout.js';
import meHandler from './api/auth/me.js';
import recoverTeacherHandler from './api/auth/recover-teacher.js';
import registerHandler from './api/auth/register.js';
import setupTeacherHandler from './api/auth/setup-teacher.js';
import syncHandler from './api/sync.js';
import teacherStudentsHandler from './api/teacher/students.js';

type ApiHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

function sendApiErrorJson(res: Response, statusCode: number, message: string): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  res.status(statusCode);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify({ error: message }));
}

function wrapApiHandler(handler: ApiHandler) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await handler(req, res);
      if (!res.headersSent && !res.writableEnded) {
        sendApiErrorJson(res, 500, 'API endpoint did not return a response.');
      }
    } catch {
      sendApiErrorJson(res, 500, 'Internal server error.');
    }
  };
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');

  // Execute serverless API routes directly without express.json() so each handler's
  // own bounded stream reader and payload limits match Vercel production behavior.
  app.all('/api/auth/me', wrapApiHandler(meHandler));
  app.all('/api/auth/login', wrapApiHandler(loginHandler));
  app.all('/api/auth/register', wrapApiHandler(registerHandler));
  app.all('/api/auth/logout', wrapApiHandler(logoutHandler));
  app.all('/api/auth/link-contact', wrapApiHandler(linkContactHandler));
  app.all('/api/auth/setup-teacher', wrapApiHandler(setupTeacherHandler));
  app.all('/api/auth/recover-teacher', wrapApiHandler(recoverTeacherHandler));
  app.all('/api/teacher/students', wrapApiHandler(teacherStudentsHandler));
  app.all('/api/sync', wrapApiHandler(syncHandler));

  // Block any unknown /api/* route (including /api/_lib/* and raw *.ts files)
  // from falling through to Vite middleware or static file serving.
  app.use('/api', (_req: Request, res: Response) => {
    sendApiErrorJson(res, 404, 'API endpoint not found.');
  });

  const httpServer = createHttpServer(app);

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: !hmrDisabled,
        ws: hmrDisabled ? false : { server: httpServer },
        fs: {
          deny: ['.env', '.env.*', path.resolve(__dirname, 'api')],
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, HOST, () => {
    console.log(`PATHWEAVE server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch(() => {
  console.error('Failed to start PATHWEAVE server.');
  process.exit(1);
});
