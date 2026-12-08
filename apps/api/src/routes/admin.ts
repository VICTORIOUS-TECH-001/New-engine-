import { and, desc, eq, gte, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { createAdminSession, ADMIN_COOKIE, ADMIN_SESSION_MAX_AGE, verifyAdminSession } from '../auth/admin-session.js';
import { hashApiKey } from '../auth/api-key.js';
import { encryptCredential, decryptCredential } from '../auth/credential-vault.js';
import { createDatabase, type Database } from '../db/client.js';
import { apiClients, apiRequests, auditLogs, providerConnections, providerModels, taskAttempts, taskCheckpoints, taskEvents, tasks, usageRecords, type ChatMessage, type TaskPayload } from '../db/schema.js';
import type { RuntimeEnv } from '../env.js';
import { availableAdapters } from '../providers/registry.js';
import { getProviderAdapter } from '../providers/registry.js';
import { ProviderError } from '../providers/types.js';
import { HttpError } from '../utils/errors.js';
import { validateProviderBaseUrl } from '../utils/provider-url.js';
import { createId, randomSecret } from '../utils/id.js';
import { logAudit, logEvent } from '../services/events.js';
import { runRoutedCompletion } from '../services/routing.js';
import { dispatchTask, prepareManualTaskResume } from '../services/tasks.js';

const admin = new Hono<{ Bindings: RuntimeEnv }>();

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
const clientSchema = z.object({
  name: z.string().trim().min(2).max(80),
  requestsPerMinute: z.number().int().min(1).max(600).optional().default(30),
  dailyTokenLimit: z.number().int().min(1000).max(10_000_000).optional().default(100_000),
  monthlyTokenLimit: z.number().int().min(1000).max(100_000_000).optional().default(3_000_000),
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
  return message.replace(/Bearer\s+\S+/giu, 'Bearer [redacted]').slice(0, 400);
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

async function providerList(db: Database) {
  const [connections, modelRows] = await Promise.all([
    db.select().from(providerConnections).orderBy(desc(providerConnections.createdAt)),
    db.select().from(providerModels).orderBy(providerModels.priority),
  ]);
  return connections.map((connection) => ({
    id: connection.id,
    providerKey: connection.providerKey,
    name: connection.name,
    adapter: connection.adapter,
    baseUrl: connection.baseUrl,
    freeTier: connection.freeTier,
    enabled: connection.enabled,
    health: connection.health,
    cooldownUntil: connection.cooldownUntil,
    lastTestedAt: connection.lastTestedAt,
    lastError: connection.lastError,
    apiKeyConfigured: Boolean(connection.encryptedApiKey),
    createdAt: connection.createdAt,
    models: modelRows.filter((model) => model.connectionId === connection.id).map((model) => ({
      id: model.id,
      modelId: model.modelId,
      displayName: model.displayName,
      capabilities: model.capabilities,
      enabled: model.enabled,
      priority: model.priority,
      cooldownUntil: model.cooldownUntil,
      lastLatencyMs: model.lastLatencyMs,
    })),
  }));
}

admin.get('/me', async (c) => {
  const authenticated = await verifyAdminSession(getCookie(c, ADMIN_COOKIE), c.env.ADMIN_SESSION_SECRET);
  return c.json({ authenticated });
});

admin.post('/login', async (c) => {
  if (!c.env.ADMIN_PASSWORD || !c.env.ADMIN_SESSION_SECRET) {
    throw new HttpError(503, 'Admin login secrets are not configured. Set ADMIN_PASSWORD and ADMIN_SESSION_SECRET.', 'admin_auth_not_configured');
  }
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
  const [providers, recentTasks, recentEvents, recentRequests, recentUsage] = await Promise.all([
    providerList(db),
    db.select().from(tasks).orderBy(desc(tasks.updatedAt)).limit(6),
    db.select().from(taskEvents).orderBy(desc(taskEvents.createdAt)).limit(8),
    db.select({ status: apiRequests.status, latencyMs: apiRequests.latencyMs, createdAt: apiRequests.createdAt }).from(apiRequests).where(gte(apiRequests.createdAt, dayAgo)),
    db.select({ status: usageRecords.status, inputTokens: usageRecords.inputTokens, outputTokens: usageRecords.outputTokens }).from(usageRecords).where(gte(usageRecords.createdAt, dayAgo)),
  ]);
  const successes = recentRequests.filter((request) => request.status === 'success').length;
  const completed = recentRequests.filter((request) => request.status === 'success' || request.status === 'failed').length;
  const averageLatency = recentRequests.filter((request) => request.latencyMs !== null)
    .reduce((sum, request, _, list) => sum + (request.latencyMs ?? 0) / Math.max(1, list.length), 0);
  const totalTokens = recentUsage.reduce((sum, usage) => sum + usage.inputTokens + usage.outputTokens, 0);
  const requestTrend = Array.from({ length: 24 }, () => 0);
  for (const request of recentRequests) {
    const hoursAgo = Math.floor((Date.now() - request.createdAt.getTime()) / 3_600_000);
    if (hoursAgo >= 0 && hoursAgo < 24) requestTrend[23 - hoursAgo] += 1;
  }
  return c.json({
    endpoint: `${new URL(c.req.url).origin}/v1/chat/completions`,
    metrics: {
      totalRequests: recentRequests.length,
      successRate: completed ? Math.round((successes / completed) * 1000) / 10 : 100,
      averageLatencyMs: Math.round(averageLatency),
      tokensToday: totalTokens,
      enabledProviders: providers.filter((provider) => provider.enabled && provider.freeTier).length,
      healthyModels: providers.flatMap((provider) => provider.models).filter((model) => model.enabled && !model.cooldownUntil).length,
    },
    providers,
    tasks: recentTasks.map(safeTask),
    activity: recentEvents,
    usage: recentUsage,
    requestTrend,
  });
});

admin.get('/providers', async (c) => c.json({ providers: await providerList(getDatabase(c.env)) }));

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
    health: 'unknown',
  }).returning();
  await db.insert(providerModels).values(input.models.map((model, index) => ({
    id: createId('model'),
    connectionId,
    modelId: model.modelId,
    displayName: model.displayName || model.modelId,
    capabilities: ['chat'],
    priority: model.priority ?? (index + 1) * 10,
    enabled: true,
  })));
  await logAudit(db, 'admin', 'provider.created', 'provider', connectionId, { providerKey: input.providerKey, modelCount: input.models.length, freeTier: input.freeTier });
  await logEvent(db, null, 'provider_added', `${input.name} was added to the provider pool.`, { providerKey: input.providerKey });
  return c.json({
    provider: {
      id: connection.id,
      providerKey: connection.providerKey,
      name: connection.name,
      adapter: connection.adapter,
      enabled: connection.enabled,
      health: connection.health,
      freeTier: connection.freeTier,
      apiKeyConfigured: true,
      models: input.models,
    },
  }, 201);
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
  const [existing] = await db.select({ id: providerConnections.id }).from(providerConnections)
    .where(eq(providerConnections.id, c.req.param('id'))).limit(1);
  if (!existing) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  const encryptedApiKey = await encryptCredential(body.data.apiKey, encryptionKey);
  await db.update(providerConnections).set({
    encryptedApiKey,
    health: 'unknown',
    cooldownUntil: null,
    lastTestedAt: null,
    lastError: null,
    updatedAt: new Date(),
  }).where(eq(providerConnections.id, existing.id));
  await logAudit(db, 'admin', 'provider.credential_rotated', 'provider', existing.id, {});
  await logEvent(db, null, 'provider_credential_rotated', 'An upstream provider credential was rotated.', { providerId: existing.id });
  return c.json({ id: existing.id, apiKeyConfigured: true, health: 'unknown' });
});

