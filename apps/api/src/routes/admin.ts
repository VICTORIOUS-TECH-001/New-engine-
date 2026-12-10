import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { createAdminSession, ADMIN_COOKIE, ADMIN_SESSION_MAX_AGE, verifyAdminSession } from '../auth/admin-session.js';
import { hashApiKey } from '../auth/api-key.js';
import { encryptCredential, decryptCredential } from '../auth/credential-vault.js';
import { createDatabase, type Database } from '../db/client.js';
import { adminAlerts, apiClients, apiRequests, auditLogs, providerConnections, providerModels, taskAttempts, taskCheckpoints, taskEvents, tasks, usageRecords, type ChatMessage, type TaskPayload } from '../db/schema.js';
import { isEmailAlertConfigured, resolveAdminAlertEmail, resolveModelTimeoutMs, type RuntimeEnv } from '../env.js';
import { availableAdapters, getProviderAdapter } from '../providers/registry.js';
import { classifyProviderFailure, describeModelIssue, ProviderError } from '../providers/types.js';
import { describeFetchFailure, normaliseBaseUrl, sanitiseApiKey } from '../providers/transport.js';
import { HttpError } from '../utils/errors.js';
import { validateProviderBaseUrl } from '../utils/provider-url.js';
import { createId, randomSecret } from '../utils/id.js';
import { notifyAdminAllModelsExhausted } from '../services/alerts.js';
import { logAudit, logEvent } from '../services/events.js';
import { runRoutedCompletion } from '../services/routing.js';
import { dispatchTask, prepareManualTaskResume } from '../services/tasks.js';
import { isClientUnlimited } from '../services/usage.js';

const admin = new Hono<{ Bindings: RuntimeEnv }>();

// Lightweight sliding-window login brute-force protection per client IP
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const MAX_LOGIN_ATTEMPTS_PER_WINDOW = 10;
const LOGIN_WINDOW_MS = 5 * 60_000;

function checkLoginRateLimit(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS_PER_WINDOW) {
    throw new HttpError(429, 'Too many failed sign-in attempts. Please wait a few minutes and try again.', 'login_rate_limited');
  }
  entry.count += 1;
}

function clearLoginRateLimit(ip: string): void {
  loginAttempts.delete(ip);
}

const loginSchema = z.object({ password: z.string().min(1).max(256) });
const providerSchema = z.object({
  providerKey: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,39}$/u),
  name: z.string().trim().min(2).max(80),
  adapter: z.enum(['openai-compatible', 'gemini']),
  baseUrl: z.string().trim().max(500).optional().or(z.literal('')),
  apiKey: z.string().trim().min(1).max(2000),
  freeTier: z.boolean().default(true),
  models: z.array(z.object({
    modelId: z.string().trim().min(1).max(200),
    displayName: z.string().trim().min(1).max(120).optional(),
    priority: z.number().int().min(0).max(10000).optional(),
  })).min(1).max(100),
});
const addModelSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(120).optional(),
  priority: z.number().int().min(0).max(10000).optional().default(100),
});
const clientSchema = z.object({
  name: z.string().trim().min(2).max(80),
  unlimited: z.boolean().optional().default(true),
  requestsPerMinute: z.number().int().min(0).max(100_000).optional().default(0),
  dailyTokenLimit: z.number().int().min(0).max(1_000_000_000).optional().default(0),
  monthlyTokenLimit: z.number().int().min(0).max(10_000_000_000).optional().default(0),
});
const adminTaskSchema = z.object({
  prompt: z.string().trim().min(1).max(100_000),
  model: z.string().trim().min(1).max(200).optional().default('auto'),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().min(1).max(8192).optional(),
  max_relay_hops: z.number().int().min(0).max(4).optional().default(2),
});
const adminChatSchema = z.object({
  model: z.string().trim().min(1).max(200).optional().default('auto'),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().min(1).max(100_000),
  })).min(1).max(100),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().min(1).max(8192).optional(),
});

function getDatabase(env: RuntimeEnv): Database {
  if (!env.DATABASE_URL) throw new HttpError(503, 'Database is not configured.', 'database_unavailable');
  return createDatabase(env.DATABASE_URL);
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Provider test failed.';
  return message
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/key=[A-Za-z0-9_-]+/giu, 'key=[redacted]')
    .slice(0, 400);
}

function waitUntilFor(c: unknown): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const execution = (c as { executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void } }).executionCtx;
    return execution?.waitUntil ? (promise) => execution.waitUntil?.(promise) : undefined;
  } catch {
    return undefined;
  }
}

