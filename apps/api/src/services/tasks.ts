import { and, asc, desc, eq, inArray, isNull, lt, ne, or } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { createDatabase } from '../db/client.js';
import { apiRequests, taskCheckpoints, tasks } from '../db/schema.js';
import type { RuntimeEnv } from '../env.js';
import type { ChatMessage, TaskPayload } from '../db/schema.js';
import { HttpError } from '../utils/errors.js';
import { logEvent, saveCheckpoint } from './events.js';
import { ProviderPoolError, runRoutedCompletion } from './routing.js';

const MAX_EXECUTIONS = 3;

export function continueMessages(original: ChatMessage[], partialOutput: string): ChatMessage[] {
  return [
    ...original,
    { role: 'assistant', content: partialOutput },
    {
      role: 'user',
      content: 'Continue the task from the exact end of the assistant message above. Do not repeat or summarize the completed text. Preserve its style and finish the remaining requested work.',
    },
  ];
}

export function joinContinuation(previous: string, continuation: string): string {
  if (!previous) return continuation;
  if (continuation.slice(0, previous.length).toLocaleLowerCase() === previous.toLocaleLowerCase()) {
    return previous + continuation.slice(previous.length);
  }
  const maxOverlap = Math.min(800, previous.length, continuation.length);
  for (let overlap = maxOverlap; overlap >= 8; overlap -= 1) {
    if (previous.slice(-overlap).toLocaleLowerCase() === continuation.slice(0, overlap).toLocaleLowerCase()) {
      return previous + continuation.slice(overlap);
    }
  }
  if (!continuation) return previous;
  const separator = !/\s$/u.test(previous)
    && !/^\s/u.test(continuation)
    && /[\p{L}\p{N}]$/u.test(previous)
    && /^[\p{L}\p{N}]/u.test(continuation) ? ' ' : '';
  return `${previous}${separator}${continuation}`;
}

export async function runContinuationWithFallback<T>(
  route: (skipConnectionIds: Set<string>) => Promise<T>,
  skipConnectionIds: Set<string>,
  onFallback?: () => void | Promise<void>,
): Promise<{ result: T; usedFallback: boolean }> {
  try {
    return { result: await route(skipConnectionIds), usedFallback: false };
  } catch (error) {
    if (!(error instanceof ProviderPoolError) || !error.noEligibleCandidates || skipConnectionIds.size === 0) throw error;
    await onFallback?.();
    return { result: await route(new Set()), usedFallback: true };
  }
}

async function getLatestCheckpoint(db: Database, taskId: string) {
  const [checkpoint] = await db.select().from(taskCheckpoints)
    .where(eq(taskCheckpoints.taskId, taskId))
    .orderBy(desc(taskCheckpoints.version))
    .limit(1);
  return checkpoint;
}

export async function prepareManualTaskResume(db: Database, taskId: string): Promise<void> {
  const checkpoint = await getLatestCheckpoint(db, taskId);
  if (checkpoint?.stage !== 'relay_limit') return;
  const output = checkpoint.output ?? '';
  await saveCheckpoint(db, taskId, 'partial_output', {
    partialOutput: output,
    relayCount: 0,
    skipConnectionIds: [],
    manualResume: true,
  }, output);
}

async function updateRequestStatus(db: Database, taskId: string, status: 'success' | 'failed' | 'pending'): Promise<void> {
  const requests = await db.select({ id: apiRequests.id, createdAt: apiRequests.createdAt })
    .from(apiRequests).where(eq(apiRequests.taskId, taskId));
  for (const request of requests) {
    await db.update(apiRequests).set({ status, latencyMs: Date.now() - request.createdAt.getTime() })
      .where(eq(apiRequests.id, request.id));
  }
}

export interface TaskExecutionResult {
  retry: boolean;
  retryAfterSeconds?: number;
}

