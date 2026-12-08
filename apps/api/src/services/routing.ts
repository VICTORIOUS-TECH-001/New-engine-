import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { decryptCredential } from '../auth/credential-vault.js';
import type { Database } from '../db/client.js';
import { providerConnections, providerModels, taskAttempts, usageRecords } from '../db/schema.js';
import type { RuntimeEnv } from '../env.js';
import { ProviderError, type CompletionRequest, type ProviderConnectionConfig, type RoutedCompletion } from '../providers/types.js';
import { getProviderAdapter } from '../providers/registry.js';
import { HttpError } from '../utils/errors.js';
import { createId } from '../utils/id.js';
import { logEvent } from './events.js';

export class ProviderPoolError extends HttpError {
  constructor(
    message: string,
    public readonly retryAfterSeconds = 30,
    public readonly noEligibleCandidates = false,
  ) {
    super(503, message, 'provider_pool_unavailable');
    this.name = 'ProviderPoolError';
  }
}

interface Candidate {
  connection: typeof providerConnections.$inferSelect;
  model: typeof providerModels.$inferSelect;
}

export interface RouteOptions {
  modelAlias: string;
  messages: CompletionRequest['messages'];
  temperature?: number;
  maxTokens?: number;
  taskId?: string | null;
  clientId?: string | null;
  skipConnectionIds?: Set<string>;
}

function matchesModel(alias: string, candidate: Candidate): boolean {
  if (!alias || ['auto', 'auto-fast', 'auto-budget', 'auto-reasoning'].includes(alias.toLowerCase())) return true;
  const normalized = alias.toLowerCase();
  return normalized === candidate.model.modelId.toLowerCase()
    || normalized === `${candidate.connection.providerKey}/${candidate.model.modelId}`.toLowerCase()
    || normalized === `${candidate.connection.name}/${candidate.model.modelId}`.toLowerCase();
}

function orderCandidates(alias: string, candidates: Candidate[]): Candidate[] {
  return [...candidates].sort((left, right) => {
    if (alias.toLowerCase() === 'auto-fast') {
      const leftLatency = left.model.lastLatencyMs ?? Number.MAX_SAFE_INTEGER;
      const rightLatency = right.model.lastLatencyMs ?? Number.MAX_SAFE_INTEGER;
      if (leftLatency !== rightLatency) return leftLatency - rightLatency;
    }
    return left.model.priority - right.model.priority || left.connection.createdAt.getTime() - right.connection.createdAt.getTime();
  });
}

function secondsUntil(date: Date | null, fallback = 30): number {
  if (!date) return fallback;
  return Math.max(1, Math.min(3600, Math.ceil((date.getTime() - Date.now()) / 1000)));
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Provider request failed.';
  return message.replace(/Bearer\s+\S+/giu, 'Bearer [redacted]').slice(0, 500);
}

async function recordAttempt(
  db: Database,
  taskId: string | null | undefined,
  candidate: Candidate,
  status: string,
  latencyMs: number,
  fields: { output?: string; finishReason?: string | null; error?: string } = {},
): Promise<void> {
  if (!taskId) return;
  await db.insert(taskAttempts).values({
    id: createId('att'),
    taskId,
    connectionId: candidate.connection.id,
    providerKey: candidate.connection.providerKey,
    modelId: candidate.model.modelId,
    status,
    finishReason: fields.finishReason ?? null,
    output: fields.output?.slice(0, 60_000) ?? null,
    error: fields.error?.slice(0, 500) ?? null,
    latencyMs,
  });
}