admin.patch('/models/:id', async (c) => {
  const db = getDatabase(c.env);
  const body = z.object({ enabled: z.boolean().optional(), priority: z.number().int().min(0).max(10000).optional() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success || (body.data.enabled === undefined && body.data.priority === undefined)) {
    throw new HttpError(400, 'Supply enabled and/or priority.', 'invalid_model_update');
  }
  const [updated] = await db.update(providerModels).set({ ...body.data, updatedAt: new Date() })
    .where(eq(providerModels.id, c.req.param('id'))).returning();
  if (!updated) throw new HttpError(404, 'Model not found.', 'model_not_found');
  await logAudit(db, 'admin', 'model.updated', 'model', updated.id, body.data);
  return c.json({ id: updated.id, enabled: updated.enabled, priority: updated.priority });
});

admin.post('/providers/:id/test', async (c) => {
  const db = getDatabase(c.env);
  const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.id, c.req.param('id'))).limit(1);
  if (!connection) throw new HttpError(404, 'Provider connection not found.', 'provider_not_found');
  const [model] = await db.select().from(providerModels).where(and(eq(providerModels.connectionId, connection.id), eq(providerModels.enabled, true))).orderBy(providerModels.priority).limit(1);
  if (!model) throw new HttpError(409, 'Add or enable a model before testing this provider.', 'provider_has_no_models');
  const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY;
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
      // Reasoning models can consume a tiny output budget before returning visible text.
      maxTokens: 128,
      timeoutMs: 20_000,
    });
    const latencyMs = Date.now() - startedAt;
    await db.update(providerConnections).set({ health: 'healthy', cooldownUntil: null, lastTestedAt: new Date(), lastError: null, updatedAt: new Date() }).where(eq(providerConnections.id, connection.id));
    await db.update(providerModels).set({ lastLatencyMs: latencyMs, cooldownUntil: null, updatedAt: new Date() }).where(eq(providerModels.id, model.id));
    await logAudit(db, 'admin', 'provider.test_succeeded', 'provider', connection.id, { modelId: model.modelId, latencyMs });
    return c.json({ success: true, modelId: model.modelId, response: result.content.slice(0, 80), latencyMs });
  } catch (error) {
    const message = safeError(error);
    const invalid = error instanceof ProviderError && (error.status === 401 || error.status === 403);
    await db.update(providerConnections).set({
      health: invalid ? 'invalid' : 'cooldown',
      cooldownUntil: invalid ? null : new Date(Date.now() + 15_000),
      lastTestedAt: new Date(),
      lastError: message,
      updatedAt: new Date(),
    }).where(eq(providerConnections.id, connection.id));
    await logAudit(db, 'admin', 'provider.test_failed', 'provider', connection.id, { modelId: model.modelId, error: message });
    return c.json({ success: false, modelId: model.modelId, message, latencyMs: Date.now() - startedAt });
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
  return c.json({ clients: rows.map(({ keyHash: _keyHash, ...client }) => client) });
});

