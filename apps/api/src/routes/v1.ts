import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { authenticateClient, requirePermission } from '../auth/api-key.js';
import type { Database } from '../db/client.js';
import { createDatabase } from '../db/client.js';
import { apiRequests, providerConnections, providerModels, taskAttempts, taskCheckpoints, taskEvents, tasks, type ChatMessage, type TaskPayload } from '../db/schema.js';
import type { RuntimeEnv } from '../env.js';
import type { RoutedCompletion } from '../providers/types.js';
import { HttpError } from '../utils/errors.js';
import { createId } from '../utils/id.js';
import { logEvent } from '../services/events.js';
import { runRoutedCompletion } from '../services/routing.js';
import { dispatchTask, prepareManualTaskResume } from '../services/tasks.js';
import { beginClientRequest, estimateInputTokens, finishClientRequest } from '../services/usage.js';

const messageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(100_000),
});

const chatSchema = z.object({
  model: z.string().trim().min(1).max(200).default('auto'),
  messages: z.array(messageSchema).min(1).max(100),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().min(1).max(8192).optional(),
  stream: z.boolean().optional().default(false),
}).passthrough();

const taskSchema = z.object({
  model: z.string().trim().min(1).max(200).optional().default('auto'),
  prompt: z.string().trim().min(1).max(100_000).optional(),
  instruction: z.string().trim().min(1).max(100_000).optional(),
  messages: z.array(messageSchema).min(1).max(100).optional(),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().min(1).max(8192).optional(),
  max_relay_hops: z.number().int().min(0).max(4).optional().default(2),
}).passthrough();

const v1 = new Hono<{ Bindings: RuntimeEnv }>();

function getDatabase(env: RuntimeEnv): Database {
  if (!env.DATABASE_URL) throw new HttpError(503, 'Database is not configured.', 'database_unavailable');
  return createDatabase(env.DATABASE_URL);
}

async function apiClient(db: Database, authorization: string | undefined, permission: 'chat' | 'tasks' | 'models') {
  const client = await authenticateClient(db, authorization);
  requirePermission(client.permissions, permission);
  return client;
}

function taskResponse(task: typeof tasks.$inferSelect) {
  return {
    id: task.id,
    object: 'task',
    status: task.status.toLowerCase(),
    model: task.modelAlias,
    output: task.output,
    error: task.error,
    current_stage: task.currentStage,
    attempts: task.attemptCount,
    created_at: task.createdAt.toISOString(),
    updated_at: task.updatedAt.toISOString(),
  };
}

function routingHeaders(routed: RoutedCompletion): Record<string, string> {
  return {
    'x-routed-provider': routed.providerKey,
    'x-routed-model': routed.modelId,
    'x-fallback-count': String(routed.fallbackCount ?? 0),
    'x-route-latency-ms': String(routed.latencyMs),
  };
}

function streamCompletion(
  id: string,
  created: number,
  routed: RoutedCompletion,
): Response {
  const encoder = new TextEncoder();
  const model = routed.modelId;
  const content = routed.completion.content;
  const finishReason = routed.completion.finishReason;
  const frames = [
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: finishReason ?? 'stop' }] },
  ];
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  }), {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...routingHeaders(routed),
    },
  });
}

v1.get('/models', async (c) => {
  const db = getDatabase(c.env);
  await apiClient(db, c.req.header('authorization'), 'models');
  const allowPaid = c.env.ALLOW_PAID_PROVIDERS === 'true';
  const conditions = [
    eq(providerConnections.enabled, true),
    ne(providerConnections.health, 'invalid'),
    inArray(providerConnections.health, ['healthy', 'cooldown', 'unknown']),
    eq(providerModels.enabled, true),
  ];
  if (!allowPaid) conditions.push(eq(providerConnections.freeTier, true));

  const rows = await db.select({ connection: providerConnections, model: providerModels })
    .from(providerConnections)
    .innerJoin(providerModels, eq(providerModels.connectionId, providerConnections.id))
    .where(and(...conditions))
    .orderBy(providerModels.priority);

  const now = Date.now();
  const aliases = [
    { id: 'auto', object: 'model', created: Math.floor(now / 1000), owned_by: 'victorious-ai-studio', description: 'Smart automatic failover across healthy models by priority' },
    { id: 'auto-fast', object: 'model', created: Math.floor(now / 1000), owned_by: 'victorious-ai-studio', description: 'Lowest-latency healthy model first with automatic failover' },
    { id: 'auto-reasoning', object: 'model', created: Math.floor(now / 1000), owned_by: 'victorious-ai-studio', description: 'Prefers reasoning-capable models first with automatic failover' },
  ];
  const data = [
    ...aliases,
    ...rows.map(({ connection, model }) => {
      const coolingDown = Boolean(
        (model.cooldownUntil && model.cooldownUntil.getTime() > now)
        || (connection.cooldownUntil && connection.cooldownUntil.getTime() > now),
      );
      return {
        id: `${connection.providerKey}/${model.modelId}`,
        object: 'model',
        created: Math.floor(model.createdAt.getTime() / 1000),
        owned_by: connection.providerKey,
        display_name: model.displayName,
        health: coolingDown && model.health === 'healthy' ? 'rate_limited' : model.health,
        status_message: coolingDown ? (model.statusMessage || 'Cooling down') : model.statusMessage,
        available: !coolingDown && connection.health !== 'invalid',
      };
    }),
  ];
  return c.json({ object: 'list', data });
});

