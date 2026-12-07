import { and, eq, gte } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { apiClients, apiRequests, usageRecords, type ChatMessage } from '../db/schema.js';
import { HttpError } from '../utils/errors.js';
import { createId } from '../utils/id.js';

export function estimateInputTokens(messages: ChatMessage[]): number {
  const characters = messages.reduce((total, message) => total + message.content.length, 0);
  return Math.max(1, Math.ceil(characters / 4));
}

export async function beginClientRequest(
  db: Database,
  client: typeof apiClients.$inferSelect,
  route: string,
  taskId: string | null = null,
  estimatedInputTokens = 0,
  requestedOutputTokens = 2048,
): Promise<{ requestId: string; startedAt: number }> {
  const minuteAgo = new Date(Date.now() - 60_000);
  const recent = await db.select({ id: apiRequests.id })
    .from(apiRequests)
    .where(and(eq(apiRequests.clientId, client.id), gte(apiRequests.createdAt, minuteAgo)))
    .limit(Math.max(1, client.requestsPerMinute));
  if (recent.length >= client.requestsPerMinute) {
    throw new HttpError(429, 'This API key has reached its per-minute request limit.', 'rate_limit_exceeded');
  }

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const [dailyUsage, monthlyUsage] = await Promise.all([
    db.select({ inputTokens: usageRecords.inputTokens, outputTokens: usageRecords.outputTokens })
      .from(usageRecords)
      .where(and(eq(usageRecords.clientId, client.id), gte(usageRecords.createdAt, today))),
    db.select({ inputTokens: usageRecords.inputTokens, outputTokens: usageRecords.outputTokens })
      .from(usageRecords)
      .where(and(eq(usageRecords.clientId, client.id), gte(usageRecords.createdAt, monthStart))),
  ]);
  const dailyTokens = dailyUsage.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0);
  const monthlyTokens = monthlyUsage.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0);
  const outputReserve = Math.min(Math.max(1, requestedOutputTokens), client.dailyTokenLimit, client.monthlyTokenLimit);
  const reserve = estimatedInputTokens + outputReserve;
  if (dailyTokens + reserve > client.dailyTokenLimit) {
    throw new HttpError(429, 'This request would exceed the API key daily token budget.', 'daily_budget_exceeded');
  }
  if (monthlyTokens + reserve > client.monthlyTokenLimit) {
    throw new HttpError(429, 'This request would exceed the API key monthly token budget.', 'monthly_budget_exceeded');
  }

  const requestId = createId('req');
  const startedAt = Date.now();
  await db.insert(apiRequests).values({ id: requestId, clientId: client.id, taskId, route, status: 'pending' });
  return { requestId, startedAt };
}

export async function finishClientRequest(
  db: Database,
  requestId: string,
  startedAt: number,
  status: 'success' | 'failed' | 'queued',
): Promise<void> {
  await db.update(apiRequests).set({ status, latencyMs: Date.now() - startedAt }).where(eq(apiRequests.id, requestId));
}
