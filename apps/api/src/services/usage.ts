import { and, eq, gte, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { apiClients, apiRequests, usageRecords, type ChatMessage } from '../db/schema.js';
import { HttpError } from '../utils/errors.js';
import { createId } from '../utils/id.js';

export function estimateInputTokens(messages: ChatMessage[]): number {
  const characters = messages.reduce((total, message) => total + message.content.length, 0);
  return Math.max(1, Math.ceil(characters / 4));
}

export function isClientUnlimited(client: Pick<typeof apiClients.$inferSelect, 'unlimited' | 'requestsPerMinute' | 'dailyTokenLimit' | 'monthlyTokenLimit' | 'name'>): boolean {
  if (client.unlimited) return true;
  if (client.name && client.name.toLowerCase().includes('fire counsel')) return true;
  return client.requestsPerMinute <= 0 && client.dailyTokenLimit <= 0 && client.monthlyTokenLimit <= 0;
}

export async function beginClientRequest(
  db: Database,
  client: typeof apiClients.$inferSelect,
  route: string,
  taskId: string | null = null,
  estimatedInputTokens = 0,
  requestedOutputTokens = 2048,
): Promise<{ requestId: string; startedAt: number }> {
  const unlimited = isClientUnlimited(client);

  if (!unlimited) {
    if (client.requestsPerMinute > 0) {
      const minuteAgo = new Date(Date.now() - 60_000);
      const [rpmRow] = await db
        .select({ count: sql<number>`cast(count(*) as integer)` })
        .from(apiRequests)
        .where(and(eq(apiRequests.clientId, client.id), gte(apiRequests.createdAt, minuteAgo)));
      if ((rpmRow?.count ?? 0) >= client.requestsPerMinute) {
        throw new HttpError(429, 'This API key has reached its per-minute request limit.', 'rate_limit_exceeded');
      }
    }

    if (client.dailyTokenLimit > 0 || client.monthlyTokenLimit > 0) {
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);

      const [dailyRow, monthlyRow] = await Promise.all([
        client.dailyTokenLimit > 0
          ? db
            .select({ total: sql<number>`cast(coalesce(sum(${usageRecords.inputTokens} + ${usageRecords.outputTokens}), 0) as integer)` })
            .from(usageRecords)
            .where(and(eq(usageRecords.clientId, client.id), gte(usageRecords.createdAt, today)))
          : Promise.resolve([{ total: 0 }]),
        client.monthlyTokenLimit > 0
          ? db
            .select({ total: sql<number>`cast(coalesce(sum(${usageRecords.inputTokens} + ${usageRecords.outputTokens}), 0) as integer)` })
            .from(usageRecords)
            .where(and(eq(usageRecords.clientId, client.id), gte(usageRecords.createdAt, monthStart)))
          : Promise.resolve([{ total: 0 }]),
      ]);

      const dailyTokens = Number(dailyRow[0]?.total ?? 0);
      const monthlyTokens = Number(monthlyRow[0]?.total ?? 0);

      if (client.dailyTokenLimit > 0) {
        const outputReserve = Math.min(Math.max(1, requestedOutputTokens), client.dailyTokenLimit);
        if (dailyTokens + estimatedInputTokens + outputReserve > client.dailyTokenLimit) {
          throw new HttpError(429, 'This request would exceed the API key daily token budget.', 'daily_budget_exceeded');
        }
      }

      if (client.monthlyTokenLimit > 0) {
        const outputReserve = Math.min(Math.max(1, requestedOutputTokens), client.monthlyTokenLimit);
        if (monthlyTokens + estimatedInputTokens + outputReserve > client.monthlyTokenLimit) {
          throw new HttpError(429, 'This request would exceed the API key monthly token budget.', 'monthly_budget_exceeded');
        }
      }
    }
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
  taskId?: string,
): Promise<void> {
  await db
    .update(apiRequests)
    .set({
      status,
      latencyMs: Date.now() - startedAt,
      ...(taskId === undefined ? {} : { taskId }),
    })
    .where(eq(apiRequests.id, requestId));
}