export async function runRoutedCompletion(
  db: Database,
  env: RuntimeEnv,
  options: RouteOptions,
): Promise<RoutedCompletion> {
  const now = new Date();
  const rows = await db
    .select({ connection: providerConnections, model: providerModels })
    .from(providerConnections)
    .innerJoin(providerModels, eq(providerModels.connectionId, providerConnections.id))
    .where(and(
      eq(providerConnections.enabled, true),
      eq(providerConnections.freeTier, true),
      inArray(providerConnections.health, ['healthy', 'cooldown']),
      eq(providerModels.enabled, true),
      or(isNull(providerConnections.cooldownUntil), lt(providerConnections.cooldownUntil, now)),
      or(isNull(providerModels.cooldownUntil), lt(providerModels.cooldownUntil, now)),
    ));

  const candidates = orderCandidates(
    options.modelAlias,
    rows
      .filter((candidate) => matchesModel(options.modelAlias, candidate))
      .filter((candidate) => !options.skipConnectionIds?.has(candidate.connection.id)),
  );
  if (!candidates.length) {
    const allEnabled = await db
      .select({ until: providerModels.cooldownUntil })
      .from(providerConnections)
      .innerJoin(providerModels, eq(providerModels.connectionId, providerConnections.id))
      .where(and(eq(providerConnections.enabled, true), eq(providerModels.enabled, true), eq(providerConnections.freeTier, true)));
    const soonest = allEnabled
      .map((entry) => entry.until)
      .filter((entry): entry is Date => Boolean(entry && entry.getTime() > Date.now()))
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    throw new ProviderPoolError(
      'No healthy, enabled free-tier model is currently eligible for this request.',
      secondsUntil(soonest),
      true,
    );
  }

  const encryptionSecret = env.CREDENTIAL_ENCRYPTION_KEY;
  if (!encryptionSecret) throw new HttpError(503, 'Provider credential encryption is not configured.', 'credential_vault_unavailable');
  let lastRetryAfter: number | null = null;

  for (const candidate of candidates) {
    const startedAt = Date.now();
    let completion: Awaited<ReturnType<ReturnType<typeof getProviderAdapter>['complete']>>;
    try {
      const apiKey = await decryptCredential(candidate.connection.encryptedApiKey, encryptionSecret);
      const config: ProviderConnectionConfig = {
        id: candidate.connection.id,
        providerKey: candidate.connection.providerKey,
        adapter: candidate.connection.adapter as ProviderConnectionConfig['adapter'],
        baseUrl: candidate.connection.baseUrl,
        apiKey,
      };
      completion = await getProviderAdapter(config.adapter).complete(config, {
        model: candidate.model.modelId,
        messages: options.messages,
        temperature: options.temperature,
        maxTokens: options.maxTokens ?? 2048,
        timeoutMs: 45_000,
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const providerError = error instanceof ProviderError ? error : null;
      const status = providerError?.status ?? null;
      const message = safeError(error);
      if (providerError?.retryAfterSeconds !== null && providerError?.retryAfterSeconds !== undefined) {
        lastRetryAfter = Math.max(lastRetryAfter ?? 0, providerError.retryAfterSeconds);
      }
      await recordAttempt(db, options.taskId, candidate, 'failed', latencyMs, { error: message });

      if (status === 401 || status === 403) {
        await db.update(providerConnections).set({
          health: 'invalid',
          lastError: 'Provider rejected the configured credential.',
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
      } else if (status === 429) {
        const cooldownSeconds = providerError?.retryAfterSeconds ?? 60;
        await db.update(providerModels).set({
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
        await db.update(providerConnections).set({
          lastError: `Rate limited model ${candidate.model.modelId}.`,
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
      } else if (status === null || (status !== null && status >= 500) || status === 408) {
        const cooldownSeconds = status === null ? 20 : 15;
        await db.update(providerConnections).set({
          health: 'cooldown',
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          lastError: message,
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
      }

      if (options.taskId) {
        await logEvent(db, options.taskId, 'provider_failed', `${candidate.connection.name} failed; checking the next eligible provider.`, {
          providerKey: candidate.connection.providerKey,
          modelId: candidate.model.modelId,
          status,
          error: message,
        });
      }
      if (providerError?.safetyRefusal) {
        throw new HttpError(403, 'The selected provider refused this request for safety reasons. Failover was stopped.', 'safety_refusal');
      }
      continue;
    }

    const latencyMs = Date.now() - startedAt;
    // Database failures here are not treated as provider outages; falling over
    // would rerun a completion that already succeeded upstream.
    await db.update(providerConnections).set({
      health: 'healthy',
      cooldownUntil: null,
      lastError: null,
      updatedAt: new Date(),
    }).where(eq(providerConnections.id, candidate.connection.id));
    await db.update(providerModels).set({ lastLatencyMs: latencyMs, cooldownUntil: null, updatedAt: new Date() })
      .where(eq(providerModels.id, candidate.model.id));
    await recordAttempt(db, options.taskId, candidate, 'completed', latencyMs, {
      output: completion.content,
      finishReason: completion.finishReason,
    });
    await db.insert(usageRecords).values({
      id: createId('use'),
      clientId: options.clientId ?? null,
      taskId: options.taskId ?? null,
      providerKey: candidate.connection.providerKey,
      modelId: candidate.model.modelId,
      status: 'success',
      inputTokens: completion.usage.promptTokens,
      outputTokens: completion.usage.completionTokens,
      latencyMs,
    });
    if (options.taskId) {
      await logEvent(db, options.taskId, 'provider_success', `${candidate.connection.name} completed ${candidate.model.modelId}.`, {
        providerKey: candidate.connection.providerKey,
        modelId: candidate.model.modelId,
        latencyMs,
        finishReason: completion.finishReason,
      });
    }
    return {
      connectionId: candidate.connection.id,
      providerKey: candidate.connection.providerKey,
      providerName: candidate.connection.name,
      modelId: candidate.model.modelId,
      completion,
      latencyMs,
    };
  }

  throw new ProviderPoolError(
    'All eligible providers failed. Please retry when a configured model is healthy.',
    lastRetryAfter ?? 30,
  );
}