export async function executeTask(env: RuntimeEnv, taskId: string): Promise<TaskExecutionResult> {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not configured.');
  const db = createDatabase(env.DATABASE_URL);
  const [claimed] = await db.update(tasks).set({
    status: 'RUNNING',
    currentStage: 'starting',
    updatedAt: new Date(),
  }).where(and(eq(tasks.id, taskId), inArray(tasks.status, ['QUEUED', 'RETRY_WAIT', 'CHECKPOINTED'])))
    .returning();

  if (!claimed) {
    const [candidate] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!candidate || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(candidate.status) || candidate.status === 'RUNNING') {
      return { retry: false };
    }
    return { retry: true, retryAfterSeconds: 15 };
  }

  const executionCount = claimed.attemptCount + 1;
  await db.update(tasks).set({ attemptCount: executionCount, updatedAt: new Date() }).where(eq(tasks.id, taskId));
  await logEvent(db, taskId, 'task_started', `Task execution ${executionCount} started.`, { execution: executionCount });
  const payload = claimed.payload as TaskPayload;
  const checkpoint = await getLatestCheckpoint(db, taskId);
  const checkpointState = checkpoint?.state ?? {};
  if (checkpoint?.stage === 'completed') {
    const recoveredOutput = checkpoint.output ?? (typeof checkpointState.partialOutput === 'string' ? checkpointState.partialOutput : '');
    const [completed] = await db.update(tasks).set({
      status: 'COMPLETED',
      currentStage: 'completed',
      output: recoveredOutput,
      error: null,
      retryAt: null,
      updatedAt: new Date(),
    }).where(and(eq(tasks.id, taskId), ne(tasks.status, 'CANCELLED'))).returning({ id: tasks.id });
    if (completed) {
      await updateRequestStatus(db, taskId, 'success');
      await logEvent(db, taskId, 'task_recovered', 'A completed checkpoint was recovered after an interrupted status update.', {});
    }
    return { retry: false };
  }
  let partialOutput = typeof checkpointState.partialOutput === 'string' ? checkpointState.partialOutput : '';
  let relayCount = Number(checkpointState.relayCount ?? 0) || 0;
  const excludedConnections = new Set<string>(
    Array.isArray(checkpointState.skipConnectionIds)
      ? checkpointState.skipConnectionIds.filter((value): value is string => typeof value === 'string')
      : [],
  );
  const startedAt = Date.now();

  try {
    while (true) {
      const [current] = await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!current || current.status === 'CANCELLED') return { retry: false };

      await db.update(tasks).set({
        currentStage: partialOutput ? 'relay_continuation' : 'generating',
        output: partialOutput || null,
        updatedAt: new Date(),
      }).where(eq(tasks.id, taskId));

      const route = (skipConnectionIds: Set<string>) => runRoutedCompletion(db, env, {
        modelAlias: claimed.modelAlias,
        messages: partialOutput ? continueMessages(payload.messages, partialOutput) : payload.messages,
        temperature: payload.temperature,
        maxTokens: payload.max_tokens,
        taskId,
        clientId: claimed.clientId,
        skipConnectionIds,
      });
      const routed = partialOutput
        ? (await runContinuationWithFallback(route, excludedConnections, async () => {
          await logEvent(db, taskId, 'relay_route_fallback', 'No alternate provider was eligible for this continuation; retrying from the saved checkpoint with prior routes enabled.', {
            model: claimed.modelAlias,
            relayCount,
            skipConnectionIds: Array.from(excludedConnections),
            partialOutputChars: partialOutput.length,
          });
        })).result
        : await route(excludedConnections);
      const [afterProvider] = await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!afterProvider || afterProvider.status === 'CANCELLED') return { retry: false };
      partialOutput = joinContinuation(partialOutput, routed.completion.content);
      excludedConnections.add(routed.connectionId);

      const shouldRelay = routed.completion.finishReason === 'length' && relayCount < claimed.maxRelayHops;
      if (shouldRelay) {
        relayCount += 1;
        await saveCheckpoint(db, taskId, 'partial_output', {
          partialOutput,
          relayCount,
          skipConnectionIds: Array.from(excludedConnections),
          lastProvider: routed.providerKey,
          lastModel: routed.modelId,
          finishReason: routed.completion.finishReason,
        }, partialOutput);
        await db.update(tasks).set({
          status: 'RUNNING',
          currentStage: 'relay_handoff',
          output: partialOutput,
          error: null,
          updatedAt: new Date(),
        }).where(and(eq(tasks.id, taskId), ne(tasks.status, 'CANCELLED')));
        await logEvent(db, taskId, 'checkpoint_saved', `Partial output saved; handing off to another provider (${relayCount}/${claimed.maxRelayHops}).`, {
          providerKey: routed.providerKey,
          modelId: routed.modelId,
          relayCount,
          outputChars: partialOutput.length,
        });
        continue;
      }

      if (routed.completion.finishReason === 'length' && relayCount >= claimed.maxRelayHops) {
        const limitMessage = 'The model reached its output limit and the configured relay handoff limit was reached.';
        await saveCheckpoint(db, taskId, 'relay_limit', {
          partialOutput,
          relayCount,
          skipConnectionIds: Array.from(excludedConnections),
          lastProvider: routed.providerKey,
          lastModel: routed.modelId,
          finishReason: routed.completion.finishReason,
        }, partialOutput);
        await db.update(tasks).set({
          status: 'FAILED',
          currentStage: 'relay_limit',
          output: partialOutput,
          error: limitMessage,
          retryAt: null,
          updatedAt: new Date(),
        }).where(and(eq(tasks.id, taskId), ne(tasks.status, 'CANCELLED'))).returning({ id: tasks.id });
        await updateRequestStatus(db, taskId, 'failed');
        await logEvent(db, taskId, 'relay_limit_reached', limitMessage, { relayCount, maxRelayHops: claimed.maxRelayHops });
        return { retry: false };
      }

      await saveCheckpoint(db, taskId, 'completed', {
        partialOutput,
        relayCount,
        skipConnectionIds: Array.from(excludedConnections),
        lastProvider: routed.providerKey,
        lastModel: routed.modelId,
        finishReason: routed.completion.finishReason,
      }, partialOutput);
      const [completed] = await db.update(tasks).set({
        status: 'COMPLETED',
        currentStage: 'completed',
        output: partialOutput,
        error: null,
        retryAt: null,
        updatedAt: new Date(),
      }).where(and(eq(tasks.id, taskId), ne(tasks.status, 'CANCELLED'))).returning({ id: tasks.id });
      if (!completed) return { retry: false };
      await updateRequestStatus(db, taskId, 'success');
      await logEvent(db, taskId, 'task_completed', 'Task completed successfully.', {
        providerKey: routed.providerKey,
        modelId: routed.modelId,
        relayCount,
        latencyMs: Date.now() - startedAt,
      });
      return { retry: false };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 500) : 'Task failed unexpectedly.';
    const retryAfter = error instanceof ProviderPoolError ? error.retryAfterSeconds : 30;
    const canRetry = executionCount < MAX_EXECUTIONS && !(error instanceof HttpError && error.code === 'safety_refusal');
    const status = canRetry ? 'RETRY_WAIT' : 'FAILED';
    const [updated] = await db.update(tasks).set({
      status,
      currentStage: canRetry ? 'retry_wait' : 'failed',
      output: partialOutput || null,
      error: message,
      retryAt: canRetry ? new Date(Date.now() + retryAfter * 1000) : null,
      updatedAt: new Date(),
    }).where(and(eq(tasks.id, taskId), ne(tasks.status, 'CANCELLED'))).returning({ id: tasks.id });
    if (!updated) return { retry: false };
    await updateRequestStatus(db, taskId, canRetry ? 'pending' : 'failed');
    await logEvent(db, taskId, canRetry ? 'retry_scheduled' : 'task_failed', canRetry
      ? `Task is waiting for a provider retry: ${message}`
      : `Task failed: ${message}`, { retryAfterSeconds: retryAfter, execution: executionCount });
    if (partialOutput) {
      await saveCheckpoint(db, taskId, 'retry_wait', {
        partialOutput,
        relayCount,
        skipConnectionIds: Array.from(excludedConnections),
      }, partialOutput);
    }
    return canRetry ? { retry: true, retryAfterSeconds: retryAfter } : { retry: false };
  }
}

