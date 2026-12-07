import { serve } from '@hono/node-server';
import { config as loadDotenv } from 'dotenv';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { createApp } from './app.js';
import type { RuntimeEnv } from './env.js';
import { recoverQueuedTasks } from './services/tasks.js';

const currentDirectory = process.cwd();
const repositoryRoot = currentDirectory.endsWith(`${sep}apps${sep}api`) ? resolve(currentDirectory, '../..') : currentDirectory;
loadDotenv({ path: resolve(repositoryRoot, '.env') });

const app = createApp();
const env: RuntimeEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
  CREDENTIAL_ENCRYPTION_KEY: process.env.CREDENTIAL_ENCRYPTION_KEY,
  CORS_ORIGINS: process.env.CORS_ORIGINS ?? '*',
  ALLOW_PAID_PROVIDERS: process.env.ALLOW_PAID_PROVIDERS,
  NODE_ENV: process.env.NODE_ENV,
  PORT: process.env.PORT,
};
const staticRoot = resolve(process.cwd(), 'apps/web/dist');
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
  if (candidate !== staticRoot && !candidate.startsWith(`${staticRoot}${sep}`)) return new Response('Not found', { status: 404 });
  try {
    const info = await stat(candidate);
    if (info.isFile()) {
      const bytes = await readFile(candidate);
      return new Response(bytes, { headers: { 'content-type': mimeTypes[extname(candidate)] ?? 'application/octet-stream' } });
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

serve({
  fetch: async (request) => {
    const response = await app.fetch(request, env);
    const pathname = new URL(request.url).pathname;
    if (response.status !== 404 || pathname.startsWith('/v1/') || pathname.startsWith('/admin/') || pathname === '/health') return response;
    return serveDashboard(request);
  },
  port: Number(process.env.PORT ?? 8787),
  hostname: '0.0.0.0',
});

let recoveryRunning = false;
setInterval(() => {
  if (recoveryRunning || !env.DATABASE_URL) return;
  recoveryRunning = true;
  void recoverQueuedTasks(env, 10)
    .catch((error: unknown) => console.error('Task recovery worker failed:', error))
    .finally(() => { recoveryRunning = false; });
}, 8_000);

console.log(`Victorious AI Studio API listening on 0.0.0.0:${process.env.PORT ?? 8787}`);