v1.post('/chat/completions', async (c) => {
  const db = getDatabase(c.env);
  const client = await apiClient(db, c.req.header('authorization'), 'chat');
  const parsed = chatSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid chat completion request.', 'invalid_request', parsed.error.flatten());
  const input = parsed.data;
  const request = await beginClientRequest(db, client, '/v1/chat/completions', null, estimateInputTokens(input.messages as ChatMessage[]), input.max_tokens ?? 2048);

  try {
    const routed = await runRoutedCompletion(db, c.env, {
      modelAlias: input.model,
      messages: input.messages as ChatMessage[],
      temperature: input.temperature,
      maxTokens: input.max_tokens,
      clientId: client.id,
    });
    await finishClientRequest(db, request.requestId, request.startedAt, 'success');
    const created = Math.floor(Date.now() / 1000);
    const completionId = `chatcmpl_${crypto.randomUUID().replaceAll('-', '')}`;
    if (input.stream) {
      return streamCompletion(completionId, created, routed);
    }
    for (const [key, value] of Object.entries(routingHeaders(routed))) {
      c.header(key, value);
    }
    return c.json({
      id: completionId,
      object: 'chat.completion',
      created,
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
    });
  } catch (error) {
    await finishClientRequest(db, request.requestId, request.startedAt, 'failed');
    throw error;
  }
});

v1.post('/tasks', async (c) => {
  const db = getDatabase(c.env);
  const client = await apiClient(db, c.req.header('authorization'), 'tasks');
  const parsed = taskSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HttpError(400, 'Invalid task request. Provide a prompt, instruction, or messages.', 'invalid_request', parsed.error.flatten());
  const input = parsed.data;
  const rawMessages = input.messages ?? (input.prompt || input.instruction
    ? [{ role: 'user' as const, content: input.prompt ?? input.instruction ?? '' }]
    : null);
  if (!rawMessages?.length) throw new HttpError(400, 'Provide a prompt, instruction, or messages.', 'invalid_request');
  const messages = rawMessages as ChatMessage[];
  const payload: TaskPayload = {
    messages,
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(input.max_tokens === undefined ? {} : { max_tokens: input.max_tokens }),
  };
  const idempotencyKey = c.req.header('idempotency-key')?.trim().slice(0, 128) || null;
  if (idempotencyKey) {
    const [existing] = await db.select().from(tasks).where(and(eq(tasks.clientId, client.id), eq(tasks.idempotencyKey, idempotencyKey))).limit(1);
    if (existing) return c.json(taskResponse(existing), existing.status === 'COMPLETED' ? 200 : 202);
  }

  // Pass null for taskId before tasks row exists so PostgreSQL FK constraint is never violated!
  const request = await beginClientRequest(db, client, '/v1/tasks', null, estimateInputTokens(messages), input.max_tokens ?? 2048);
  const taskId = createId('task');
  let task: typeof tasks.$inferSelect | undefined;

  if (idempotencyKey) {
    const inserted = await db.insert(tasks).values({
      id: taskId,
      clientId: client.id,
      idempotencyKey,
      modelAlias: input.model,
      payload,
      status: 'QUEUED',
      currentStage: 'queued',
      maxRelayHops: input.max_relay_hops,
    }).onConflictDoNothing().returning();
    task = inserted[0];
    if (!task) {
      const [existing] = await db.select().from(tasks)
        .where(and(eq(tasks.clientId, client.id), eq(tasks.idempotencyKey, idempotencyKey)))
        .limit(1);
      if (existing) {
        await finishClientRequest(db, request.requestId, request.startedAt, 'queued', existing.id);
        return c.json(taskResponse(existing), existing.status === 'COMPLETED' ? 200 : 202);
      }
    }
  } else {
    const inserted = await db.insert(tasks).values({
      id: taskId,
      clientId: client.id,
      idempotencyKey: null,
      modelAlias: input.model,
      payload,
      status: 'QUEUED',
      currentStage: 'queued',
      maxRelayHops: input.max_relay_hops,
    }).returning();
    task = inserted[0];
  }

  if (!task) throw new HttpError(500, 'Could not create task record.', 'task_creation_failed');

  await finishClientRequest(db, request.requestId, request.startedAt, 'queued', task.id);
  await logEvent(db, task.id, 'task_queued', 'Task accepted and queued for execution.', { model: input.model });

  try {
    let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
    try {
      waitUntil = c.executionCtx?.waitUntil
        ? (promise: Promise<unknown>) => c.executionCtx.waitUntil(promise)
        : undefined;
    } catch {
      waitUntil = undefined;
    }
    await dispatchTask(c.env, task.id, waitUntil);
  } catch (error) {
    await logEvent(db, task.id, 'queue_dispatch_failed', 'Task is persisted and will be picked up by recovery processing.', {
      error: error instanceof Error ? error.message.slice(0, 250) : 'queue error',
    });
  }
  return c.json(taskResponse(task), 202);
});

