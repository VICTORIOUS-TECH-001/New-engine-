import { and, eq, inArray, isNull, lt, ne, or } from 'drizzle-orm';
import { decryptCredential } from '../auth/credential-vault.js';
import type { Database } from '../db/client.js';
import { providerConnections, providerModels, taskAttempts, usageRecords } from '../db/schema.js';
import { MAX_ROUTE_ATTEMPTS, MIN_ATTEMPT_MS, resolveModelTimeoutMs, resolveRouteBudgetMs, type RuntimeEnv } from '../env.js';
import {
  classifyProviderFailure,
  describeModelIssue,
  ProviderError,
  type AttemptedRouteSummary,
  type CompletionRequest,
  type ProviderConnectionConfig,
  type RoutedCompletion,
} from '../providers/types.js';
import { getProviderAdapter } from '../providers/registry.js';
import { HttpError } from '../utils/errors.js';
import { createId } from '../utils/id.js';
import { notifyAdminAllModelsExhausted, type ExhaustedModelDetail } from './alerts.js';
import { logEvent } from './events.js';

export class ProviderPoolError extends HttpError {
  constructor(
    message: string,
    public readonly retryAfterSeconds = 30,
    public readonly noEligibleCandidates = false,
    attempts: AttemptedRouteSummary[] = [],
  ) {
    // `details` reaches the HTTP client through the app error handler, so a
    // caller (Fire Counsel) can show "4 providers tried, all unreachable"
    // instead of an opaque timeout.
    super(503, message, 'provider_pool_unavailable', attempts.length ? { attempts } : undefined);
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
  timeoutMs?: number;
  taskId?: string | null;
  clientId?: string | null;
  skipConnectionIds?: Set<string>;
}

const AUTO_ALIASES = new Set(['auto', 'auto-fast', 'auto-budget', 'auto-reasoning']);

export function matchesModel(alias: string, candidate: Candidate): boolean {
  const trimmed = alias?.trim().toLowerCase() || 'auto';
  if (AUTO_ALIASES.has(trimmed)) return true;
  return trimmed === candidate.model.modelId.toLowerCase()
    || trimmed === `${candidate.connection.providerKey}/${candidate.model.modelId}`.toLowerCase()
    || trimmed === `${candidate.connection.name}/${candidate.model.modelId}`.toLowerCase();
}

export function orderCandidates(alias: string, candidates: Candidate[]): Candidate[] {
  const mode = (alias || 'auto').toLowerCase();
  return [...candidates].sort((left, right) => {
    // Healthy models with 0 recent failures go ahead of degraded models
    const leftFailures = left.model.failureCount ?? 0;
    const rightFailures = right.model.failureCount ?? 0;
    if (leftFailures !== rightFailures) return leftFailures - rightFailures;

    if (mode === 'auto-fast') {
      const leftLatency = left.model.lastLatencyMs ?? Number.MAX_SAFE_INTEGER;
      const rightLatency = right.model.lastLatencyMs ?? Number.MAX_SAFE_INTEGER;
      if (leftLatency !== rightLatency) return leftLatency - rightLatency;
    }

    if (mode === 'auto-reasoning') {
      const leftReasoning = /r1|reason|think|o1|o3|pro/iu.test(left.model.modelId) ? 0 : 1;
      const rightReasoning = /r1|reason|think|o1|o3|pro/iu.test(right.model.modelId) ? 0 : 1;
      if (leftReasoning !== rightReasoning) return leftReasoning - rightReasoning;
    }

    return left.model.priority - right.model.priority
      || left.connection.createdAt.getTime() - right.connection.createdAt.getTime();
  });
}

function secondsUntil(date: Date | null, fallback = 30): number {
  if (!date) return fallback;
  return Math.max(1, Math.min(3600, Math.ceil((date.getTime() - Date.now()) / 1000)));
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Provider request failed.';
  return message
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/key=[A-Za-z0-9_-]+/giu, 'key=[redacted]')
    .slice(0, 500);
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

async function collectExhaustedPoolSummary(
  db: Database,
  allowPaid: boolean,
  modelAlias: string,
): Promise<{ soonest: Date | null; details: ExhaustedModelDetail[] }> {
  const conditions = [eq(providerConnections.enabled, true), eq(providerModels.enabled, true)];
  if (!allowPaid) conditions.push(eq(providerConnections.freeTier, true));

  const allConfigured = await db
    .select({ connection: providerConnections, model: providerModels })
    .from(providerConnections)
    .innerJoin(providerModels, eq(providerModels.connectionId, providerConnections.id))
    .where(and(...conditions));

  const matching = allConfigured.filter((entry) => matchesModel(modelAlias, entry));
  const now = Date.now();
  const cooldownDates: Date[] = [];

  const details: ExhaustedModelDetail[] = matching.map(({ connection, model }) => {
    if (connection.cooldownUntil && connection.cooldownUntil.getTime() > now) {
      cooldownDates.push(connection.cooldownUntil);
    }
    if (model.cooldownUntil && model.cooldownUntil.getTime() > now) {
      cooldownDates.push(model.cooldownUntil);
    }
    const statusMessage = model.statusMessage
      || connection.lastError
      || (connection.health === 'invalid' ? 'Invalid or restricted API key' : 'Unavailable / cooling down');
    return {
      providerName: connection.name,
      providerKey: connection.providerKey,
      modelId: model.modelId,
      health: model.health || connection.health,
      statusMessage,
    };
  });

  cooldownDates.sort((a, b) => a.getTime() - b.getTime());
  return {
    soonest: cooldownDates[0] ?? null,
    details,
  };
}

export async function runRoutedCompletion(
  db: Database,
  env: RuntimeEnv,
  options: RouteOptions,
): Promise<RoutedCompletion> {
  const now = new Date();
  const allowPaid = env.ALLOW_PAID_PROVIDERS === 'true';
  const timeoutMs = resolveModelTimeoutMs(env, options.timeoutMs);
  const budgetMs = resolveRouteBudgetMs(env);
  const deadline = Date.now() + budgetMs;
  let budgetExhausted = false;

  const conditions = [
    eq(providerConnections.enabled, true),
    ne(providerConnections.health, 'invalid'),
    inArray(providerConnections.health, ['healthy', 'cooldown', 'unknown']),
    eq(providerModels.enabled, true),
    or(isNull(providerConnections.cooldownUntil), lt(providerConnections.cooldownUntil, now)),
    or(isNull(providerModels.cooldownUntil), lt(providerModels.cooldownUntil, now)),
  ];
  if (!allowPaid) conditions.push(eq(providerConnections.freeTier, true));

  const rows = await db
    .select({ connection: providerConnections, model: providerModels })
    .from(providerConnections)
    .innerJoin(providerModels, eq(providerModels.connectionId, providerConnections.id))
    .where(and(...conditions));

  const candidates = orderCandidates(
    options.modelAlias,
    rows
      .filter((candidate) => matchesModel(options.modelAlias, candidate))
      .filter((candidate) => !options.skipConnectionIds?.has(candidate.connection.id)),
  );

  if (!candidates.length) {
    const { soonest, details } = await collectExhaustedPoolSummary(db, allowPaid, options.modelAlias);
    // Only alert admin when this wasn't caused solely by relay skipConnectionIds
    if (!options.skipConnectionIds?.size && details.length > 0) {
      await notifyAdminAllModelsExhausted(db, env, {
        requestedModel: options.modelAlias,
        models: details,
      });
    }
    const relayOnly = Boolean(options.skipConnectionIds?.size);
    const attempts: AttemptedRouteSummary[] = details.slice(0, 8).map((detail) => ({
      providerKey: detail.providerKey,
      providerName: detail.providerName,
      modelId: detail.modelId,
      status: 'failed',
      category: detail.health === 'invalid' ? 'auth' : undefined,
      reason: `Skipped — ${detail.statusMessage}`.slice(0, 160),
      latencyMs: 0,
    }));
    throw new ProviderPoolError(
      relayOnly
        ? 'No alternate model is currently eligible for this relay hop. Add another provider or model in Provider Pool.'
        : details.length > 0
          ? 'All AI models in your router have reached their token/quota limit or are cooling down. Admin has been notified.'
          : 'No enabled model is currently configured for this route. Add a provider/model in Provider Pool.',
      secondsUntil(soonest),
      true,
      attempts,
    );
  }

  const encryptionSecret = env.CREDENTIAL_ENCRYPTION_KEY;
  if (!encryptionSecret) {
    throw new HttpError(503, 'Provider credential encryption is not configured.', 'credential_vault_unavailable');
  }

  let lastRetryAfter: number | null = null;
  const attemptedRoutes: AttemptedRouteSummary[] = [];
  const exhaustedDetails: ExhaustedModelDetail[] = [];

  for (const candidate of candidates) {
    // Hard budget: the caller's HTTP client frequently gives up after 30-60s, so
    // we must answer before that instead of walking a long pool of dead models.
    if (attemptedRoutes.length >= MAX_ROUTE_ATTEMPTS) {
      budgetExhausted = true;
      break;
    }
    const remainingMs = deadline - Date.now();
    if (attemptedRoutes.length > 0 && remainingMs < MIN_ATTEMPT_MS) {
      budgetExhausted = true;
      break;
    }
    const attemptTimeoutMs = Math.max(MIN_ATTEMPT_MS, Math.min(timeoutMs, remainingMs));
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
        timeoutMs: attemptTimeoutMs,
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const providerError = error instanceof ProviderError ? error : null;
      const status = providerError?.status ?? null;
      const message = safeError(error);
      const category = providerError?.category ?? classifyProviderFailure(status, message, Boolean(providerError?.safetyRefusal));

      if (providerError?.retryAfterSeconds !== null && providerError?.retryAfterSeconds !== undefined) {
        lastRetryAfter = Math.max(lastRetryAfter ?? 0, providerError.retryAfterSeconds);
      }

      await recordAttempt(db, options.taskId, candidate, 'failed', latencyMs, { error: message });

      // Safety refusals stop failover WITHOUT marking credentials or models unhealthy!
      if (providerError?.safetyRefusal || category === 'safety_refusal') {
        if (options.taskId) {
          await logEvent(db, options.taskId, 'provider_safety_refusal', `${candidate.connection.name} refused the prompt for safety policy reasons.`, {
            providerKey: candidate.connection.providerKey,
            modelId: candidate.model.modelId,
          });
        }
        throw new HttpError(403, 'The selected provider refused this request for safety reasons. Failover was stopped.', 'safety_refusal');
      }

      const { health: modelHealth, badge } = describeModelIssue(category, message);
      const nextFailureCount = (candidate.model.failureCount ?? 0) + 1;
      const statusLabel = `${badge}${message && !badge.includes(message.slice(0, 25)) ? ` — ${message.slice(0, 140)}` : ''}`;

      attemptedRoutes.push({
        providerKey: candidate.connection.providerKey,
        providerName: candidate.connection.name,
        modelId: candidate.model.modelId,
        status: 'failed',
        category,
        reason: badge,
        latencyMs,
      });
      exhaustedDetails.push({
        providerName: candidate.connection.name,
        providerKey: candidate.connection.providerKey,
        modelId: candidate.model.modelId,
        health: modelHealth,
        statusMessage: statusLabel,
      });

      if (category === 'auth') {
        await db.update(providerConnections).set({
          health: 'invalid',
          lastError: `Invalid/rejected API key: ${message}`,
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
        await db.update(providerModels).set({
          health: 'invalid',
          statusMessage: badge,
          lastError: message,
          failureCount: nextFailureCount,
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
      } else if (category === 'out_of_tokens') {
        const cooldownSeconds = providerError?.retryAfterSeconds ?? 300; // 5m cooldown when out of tokens/quota
        await db.update(providerModels).set({
          health: 'out_of_tokens',
          statusMessage: 'Out of tokens / quota reached',
          lastError: message,
          failureCount: nextFailureCount,
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
        await db.update(providerConnections).set({
          lastError: `${candidate.model.modelId}: Out of tokens / quota reached`,
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
      } else if (category === 'rate_limit') {
        const cooldownSeconds = providerError?.retryAfterSeconds ?? 60;
        await db.update(providerModels).set({
          health: 'rate_limited',
          statusMessage: `Rate limited (${cooldownSeconds}s cooldown)`,
          lastError: message,
          failureCount: nextFailureCount,
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
        await db.update(providerConnections).set({
          lastError: `${candidate.model.modelId}: Rate limited`,
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
      } else if (category === 'timeout') {
        const cooldownSeconds = 45;
        await db.update(providerModels).set({
          health: 'timeout',
          statusMessage: `Stuck / not responding (${Math.round(timeoutMs / 1000)}s timeout)`,
          lastError: message,
          failureCount: nextFailureCount,
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
        if (nextFailureCount >= 2) {
          await db.update(providerConnections).set({
            health: 'cooldown',
            cooldownUntil: new Date(Date.now() + 25_000),
            lastError: `${candidate.model.modelId} timed out`,
            updatedAt: new Date(),
          }).where(eq(providerConnections.id, candidate.connection.id));
        }
      } else if (category === 'model_unavailable') {
        await db.update(providerModels).set({
          health: 'error',
          statusMessage: badge,
          lastError: message,
          failureCount: nextFailureCount,
          cooldownUntil: new Date(Date.now() + 600_000), // 10m cooldown for missing/deprecated model ID
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
      } else {
        const cooldownSeconds = status === null ? 25 : 20;
        await db.update(providerModels).set({
          health: 'error',
          statusMessage: badge,
          lastError: message,
          failureCount: nextFailureCount,
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          updatedAt: new Date(),
        }).where(eq(providerModels.id, candidate.model.id));
        await db.update(providerConnections).set({
          health: 'cooldown',
          cooldownUntil: new Date(Date.now() + cooldownSeconds * 1000),
          lastError: message,
          updatedAt: new Date(),
        }).where(eq(providerConnections.id, candidate.connection.id));
      }

      await logEvent(
        db,
        options.taskId ?? null,
        'provider_failed',
        `${candidate.connection.name} (${candidate.model.modelId}) — ${badge}. Automatically moving to next model.`,
        {
          providerKey: candidate.connection.providerKey,
          modelId: candidate.model.modelId,
          status,
          category,
          badge,
          error: message,
        },
      );
      continue;
    }

    const latencyMs = Date.now() - startedAt;
    const fallbackCount = attemptedRoutes.length;
    attemptedRoutes.push({
      providerKey: candidate.connection.providerKey,
      providerName: candidate.connection.name,
      modelId: candidate.model.modelId,
      status: 'success',
      latencyMs,
    });

    await db.update(providerConnections).set({
      health: 'healthy',
      cooldownUntil: null,
      lastError: null,
      updatedAt: new Date(),
    }).where(eq(providerConnections.id, candidate.connection.id));
    await db.update(providerModels).set({
      health: 'healthy',
      statusMessage: null,
      lastError: null,
      failureCount: 0,
      lastLatencyMs: latencyMs,
      lastSuccessAt: new Date(),
      cooldownUntil: null,
      updatedAt: new Date(),
    }).where(eq(providerModels.id, candidate.model.id));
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
    if (options.taskId || fallbackCount > 0) {
      await logEvent(
        db,
        options.taskId ?? null,
        fallbackCount > 0 ? 'provider_failover_succeeded' : 'provider_success',
        fallbackCount > 0
          ? `Failover succeeded on ${candidate.connection.name} (${candidate.model.modelId}) after ${fallbackCount} model switch${fallbackCount === 1 ? '' : 'es'}.`
          : `${candidate.connection.name} completed ${candidate.model.modelId}.`,
        {
          providerKey: candidate.connection.providerKey,
          modelId: candidate.model.modelId,
          latencyMs,
          fallbackCount,
          finishReason: completion.finishReason,
        },
      );
    }
    return {
      connectionId: candidate.connection.id,
      providerKey: candidate.connection.providerKey,
      providerName: candidate.connection.name,
      modelId: candidate.model.modelId,
      completion,
      latencyMs,
      fallbackCount,
      attemptedRoutes,
    };
  }

  // Every eligible candidate failed! Notify admin email immediately.
  if (!options.skipConnectionIds?.size) {
    await notifyAdminAllModelsExhausted(db, env, {
      requestedModel: options.modelAlias,
      models: exhaustedDetails,
    });
  }

  if (budgetExhausted) {
    throw new ProviderPoolError(
      `Every model tried failed. The router stopped after ${attemptedRoutes.length} attempt${attemptedRoutes.length === 1 ? '' : 's'} to stay inside its ${Math.round(budgetMs / 1000)}s request budget, so the caller receives this error instead of a client-side timeout. Check the per-model reasons in Provider Pool.`,
      lastRetryAfter ?? 30,
      false,
      attemptedRoutes,
    );
  }

  throw new ProviderPoolError(
    'All AI models in your router have reached their limit or failed to respond. An alert has been sent to the administrator.',
    lastRetryAfter ?? 30,
    false,
    attemptedRoutes,
  );
}
