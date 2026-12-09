import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { isEmailAlertConfigured, resolveAdminAlertEmail, type RuntimeEnv } from './env.js';
import { HttpError } from './utils/errors.js';
import adminRoutes from './routes/admin.js';
import v1Routes from './routes/v1.js';

export function createApp() {
  const app = new Hono<{ Bindings: RuntimeEnv }>();

  app.use('/v1/*', async (c, next) => {
    const configured = (c.env.CORS_ORIGINS ?? '*').split(',').map((item) => item.trim()).filter(Boolean);
    const middleware = cors({
      origin: configured.includes('*') ? '*' : configured,
      allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
      exposeHeaders: ['X-Routed-Provider', 'X-Routed-Model', 'X-Fallback-Count', 'X-Route-Latency-Ms', 'Retry-After'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      maxAge: 600,
    });
    return middleware(c, next);
  });

  app.use('/v1/*', bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: { code: 'payload_too_large', message: 'Request body must be smaller than 1 MiB.' } }, 413),
  }));
  app.use('/admin/*', bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: { code: 'payload_too_large', message: 'Request body must be smaller than 1 MiB.' } }, 413),
  }));

  app.get('/health', (c) => c.json({
    status: 'ok',
    service: 'victorious-ai-studio',
    mode: 'personal-unlimited-router',
    timestamp: new Date().toISOString(),
    configured: {
      database: Boolean(c.env.DATABASE_URL),
      credentialVault: Boolean(c.env.CREDENTIAL_ENCRYPTION_KEY),
      taskQueue: Boolean(c.env.TASK_QUEUE),
      emailAlerts: isEmailAlertConfigured(c.env),
      alertRecipient: resolveAdminAlertEmail(c.env),
    },
  }));

  app.route('/v1', v1Routes);
  app.route('/admin', adminRoutes);

  app.notFound((c) => {
    const pathname = new URL(c.req.url).pathname;
    const isApiPath = pathname === '/v1' || pathname === '/admin' || pathname.startsWith('/v1/') || pathname.startsWith('/admin/') || pathname === '/health';
    if (c.env.ASSETS && !isApiPath) return c.env.ASSETS.fetch(c.req.raw);
    return c.json({ error: { code: 'not_found', message: 'Route not found.' } }, 404);
  });

  app.onError((error, c) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) console.error('[victorious-ai-studio] request error', error);
    if (error instanceof HttpError && error.code === 'provider_pool_unavailable' && 'retryAfterSeconds' in error) {
      c.header('Retry-After', String((error as HttpError & { retryAfterSeconds: number }).retryAfterSeconds));
    }
    const message = error instanceof HttpError ? error.message : 'An unexpected server error occurred.';
    const code = error instanceof HttpError ? error.code : 'internal_error';
    const details = error instanceof HttpError ? error.details : undefined;
    const body = { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code, ...(details === undefined ? {} : { details }) } };
    return c.json(body, status as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503);
  });

  return app;
}