v1.get('/tasks/:id', async (c) => {
  const db = getDatabase(c.env);
  const client = await apiClient(db, c.req.header('authorization'), 'tasks');
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, c.req.param('id')), eq(tasks.clientId, client.id))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  return c.json(taskResponse(task));
});

v1.get('/tasks/:id/events', async (c) => {
  const db = getDatabase(c.env);
  const client = await apiClient(db, c.req.header('authorization'), 'tasks');
  const [task] = await db.select({ id: tasks.id }).from(tasks)
    .where(and(eq(tasks.id, c.req.param('id')), eq(tasks.clientId, client.id))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  const [events, attempts, checkpoints] = await Promise.all([
    db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id)).orderBy(desc(taskEvents.createdAt)).limit(100),
    db.select().from(taskAttempts).where(eq(taskAttempts.taskId, task.id)).orderBy(desc(taskAttempts.createdAt)).limit(30),
    db.select().from(taskCheckpoints).where(eq(taskCheckpoints.taskId, task.id)).orderBy(desc(taskCheckpoints.version)).limit(20),
  ]);
  return c.json({ events, attempts, checkpoints });
});

v1.post('/tasks/:id/resume', async (c) => {
  const db = getDatabase(c.env);
  const client = await apiClient(db, c.req.header('authorization'), 'tasks');
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, c.req.param('id')), eq(tasks.clientId, client.id))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  if (!['FAILED', 'RETRY_WAIT'].includes(task.status)) throw new HttpError(409, 'Only failed or retry-wait tasks can be resumed.', 'task_not_resumable');
  if (task.error?.includes('safety reasons')) throw new HttpError(409, 'Safety refusals cannot be resumed through another provider.', 'safety_refusal');
  await prepareManualTaskResume(db, task.id);
  const [updated] = await db.update(tasks).set({ status: 'QUEUED', currentStage: 'resuming', error: null, retryAt: null, attemptCount: 0, updatedAt: new Date() })
    .where(eq(tasks.id, task.id)).returning();
  await logEvent(db, task.id, 'task_resumed', 'Task was manually resumed.', {});
  let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  try {
    waitUntil = c.executionCtx?.waitUntil
      ? (promise: Promise<unknown>) => c.executionCtx.waitUntil(promise)
      : undefined;
  } catch {
    waitUntil = undefined;
  }
  await dispatchTask(c.env, task.id, waitUntil);
  return c.json(taskResponse(updated), 202);
});

v1.post('/tasks/:id/cancel', async (c) => {
  const db = getDatabase(c.env);
  const client = await apiClient(db, c.req.header('authorization'), 'tasks');
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, c.req.param('id')), eq(tasks.clientId, client.id))).limit(1);
  if (!task) throw new HttpError(404, 'Task not found.', 'task_not_found');
  if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.status)) throw new HttpError(409, 'This task can no longer be cancelled.', 'task_not_cancellable');
  const [updated] = await db.update(tasks).set({ status: 'CANCELLED', currentStage: 'cancelled', updatedAt: new Date() }).where(eq(tasks.id, task.id)).returning();
  await db.update(apiRequests).set({ status: 'cancelled' }).where(eq(apiRequests.taskId, task.id));
  await logEvent(db, task.id, 'task_cancelled', 'Task was cancelled by its API client.', {});
  return c.json(taskResponse(updated));
});

export default v1;
