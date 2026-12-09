import { serve } from '@hono/node-server';
import { config as loadDotenv } from 'dotenv';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { createApp } from './app.js';
import type { RuntimeEnv } from './env.js';
import { recoverQueuedTasks } from './services/tasks.js';

const currentDirectory = process.cwd();
const repositoryRoot = currentDirectory.endsWith(`${sep}apps${sep}api`)
  ? resolve(currentDirectory, '../..')
  : currentDirectory;
loadDotenv({ path: resolve(repositoryRoot, '.env') });

const app = createApp();
const env: RuntimeEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
  CREDENTIAL_ENCRYPTION_KEY: process.env.CREDENTIAL_ENCRYPTION_KEY,
  CORS_ORIGINS: process.env.CORS_ORIGINS ?? '*',
  ALLOW_PAID_PROVIDERS: process.env.ALLOW_PAID_PROVIDERS,
  MODEL_TIMEOUT_MS: process.env.MODEL_TIMEOUT_MS,
  ADMIN_ALERT_EMAIL: process.env.ADMIN_ALERT_EMAIL,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  ALERT_EMAIL_FROM: process.env.ALERT_EMAIL_FROM,
  BREVO_API_KEY: process.env.BREVO_API_KEY,
  BREVO_SENDER_EMAIL: process.env.BREVO_SENDER_EMAIL,
  ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL,
  NODE_ENV: process.env.NODE_ENV,
  PORT: process.env.PORT,
};

const staticRoot = resolve(repositoryRoot, 'apps/web/dist');
const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

async function serveDashboard(request: Request): Promise<Response> {
  const url = new URL(request.url);
  let requestedPath: string;
  try {
    requestedPath = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const candidate = resolve(staticRoot, `.${requestedPath}`);
  if (candidate !== staticRoot && !candidate.startsWith(`${staticRoot}${sep}`)) {
    return new Response('Not found', { status: 404 });
  }
  try {
    const info = await stat(candidate);
    if (info.isFile()) {
      const bytes = await readFile(candidate);
      return new Response(bytes, {
        headers: { 'content-type': mimeTypes[extname(candidate)] ?? 'application/octet-stream' },
      });
    }
  } catch {
    // SPA routes fall back to the single dashboard entry point.
  }
  try {
    const html = await readFile(resolve(staticRoot, 'index.html'));
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  } catch {
    return new Response('Dashboard assets are not built yet. Run npm run build.', { status: 503 });
  }
}

const server = serve({
  fetch: async (request) => {
    const response = await app.fetch(request, env);
    const pathname = new URL(request.url).pathname;
    if (
      response.status !== 404
      || pathname === '/v1'
      || pathname === '/admin'
      || pathname.startsWith('/v1/')
      || pathname.startsWith('/admin/')
      || pathname === '/health'
    ) {
      return response;
    }
    return serveDashboard(request);
  },
  port: Number(process.env.PORT ?? 8787),
  hostname: '0.0.0.0',
});

let recoveryRunning = false;
let shuttingDown = false;
const recoveryTimer = setInterval(() => {
  if (recoveryRunning || shuttingDown || !env.DATABASE_URL) return;
  recoveryRunning = true;
  void recoverQueuedTasks(env, 10)
    .catch((error: unknown) => console.error('Task recovery worker failed:', error))
    .finally(() => { recoveryRunning = false; });
}, 10_000);

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down Victorious AI Studio gracefully...`);
  clearInterval(recoveryTimer);
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

console.log(`Victorious AI Studio API listening on 0.0.0.0:${process.env.PORT ?? 8787}`);