export async function dispatchTask(env: RuntimeEnv, taskId: string, waitUntil?: (promise: Promise<unknown>) => void): Promise<void> {
  if (env.TASK_QUEUE) {
    await env.TASK_QUEUE.send({ taskId });
    return;
  }
  const work = executeTask(env, taskId).then((result) => {
    if (result.retry) {
      setTimeout(() => {
        void dispatchTask(env, taskId).catch((error: unknown) => console.error('Task retry dispatch failed:', error));
      }, Math.max(1, result.retryAfterSeconds ?? 15) * 1000);
    }
  });
  if (waitUntil) waitUntil(work);
  else void work.catch((error: unknown) => console.error('Task execution failed:', error));
}

/**
 * Recovery sweeps must never steal work from a healthy in-flight dispatch, so freshly queued
 * tasks get a grace period before they become eligible again. Exported so the guarantees can
 * be asserted in tests.
 */
export const QUEUED_RECOVERY_GRACE_MS = 15_000;
export const RUNNING_STALE_MS = 5 * 60_000;

export async function recoverQueuedTasks(env: RuntimeEnv, limit = 20): Promise<number> {
  if (!env.DATABASE_URL) return 0;
  const db = createDatabase(env.DATABASE_URL);
  const now = new Date();
  const staleQueued = new Date(Date.now() - QUEUED_RECOVERY_GRACE_MS);
  const staleRunning = new Date(Date.now() - RUNNING_STALE_MS);
  const pending = await db.select({ id: tasks.id, status: tasks.status }).from(tasks)
    .where(or(
      and(eq(tasks.status, 'QUEUED'), lt(tasks.updatedAt, staleQueued)),
      and(eq(tasks.status, 'RETRY_WAIT'), or(isNull(tasks.retryAt), lt(tasks.retryAt, now))),
      and(eq(tasks.status, 'RUNNING'), lt(tasks.updatedAt, staleRunning)),
    ))
    .orderBy(asc(tasks.createdAt))
    .limit(limit);
  let recovered = 0;
  for (const task of pending) {
    const [reset] = await db.update(tasks).set({
      status: 'QUEUED',
      currentStage: task.status === 'QUEUED' ? 'queued' : 'recovered',
      retryAt: null,
      updatedAt: new Date(),
    })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, task.status)))
      .returning({ id: tasks.id });
    if (reset) {
      if (env.TASK_QUEUE) {
        await env.TASK_QUEUE.send({ taskId: task.id });
      } else {
        void executeTask(env, task.id).catch((error: unknown) => console.error('Recovered task failed:', error));
      }
      recovered += 1;
    }
  }
  return recovered;
}