function safeTask(task: typeof tasks.$inferSelect) {
  const payload = task.payload as TaskPayload;
  const prompt = payload.messages.map((message) => message.content).join('\n');
  return {
    id: task.id,
    model: task.modelAlias,
    status: task.status,
    currentStage: task.currentStage,
    promptPreview: prompt.slice(0, 150),
    outputPreview: task.output?.slice(0, 200) ?? null,
    output: task.output,
    error: task.error,
    attempts: task.attemptCount,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function effectiveModelStatus(model: typeof providerModels.$inferSelect, connection: typeof providerConnections.$inferSelect) {
  const now = Date.now();
  const modelCoolingDown = Boolean(model.cooldownUntil && model.cooldownUntil.getTime() > now);
  const connectionCoolingDown = Boolean(connection.cooldownUntil && connection.cooldownUntil.getTime() > now);
  if (connection.health === 'invalid') {
    return {
      health: 'invalid' as const,
      statusMessage: model.statusMessage || connection.lastError || 'Invalid or restricted API key',
      coolingDown: false,
    };
  }
  if (!modelCoolingDown && !connectionCoolingDown) {
    // Cooldown expired — model is eligible to route again cleanly
    return {
      health: 'healthy' as const,
      statusMessage: null,
      coolingDown: false,
    };
  }
  return {
    health: model.health === 'healthy' ? 'rate_limited' as const : model.health,
    statusMessage: model.statusMessage || connection.lastError || 'Cooling down',
    coolingDown: true,
  };
}

async function providerList(db: Database) {
  const [connections, modelRows] = await Promise.all([
    db.select().from(providerConnections).orderBy(desc(providerConnections.createdAt)),
    db.select().from(providerModels).orderBy(providerModels.priority),
  ]);
  const now = Date.now();
  return connections.map((connection) => {
    const connCoolingDown = Boolean(connection.cooldownUntil && connection.cooldownUntil.getTime() > now);
    const effectiveConnHealth = connection.health === 'cooldown' && !connCoolingDown ? 'healthy' : connection.health;
    return {
      id: connection.id,
      providerKey: connection.providerKey,
      name: connection.name,
      adapter: connection.adapter,
      baseUrl: connection.baseUrl,
      freeTier: connection.freeTier,
      enabled: connection.enabled,
      health: effectiveConnHealth,
      cooldownUntil: connCoolingDown ? connection.cooldownUntil : null,
      lastTestedAt: connection.lastTestedAt,
      lastError: effectiveConnHealth === 'healthy' ? null : connection.lastError,
      apiKeyConfigured: Boolean(connection.encryptedApiKey),
      createdAt: connection.createdAt,
      models: modelRows.filter((model) => model.connectionId === connection.id).map((model) => {
        const eff = effectiveModelStatus(model, connection);
        return {
          id: model.id,
          modelId: model.modelId,
          displayName: model.displayName,
          capabilities: model.capabilities,
          enabled: model.enabled,
          priority: model.priority,
          health: eff.health,
          statusMessage: eff.statusMessage,
          lastError: eff.coolingDown || eff.health === 'invalid' ? model.lastError : null,
          failureCount: model.failureCount ?? 0,
          cooldownUntil: eff.coolingDown ? model.cooldownUntil : null,
          lastLatencyMs: model.lastLatencyMs,
          lastSuccessAt: model.lastSuccessAt,
        };
      }),
    };
  });
}

async function runProviderQuickTest(
  db: Database,
  env: RuntimeEnv,
  connection: typeof providerConnections.$inferSelect,
  model: typeof providerModels.$inferSelect,
): Promise<{ success: boolean; modelId: string; response?: string; message?: string; latencyMs: number }> {
  const encryptionKey = env.CREDENTIAL_ENCRYPTION_KEY;
  if (!encryptionKey) throw new HttpError(503, 'Provider credential encryption is not configured.', 'credential_vault_unavailable');
  const startedAt = Date.now();
  try {
    const apiKey = await decryptCredential(connection.encryptedApiKey, encryptionKey);
    const result = await getProviderAdapter(connection.adapter).complete({
      id: connection.id,
      providerKey: connection.providerKey,
      adapter: connection.adapter as 'openai-compatible' | 'gemini',
      baseUrl: connection.baseUrl,
      apiKey,
    }, {
      model: model.modelId,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      maxTokens: 128,
      timeoutMs: Math.min(20_000, resolveModelTimeoutMs(env)),
    });
    const latencyMs = Date.now() - startedAt;
    await db.update(providerConnections).set({
      health: 'healthy',
      cooldownUntil: null,
      lastTestedAt: new Date(),
      lastError: null,
      updatedAt: new Date(),
    }).where(eq(providerConnections.id, connection.id));
    await db.update(providerModels).set({
      health: 'healthy',
      statusMessage: null,
      lastError: null,
      failureCount: 0,
      lastLatencyMs: latencyMs,
      lastSuccessAt: new Date(),
      cooldownUntil: null,
      updatedAt: new Date(),
    }).where(eq(providerModels.id, model.id));
    await logAudit(db, 'admin', 'provider.test_succeeded', 'provider', connection.id, { modelId: model.modelId, latencyMs });
    return { success: true, modelId: model.modelId, response: result.content.slice(0, 80), latencyMs };
  } catch (error) {
    const message = safeError(error);
    const providerError = error instanceof ProviderError ? error : null;
    const category = providerError?.category ?? classifyProviderFailure(providerError?.status ?? null, message, Boolean(providerError?.safetyRefusal));
    const { health: modelHealth, badge } = describeModelIssue(category, message);
    const isAuthFailure = category === 'auth';

    await db.update(providerConnections).set({
      health: isAuthFailure ? 'invalid' : 'healthy',
      cooldownUntil: null,
      lastTestedAt: new Date(),
      lastError: `${model.modelId}: ${badge} — ${message}`,
      updatedAt: new Date(),
    }).where(eq(providerConnections.id, connection.id));

    await db.update(providerModels).set({
      health: modelHealth,
      statusMessage: badge,
      lastError: message,
      failureCount: (model.failureCount ?? 0) + 1,
      cooldownUntil: isAuthFailure ? null : new Date(Date.now() + (category === 'out_of_tokens' ? 300_000 : 30_000)),
      updatedAt: new Date(),
    }).where(eq(providerModels.id, model.id));

    await logAudit(db, 'admin', 'provider.test_failed', 'provider', connection.id, { modelId: model.modelId, category, error: message });
    return { success: false, modelId: model.modelId, message: `${badge}: ${message}`, latencyMs: Date.now() - startedAt };
  }
}

admin.get('/me', async (c) => {
  const authenticated = await verifyAdminSession(getCookie(c, ADMIN_COOKIE), c.env.ADMIN_SESSION_SECRET);
  return c.json({ authenticated });
});

admin.post('/login', async (c) => {
  if (!c.env.ADMIN_PASSWORD || !c.env.ADMIN_SESSION_SECRET) {
    throw new HttpError(503, 'Admin login secrets are not configured. Set ADMIN_PASSWORD and ADMIN_SESSION_SECRET.', 'admin_auth_not_configured');
  }
  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'local';
  checkLoginRateLimit(clientIp);

  const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Enter the configured administrator password.', 'invalid_login');
  const [expected, actual] = await Promise.all([
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(c.env.ADMIN_PASSWORD)),
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(parsed.data.password)),
  ]);
  const left = new Uint8Array(expected);
  const right = new Uint8Array(actual);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  if (difference !== 0) throw new HttpError(401, 'Incorrect administrator password.', 'invalid_login');

  clearLoginRateLimit(clientIp);
  const token = await createAdminSession(c.env.ADMIN_SESSION_SECRET);
  const secure = new URL(c.req.url).protocol === 'https:';
  setCookie(c, ADMIN_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    path: '/',
    maxAge: ADMIN_SESSION_MAX_AGE,
  });
  return c.json({ authenticated: true });
});