admin.post('/clients', async (c) => {
  const db = getDatabase(c.env);
  const parsed = clientSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid API client.', 'invalid_client', parsed.error.flatten());
  const key = `vst_${randomSecret(32)}`;
  const id = createId('client');
  const [client] = await db.insert(apiClients).values({
    id,
    name: parsed.data.name,
    keyHash: await hashApiKey(key),
    permissions: ['chat', 'tasks', 'models'],
    requestsPerMinute: parsed.data.requestsPerMinute,
    dailyTokenLimit: parsed.data.dailyTokenLimit,
    monthlyTokenLimit: parsed.data.monthlyTokenLimit,
    enabled: true,
  }).returning();
  await logAudit(db, 'admin', 'client.created', 'api_client', id, { name: client.name });
  const { keyHash: _keyHash, ...safeClient } = client;
  return c.json({ client: safeClient, key }, 201);
});

admin.patch('/clients/:id', async (c) => {
  const db = getDatabase(c.env);
  const body = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) throw new HttpError(400, 'Supply enabled: true or false.', 'invalid_client_update');
  const [client] = await db.update(apiClients).set({ enabled: body.data.enabled }).where(eq(apiClients.id, c.req.param('id'))).returning();
  if (!client) throw new HttpError(404, 'API client not found.', 'client_not_found');
  await logAudit(db, 'admin', 'client.updated', 'api_client', client.id, { enabled: client.enabled });
  return c.json({ id: client.id, enabled: client.enabled });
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
    configured: {
      database: Boolean(c.env.DATABASE_URL),
      adminPassword: Boolean(c.env.ADMIN_PASSWORD),
      encryptionKey: Boolean(c.env.CREDENTIAL_ENCRYPTION_KEY),
      sessionSecret: Boolean(c.env.ADMIN_SESSION_SECRET),
      taskQueue: Boolean(c.env.TASK_QUEUE),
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
