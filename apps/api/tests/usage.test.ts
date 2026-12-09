import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClients } from '../src/db/schema.js';
import { beginClientRequest, estimateInputTokens, isClientUnlimited } from '../src/services/usage.js';

type Client = typeof apiClients.$inferSelect;

function clientFixture(overrides: Partial<Client> = {}): Client {
  return {
    id: 'client-1',
    name: 'Fire Counsel',
    keyHash: 'hash',
    permissions: ['chat', 'tasks', 'models'],
    unlimited: true,
    requestsPerMinute: 0,
    dailyTokenLimit: 0,
    monthlyTokenLimit: 0,
    enabled: true,
    lastUsedAt: null,
    createdAt: new Date(),
    ...overrides,
  } as Client;
}

function createFakeDb(rows: unknown[] = [{ count: 0 }]) {
  const select = vi.fn((_: unknown) => {
    const chain = {
      from: () => chain,
      where: () => Promise.resolve(rows),
      orderBy: () => chain,
      limit: () => Promise.resolve(rows),
      groupBy: () => chain,
    };
    return chain;
  });
  const values = vi.fn((_: unknown) => Promise.resolve());
  const db = {
    select,
    insert: vi.fn(() => ({ values })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
  };
  return { db: db as never, select, values };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('client limit semantics', () => {
  it('treats a personal-router client as unlimited by default', () => {
    expect(isClientUnlimited(clientFixture({ unlimited: true }))).toBe(true);
  });

  it('always treats Fire Counsel as unlimited, even when limits were stored', () => {
    expect(isClientUnlimited(clientFixture({ name: 'Fire Counsel', unlimited: false, requestsPerMinute: 5, dailyTokenLimit: 1000 }))).toBe(true);
    expect(isClientUnlimited(clientFixture({ name: 'Fire Counsel Mini Project', unlimited: false, monthlyTokenLimit: 10_000 }))).toBe(true);
  });

  it('honours an explicitly limited client', () => {
    expect(isClientUnlimited(clientFixture({ name: 'Scratch app', unlimited: false, requestsPerMinute: 30, dailyTokenLimit: 5000, monthlyTokenLimit: 50_000 }))).toBe(false);
  });

  it('estimates at least one input token', () => {
    expect(estimateInputTokens([{ role: 'user', content: '' }])).toBe(1);
    expect(estimateInputTokens([{ role: 'user', content: 'x'.repeat(40) }])).toBe(10);
  });
});

describe('beginClientRequest', () => {
  it('records a request for an unlimited client without any quota query', async () => {
    const { db, values } = createFakeDb();

    const request = await beginClientRequest(db, clientFixture({ unlimited: true }), '/v1/chat/completions', null, 10, 2048);

    expect(request.requestId).toMatch(/^req_/u);
    expect(values).toHaveBeenCalledOnce();
    expect(values.mock.calls[0]?.[0]).toMatchObject({ route: '/v1/chat/completions', status: 'pending', taskId: null });
  });

  it('never blocks Fire Counsel on token budgets', async () => {
    const { db } = createFakeDb([{ total: 999_999_999 }]);

    await expect(beginClientRequest(db, clientFixture({ name: 'Fire Counsel', unlimited: false, requestsPerMinute: 1, dailyTokenLimit: 100 }), '/v1/chat/completions'))
      .resolves.toMatchObject({ requestId: expect.any(String) });
  });

  it('enforces the per-minute limit for an explicitly limited client', async () => {
    const { db } = createFakeDb([{ count: 30 }]);

    await expect(beginClientRequest(db, clientFixture({ name: 'Limited app', unlimited: false, requestsPerMinute: 30 }), '/v1/chat/completions'))
      .rejects.toMatchObject({ status: 429, code: 'rate_limit_exceeded' });
  });

  it('enforces the daily token budget for an explicitly limited client', async () => {
    const { db } = createFakeDb([{ count: 0, total: 9500 }]);

    await expect(beginClientRequest(db, clientFixture({
      name: 'Limited app',
      unlimited: false,
      requestsPerMinute: 0,
      dailyTokenLimit: 10_000,
    }), '/v1/chat/completions', null, 800, 2048))
      .rejects.toMatchObject({ status: 429, code: 'daily_budget_exceeded' });
  });

  it('links a task request if the task row already exists', async () => {
    const { db, values } = createFakeDb();
    await beginClientRequest(db, clientFixture(), '/v1/tasks', 'task-existing', 5, 1024);
    expect(values.mock.calls[0]?.[0]).toMatchObject({ taskId: 'task-existing', route: '/v1/tasks' });
  });
});