admin.post('/logout', async (c) => {
  deleteCookie(c, ADMIN_COOKIE, { path: '/', httpOnly: true, sameSite: 'Lax' });
  return c.json({ authenticated: false });
});

admin.use('*', async (c, next) => {
  const path = c.req.path;
  if (path.endsWith('/me') || path.endsWith('/login') || path.endsWith('/logout')) return next();

  // CSRF / cross-origin mutation check when Origin header is present
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const originHeader = c.req.header('origin');
    if (originHeader) {
      const requestOrigin = new URL(c.req.url).origin;
      if (originHeader !== requestOrigin) {
        return c.json({ error: { code: 'csrf_origin_mismatch', message: 'Cross-origin admin requests are not permitted.' } }, 403);
      }
    }
  }

  const authenticated = await verifyAdminSession(getCookie(c, ADMIN_COOKIE), c.env.ADMIN_SESSION_SECRET);
  if (!authenticated) return c.json({ error: { code: 'admin_auth_required', message: 'Administrator sign-in is required.' } }, 401);
  return next();
});

admin.post('/chat/completions', async (c) => {
  const parsed = adminChatSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid chat request.', 'invalid_request', parsed.error.flatten());
  const input = parsed.data;
  const db = getDatabase(c.env);
  const requestId = createId('req');
  const startedAt = Date.now();
  await db.insert(apiRequests).values({ id: requestId, route: '/admin/chat/completions', status: 'pending' });

  try {
    const routed = await runRoutedCompletion(db, c.env, {
      modelAlias: input.model,
      messages: input.messages as ChatMessage[],
      temperature: input.temperature,
      maxTokens: input.max_tokens,
    });
    await db.update(apiRequests).set({ status: 'success', latencyMs: Date.now() - startedAt })
      .where(eq(apiRequests.id, requestId));
    c.header('x-routed-provider', routed.providerKey);
    c.header('x-routed-model', routed.modelId);
    c.header('x-fallback-count', String(routed.fallbackCount ?? 0));
    return c.json({
      id: `chatcmpl_${crypto.randomUUID().replaceAll('-', '')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: routed.modelId,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: routed.completion.content },
        finish_reason: routed.completion.finishReason ?? 'stop',
      }],
      usage: {
        prompt_tokens: routed.completion.usage.promptTokens,
        completion_tokens: routed.completion.usage.completionTokens,
        total_tokens: routed.completion.usage.totalTokens,
      },
      provider: routed.providerKey,
      fallback_count: routed.fallbackCount ?? 0,
      attempted_routes: routed.attemptedRoutes ?? [],
    });
  } catch (error) {
    await db.update(apiRequests).set({ status: 'failed', latencyMs: Date.now() - startedAt })
      .where(eq(apiRequests.id, requestId));
    throw error;
  }
});

admin.get('/summary', async (c) => {
  const db = getDatabase(c.env);
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const allowPaid = c.env.ALLOW_PAID_PROVIDERS === 'true';

  const [providers, recentTasks, recentEvents, requestAggRows, usageAggRows, hourlyRows, activeTasksRow] = await Promise.all([
    providerList(db),
    db.select().from(tasks).orderBy(desc(tasks.updatedAt)).limit(6),
    db.select().from(taskEvents).orderBy(desc(taskEvents.createdAt)).limit(10),
    db.select({
      total: sql<number>`cast(count(*) as integer)`,
      successes: sql<number>`cast(count(*) filter (where ${apiRequests.status} = 'success') as integer)`,
      completed: sql<number>`cast(count(*) filter (where ${apiRequests.status} in ('success', 'failed')) as integer)`,
      avgLatency: sql<number>`cast(coalesce(avg(${apiRequests.latencyMs}), 0) as float)`,
    }).from(apiRequests).where(gte(apiRequests.createdAt, dayAgo)),
    db.select({
      totalTokens: sql<number>`cast(coalesce(sum(${usageRecords.inputTokens} + ${usageRecords.outputTokens}), 0) as integer)`,
    }).from(usageRecords).where(gte(usageRecords.createdAt, dayAgo)),
    db.select({
      hoursAgo: sql<number>`cast(floor(extract(epoch from (now() - ${apiRequests.createdAt})) / 3600) as integer)`,
      count: sql<number>`cast(count(*) as integer)`,
    }).from(apiRequests)
      .where(gte(apiRequests.createdAt, dayAgo))
      .groupBy(sql`floor(extract(epoch from (now() - ${apiRequests.createdAt})) / 3600)`),
    db.select({
      count: sql<number>`cast(count(*) filter (where ${tasks.status} in ('QUEUED', 'RUNNING', 'CHECKPOINTED', 'RETRY_WAIT')) as integer)`,
    }).from(tasks),
  ]);

  const reqStats = requestAggRows[0] ?? { total: 0, successes: 0, completed: 0, avgLatency: 0 };
  const totalTokens = Number(usageAggRows[0]?.totalTokens ?? 0);
  const requestTrend = Array.from({ length: 24 }, () => 0);
  for (const row of hourlyRows) {
    if (row.hoursAgo >= 0 && row.hoursAgo < 24) {
      requestTrend[23 - row.hoursAgo] += Number(row.count ?? 0);
    }
  }

  const eligibleProviders = providers.filter((provider) => provider.enabled && (allowPaid || provider.freeTier));
  const allEligibleModels = eligibleProviders.flatMap((provider) => provider.models.filter((model) => model.enabled));
  const healthyModels = eligibleProviders
    .filter((provider) => provider.health !== 'invalid')
    .flatMap((provider) => provider.models)
    .filter((model) => model.enabled && model.health === 'healthy' && !model.cooldownUntil).length;

  const exhaustedModels = allEligibleModels.filter((model) => model.health !== 'healthy' || Boolean(model.cooldownUntil)).length;

  return c.json({
    endpoint: `${new URL(c.req.url).origin}/v1/chat/completions`,
    metrics: {
      totalRequests: Number(reqStats.total ?? 0),
      successRate: reqStats.completed ? Math.round((reqStats.successes / reqStats.completed) * 1000) / 10 : 100,
      averageLatencyMs: Math.round(Number(reqStats.avgLatency ?? 0)),
      tokensToday: totalTokens,
      enabledProviders: eligibleProviders.length,
      healthyModels,
      exhaustedModels,
      activeTasks: Number(activeTasksRow[0]?.count ?? 0),
    },
    providers,
    tasks: recentTasks.map(safeTask),
    activity: recentEvents,
    usage: [],
    requestTrend,
  });
});

admin.get('/providers', async (c) => c.json({ providers: await providerList(getDatabase(c.env)) }));

/**
 * Raw transport probe.
 *
 * "Unable to reach the provider endpoint" covers DNS failures, an invalid base
 * URL, a key that contains an illegal header byte, a TLS or same-zone refusal,
 * and platform subrequest limits. This endpoint performs exactly one plain GET
 * against the provider without touching health, cooldowns or usage, and reports
 * what actually happened — the fastest way to tell a broken key from a broken
 * network. Open it in the browser while signed in.
 */
admin.get('/providers/:id/diagnose', async (c) => {
  const db = getDatabase(c.env);
  const [connection] = await db
    .select()
    .from(providerConnections)
    .where(eq(providerConnections.id, c.req.param('id')))
    .limit(1);
  if (!connection) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');

  const root = normaliseBaseUrl(connection.baseUrl);
  if (!root) return c.json({ ok: false, error: 'This connection has no base URL.', url: null });
  const url = connection.adapter === 'gemini' ? root : `${root}/models`;
  const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!encryptionKey) throw new HttpError(503, 'Provider credential encryption is not configured.', 'credential_vault_unavailable');

  const startedAt = Date.now();
  try {
    const apiKey = sanitiseApiKey(await decryptCredential(connection.encryptedApiKey, encryptionKey));
    const response = await fetch(url, {
      method: 'GET',
      headers: connection.adapter === 'gemini'
        ? { 'x-goog-api-key': apiKey, accept: 'application/json' }
        : { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    const body = (await response.text()).slice(0, 300);
    return c.json({
      provider: connection.name,
      url,
      reachable: true,
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - startedAt,
      hint: !response.ok && [401, 403].includes(response.status)
        ? 'The host answered but rejected the key — re-paste the key or rotate it.'
        : !response.ok
          ? 'The host answered with an error status; the endpoint is fine, the request is not.'
          : 'Host answered successfully. A chat failure now points at the model ID, not the network.',
      body,
    });
  } catch (error) {
    return c.json({
      provider: connection.name,
      url,
      reachable: false,
      ok: false,
      status: null,
      latencyMs: Date.now() - startedAt,
      error: describeFetchFailure(error),
      hint: 'No HTTP response was received. Check the base URL, DNS/region, and that the key has no hidden characters.',
    });
  }
});

admin.post('/providers', async (c) => {
  const db = getDatabase(c.env);
  const parsed = providerSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid provider configuration.', 'invalid_provider', parsed.error.flatten());
  const input = parsed.data;
  if (!availableAdapters.includes(input.adapter)) throw new HttpError(400, 'Unsupported provider adapter.', 'invalid_adapter');
  const baseUrl = validateProviderBaseUrl(input.baseUrl || null, input.adapter === 'gemini', c.env.NODE_ENV === 'development');
  const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!encryptionKey) throw new HttpError(503, 'Provider credential encryption is not configured.', 'credential_vault_unavailable');
  const encryptedApiKey = await encryptCredential(input.apiKey, encryptionKey);
  const connectionId = createId('provider');
  const [connection] = await db.insert(providerConnections).values({
    id: connectionId,
    providerKey: input.providerKey,
    name: input.name,
    adapter: input.adapter,
    baseUrl,
    encryptedApiKey,
    freeTier: input.freeTier,
    enabled: true,
    health: 'healthy',
  }).returning();

  const insertedModels = await db.insert(providerModels).values(input.models.map((model, index) => ({
    id: createId('model'),
    connectionId,
    modelId: model.modelId,
    displayName: model.displayName || model.modelId,
    capabilities: ['chat'],
    priority: model.priority ?? (index + 1) * 10,
    enabled: true,
    health: 'healthy' as const,
  }))).returning();

  await logAudit(db, 'admin', 'provider.created', 'provider', connectionId, { providerKey: input.providerKey, modelCount: input.models.length, freeTier: input.freeTier });
  await logEvent(db, null, 'provider_added', `${input.name} was added to the provider pool.`, { providerKey: input.providerKey });

  // Automatically run a quick connection check on save so health & latency are populated immediately
  let autoTest: { success: boolean; message?: string; latencyMs?: number } | null = null;
  if (insertedModels[0]) {
    autoTest = await runProviderQuickTest(db, c.env, connection, insertedModels[0]).catch(() => null);
  }

  return c.json({
    provider: {
      id: connection.id,
      providerKey: connection.providerKey,
      name: connection.name,
      adapter: connection.adapter,
      enabled: connection.enabled,
      health: autoTest && !autoTest.success ? 'cooldown' : 'healthy',
      freeTier: connection.freeTier,
      apiKeyConfigured: true,
      models: insertedModels,
    },
    autoTest,
  }, 201);
});

admin.post('/providers/:id/models', async (c) => {
  const db = getDatabase(c.env);
  const parsed = addModelSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Supply a valid modelId.', 'invalid_model', parsed.error.flatten());
  const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.id, c.req.param('id'))).limit(1);
  if (!connection) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  const [created] = await db.insert(providerModels).values({
    id: createId('model'),
    connectionId: connection.id,
    modelId: parsed.data.modelId,
    displayName: parsed.data.displayName || parsed.data.modelId,
    capabilities: ['chat'],
    priority: parsed.data.priority,
    enabled: true,
    health: 'healthy',
  }).onConflictDoNothing().returning();
  if (!created) throw new HttpError(409, 'That model ID already exists on this provider.', 'duplicate_model');
  await logAudit(db, 'admin', 'model.created', 'model', created.id, { providerId: connection.id, modelId: created.modelId });
  return c.json({ model: created }, 201);
});

admin.delete('/providers/:id', async (c) => {
  const db = getDatabase(c.env);
  const [deleted] = await db.delete(providerConnections).where(eq(providerConnections.id, c.req.param('id'))).returning({ id: providerConnections.id, name: providerConnections.name });
  if (!deleted) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  await logAudit(db, 'admin', 'provider.deleted', 'provider', deleted.id, { name: deleted.name });
  return c.json({ deleted: true, id: deleted.id });
});

admin.patch('/providers/:id', async (c) => {
  const db = getDatabase(c.env);
  const body = z.object({ enabled: z.boolean().optional(), freeTier: z.boolean().optional() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success || (body.data.enabled === undefined && body.data.freeTier === undefined)) {
    throw new HttpError(400, 'Supply enabled and/or freeTier.', 'invalid_provider_update');
  }
  const [updated] = await db.update(providerConnections).set({ ...body.data, updatedAt: new Date() })
    .where(eq(providerConnections.id, c.req.param('id'))).returning();
  if (!updated) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  await logAudit(db, 'admin', 'provider.updated', 'provider', updated.id, body.data);
  return c.json({ id: updated.id, enabled: updated.enabled, freeTier: updated.freeTier, health: updated.health });
});

admin.patch('/providers/:id/credential', async (c) => {
  const db = getDatabase(c.env);
  const body = z.object({ apiKey: z.string().trim().min(1).max(2000) }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) throw new HttpError(400, 'Supply a valid provider API key.', 'invalid_credential');
  const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!encryptionKey) throw new HttpError(503, 'Provider credential encryption is not configured.', 'credential_vault_unavailable');
  const [existing] = await db.select().from(providerConnections)
    .where(eq(providerConnections.id, c.req.param('id'))).limit(1);
  if (!existing) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  const encryptedApiKey = await encryptCredential(body.data.apiKey, encryptionKey);
  const [updatedConn] = await db.update(providerConnections).set({
    encryptedApiKey,
    health: 'healthy',
    cooldownUntil: null,
    lastTestedAt: null,
    lastError: null,
    updatedAt: new Date(),
  }).where(eq(providerConnections.id, existing.id)).returning();

  await db.update(providerModels).set({
    health: 'healthy',
    statusMessage: null,
    lastError: null,
    failureCount: 0,
    cooldownUntil: null,
    updatedAt: new Date(),
  }).where(eq(providerModels.connectionId, existing.id));

  await logAudit(db, 'admin', 'provider.credential_rotated', 'provider', existing.id, {});
  await logEvent(db, null, 'provider_credential_rotated', `${existing.name} API key rotated and reset to active.`, { providerId: existing.id });

  const [firstModel] = await db.select().from(providerModels)
    .where(and(eq(providerModels.connectionId, existing.id), eq(providerModels.enabled, true)))
    .orderBy(providerModels.priority)
    .limit(1);
  const autoTest = firstModel && updatedConn
    ? await runProviderQuickTest(db, c.env, updatedConn, firstModel).catch(() => null)
    : null;

  return c.json({ id: existing.id, apiKeyConfigured: true, health: 'healthy', autoTest });
});

admin.patch('/models/:id', async (c) => {
  const db = getDatabase(c.env);
  const body = z.object({
    enabled: z.boolean().optional(),
    priority: z.number().int().min(0).max(10000).optional(),
    resetHealth: z.boolean().optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!body.success || (body.data.enabled === undefined && body.data.priority === undefined && !body.data.resetHealth)) {
    throw new HttpError(400, 'Supply enabled, priority, or resetHealth.', 'invalid_model_update');
  }
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.data.enabled !== undefined) updates.enabled = body.data.enabled;
  if (body.data.priority !== undefined) updates.priority = body.data.priority;
  if (body.data.resetHealth) {
    updates.health = 'healthy';
    updates.statusMessage = null;
    updates.lastError = null;
    updates.failureCount = 0;
    updates.cooldownUntil = null;
  }
  const [updated] = await db.update(providerModels).set(updates)
    .where(eq(providerModels.id, c.req.param('id'))).returning();
  if (!updated) throw new HttpError(404, 'Model not found.', 'model_not_found');
  await logAudit(db, 'admin', 'model.updated', 'model', updated.id, body.data);
  return c.json({ id: updated.id, enabled: updated.enabled, priority: updated.priority, health: updated.health, statusMessage: updated.statusMessage });
});

admin.delete('/models/:id', async (c) => {
  const db = getDatabase(c.env);
  const [deleted] = await db.delete(providerModels).where(eq(providerModels.id, c.req.param('id'))).returning({ id: providerModels.id });
  if (!deleted) throw new HttpError(404, 'Model not found.', 'model_not_found');
  await logAudit(db, 'admin', 'model.deleted', 'model', deleted.id, {});
  return c.json({ deleted: true, id: deleted.id });
});

admin.post('/providers/:id/test', async (c) => {
  const db = getDatabase(c.env);
  const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.id, c.req.param('id'))).limit(1);
  if (!connection) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  const [model] = await db.select().from(providerModels).where(and(eq(providerModels.connectionId, connection.id), eq(providerModels.enabled, true))).orderBy(providerModels.priority).limit(1);
  if (!model) throw new HttpError(409, 'Add or enable a model before testing this provider.', 'provider_has_no_models');
  const result = await runProviderQuickTest(db, c.env, connection, model);
  return c.json(result);
});

admin.post('/alerts/test', async (c) => {
  const db = getDatabase(c.env);
  const result = await notifyAdminAllModelsExhausted(db, c.env, {
    alertKey: `manual_test_${Date.now()}`,
    requestedModel: 'auto (test alert)',
    force: true,
    models: [
      {
        providerName: 'Test Alert Diagnostic',
        providerKey: 'router-check',
        modelId: 'all-models',
        health: 'out_of_tokens',
        statusMessage: 'Out of tokens — test notification triggered from Settings',
      },
    ],
  });
  return c.json(result);
});

admin.get('/alerts', async (c) => {
  const db = getDatabase(c.env);
  try {
    const rows = await db.select().from(adminAlerts).orderBy(desc(adminAlerts.createdAt)).limit(30);
    return c.json({ alerts: rows });
  } catch {
    return c.json({ alerts: [] });
  }
});

admin.get('/tasks', async (c) => {
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 30) || 30));
  const rows = await getDatabase(c.env).select().from(tasks).orderBy(desc(tasks.updatedAt)).limit(limit);
  return c.json({ tasks: rows.map(safeTask) });
});

admin.get('/tasks/:id', async (c) => {
  const db = getDatabase(c.env);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, c.req.param('id'))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  const [attempts, events, checkpoints] = await Promise.all([
    db.select().from(taskAttempts).where(eq(taskAttempts.taskId, task.id)).orderBy(desc(taskAttempts.createdAt)).limit(50),
    db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id)).orderBy(desc(taskEvents.createdAt)).limit(100),
    db.select().from(taskCheckpoints).where(eq(taskCheckpoints.taskId, task.id)).orderBy(desc(taskCheckpoints.version)).limit(30),
  ]);
  return c.json({ task: { ...safeTask(task), payload: task.payload }, attempts, events, checkpoints });
});

admin.post('/tasks', async (c) => {
  const db = getDatabase(c.env);
  const parsed = adminTaskSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid playground task.', 'invalid_request', parsed.error.flatten());
  const input = parsed.data;
  const taskId = createId('task');
  const payload: TaskPayload = {
    messages: [{ role: 'user', content: input.prompt }],
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(input.max_tokens === undefined ? {} : { max_tokens: input.max_tokens }),
  };
  const [task] = await db.insert(tasks).values({
    id: taskId,
    clientId: null,
    modelAlias: input.model,
    payload,
    status: 'QUEUED',
    currentStage: 'queued',
    maxRelayHops: input.max_relay_hops,
  }).returning();
  await db.insert(apiRequests).values({ id: createId('req'), taskId, route: '/admin/tasks', status: 'queued' });
  await logEvent(db, taskId, 'task_queued', 'Playground task accepted and queued.', { model: input.model });
  await logAudit(db, 'admin', 'task.created', 'task', taskId, { model: input.model });
  await dispatchTask(c.env, taskId, waitUntilFor(c));
  return c.json(safeTask(task), 202);
});

admin.post('/tasks/:id/resume', async (c) => {
  const db = getDatabase(c.env);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, c.req.param('id'))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  if (!['FAILED', 'RETRY_WAIT'].includes(task.status)) throw new HttpError(409, 'Only failed or retry-wait tasks can be resumed.', 'task_not_resumable');
  if (task.error?.includes('safety reasons')) throw new HttpError(409, 'Safety refusals cannot be resumed through another provider.', 'safety_refusal');
  await prepareManualTaskResume(db, task.id);
  const [updated] = await db.update(tasks).set({ status: 'QUEUED', currentStage: 'resuming', error: null, retryAt: null, attemptCount: 0, updatedAt: new Date() })
    .where(eq(tasks.id, task.id)).returning();
  await logEvent(db, task.id, 'task_resumed', 'Task was resumed by the administrator.', {});
  await dispatchTask(c.env, task.id, waitUntilFor(c));
  return c.json(safeTask(updated), 202);
});

admin.post('/tasks/:id/cancel', async (c) => {
  const db = getDatabase(c.env);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, c.req.param('id'))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.status)) throw new HttpError(409, 'This task can no longer be cancelled.', 'task_not_cancellable');
  const [updated] = await db.update(tasks).set({ status: 'CANCELLED', currentStage: 'cancelled', updatedAt: new Date() }).where(eq(tasks.id, task.id)).returning();
  await db.update(apiRequests).set({ status: 'cancelled' }).where(eq(apiRequests.taskId, task.id));
  await logEvent(db, task.id, 'task_cancelled', 'Task was cancelled by the administrator.', {});
  return c.json(safeTask(updated));
});

admin.get('/clients', async (c) => {
  const rows = await getDatabase(c.env).select().from(apiClients).orderBy(desc(apiClients.createdAt));
  return c.json({
    clients: rows.map(({ keyHash: _keyHash, ...client }) => ({
      ...client,
      unlimited: isClientUnlimited(client),
    })),
  });
});

admin.post('/clients', async (c) => {
  const db = getDatabase(c.env);
  const parsed = clientSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid API client.', 'invalid_client', parsed.error.flatten());
  const isFireCounsel = parsed.data.name.toLowerCase().includes('fire counsel');
  const unlimited = isFireCounsel ? true : parsed.data.unlimited;
  const key = `vst_${randomSecret(32)}`;
  const id = createId('client');
  const [client] = await db.insert(apiClients).values({
    id,
    name: parsed.data.name,
    keyHash: await hashApiKey(key),
    permissions: ['chat', 'tasks', 'models'],
    unlimited,
    requestsPerMinute: unlimited ? 0 : parsed.data.requestsPerMinute,
    dailyTokenLimit: unlimited ? 0 : parsed.data.dailyTokenLimit,
    monthlyTokenLimit: unlimited ? 0 : parsed.data.monthlyTokenLimit,
    enabled: true,
  }).returning();
  await logAudit(db, 'admin', 'client.created', 'api_client', id, { name: client.name, unlimited });
  const { keyHash: _keyHash, ...safeClient } = client;
  return c.json({ client: { ...safeClient, unlimited }, key }, 201);
});

admin.patch('/clients/:id', async (c) => {
  const db = getDatabase(c.env);
  const body = z.object({
    enabled: z.boolean().optional(),
    unlimited: z.boolean().optional(),
    requestsPerMinute: z.number().int().min(0).max(100_000).optional(),
    dailyTokenLimit: z.number().int().min(0).max(1_000_000_000).optional(),
    monthlyTokenLimit: z.number().int().min(0).max(10_000_000_000).optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!body.success || Object.values(body.data).every((v) => v === undefined)) {
    throw new HttpError(400, 'Supply enabled, unlimited, or custom limit values.', 'invalid_client_update');
  }
  const updates: Record<string, unknown> = {};
  if (body.data.enabled !== undefined) updates.enabled = body.data.enabled;
  if (body.data.unlimited !== undefined) {
    updates.unlimited = body.data.unlimited;
    if (body.data.unlimited) {
      updates.requestsPerMinute = 0;
      updates.dailyTokenLimit = 0;
      updates.monthlyTokenLimit = 0;
    }
  }
  if (!body.data.unlimited) {
    if (body.data.requestsPerMinute !== undefined) updates.requestsPerMinute = body.data.requestsPerMinute;
    if (body.data.dailyTokenLimit !== undefined) updates.dailyTokenLimit = body.data.dailyTokenLimit;
    if (body.data.monthlyTokenLimit !== undefined) updates.monthlyTokenLimit = body.data.monthlyTokenLimit;
  }
  const [client] = await db.update(apiClients).set(updates).where(eq(apiClients.id, c.req.param('id'))).returning();
  if (!client) throw new HttpError(404, 'API client not found.', 'client_not_found');
  await logAudit(db, 'admin', 'client.updated', 'api_client', client.id, updates);
  return c.json({
    id: client.id,
    enabled: client.enabled,
    unlimited: isClientUnlimited(client),
    requestsPerMinute: client.requestsPerMinute,
    dailyTokenLimit: client.dailyTokenLimit,
    monthlyTokenLimit: client.monthlyTokenLimit,
  });
});

admin.get('/usage', async (c) => {
  const db = getDatabase(c.env);
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [usage, requests] = await Promise.all([
    db.select().from(usageRecords).where(gte(usageRecords.createdAt, since)).orderBy(desc(usageRecords.createdAt)).limit(1000),
    db.select().from(apiRequests).where(gte(apiRequests.createdAt, since)).orderBy(desc(apiRequests.createdAt)).limit(1000),
  ]);
  return c.json({ usage, requests });
});

admin.get('/activity', async (c) => {
  const rows = await getDatabase(c.env).select().from(taskEvents).orderBy(desc(taskEvents.createdAt)).limit(100);
  return c.json({ activity: rows });
});

admin.get('/settings', async (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    endpoint: `${origin}/v1/chat/completions`,
    adminAlertEmail: resolveAdminAlertEmail(c.env),
    modelTimeoutSeconds: Math.round(resolveModelTimeoutMs(c.env) / 1000),
    configured: {
      database: Boolean(c.env.DATABASE_URL),
      adminPassword: Boolean(c.env.ADMIN_PASSWORD),
      encryptionKey: Boolean(c.env.CREDENTIAL_ENCRYPTION_KEY),
      sessionSecret: Boolean(c.env.ADMIN_SESSION_SECRET),
      taskQueue: Boolean(c.env.TASK_QUEUE),
      emailAlerts: isEmailAlertConfigured(c.env),
    },
    adapters: availableAdapters,
    hosting: c.env.TASK_QUEUE ? 'cloudflare-queues' : 'node-background-worker',
  });
});

admin.get('/audit', async (c) => {
  const rows = await getDatabase(c.env).select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(200);
  return c.json({ audit: rows });
});

export default admin;
