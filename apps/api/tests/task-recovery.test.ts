import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pending: [] as { id: string; status: string }[],
  updated: [] as { id: string }[],
  queueSend: vi.fn(() => Promise.resolve()),
  orderBy: vi.fn(),
  limit: vi.fn(),
}));

vi.mock('../src/db/client.js', () => ({
  createDatabase: vi.fn(() => ({
    select: () => {
      const chain = {
        from: () => chain,
        where: () => chain,
        orderBy: (ordering: unknown) => {
          mocks.orderBy(ordering);
          return chain;
        },
        limit: (value: number) => {
          mocks.limit(value);
          return Promise.resolve(mocks.pending);
        },
      };
      return chain;
    },
    update: () => ({
      set: () => ({
        where: () => ({ returning: () => Promise.resolve(mocks.updated) }),
      }),
    }),
  })),
}));

import { QUEUED_RECOVERY_GRACE_MS, recoverQueuedTasks, RUNNING_STALE_MS } from '../src/services/tasks.js';

const environment = { DATABASE_URL: 'postgresql://test.invalid/studio' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pending = [];
  mocks.updated = [];
});

describe('recoverQueuedTasks', () => {
  it('leaves freshly queued tasks alone for 15 seconds before recovering them', () => {
    expect(QUEUED_RECOVERY_GRACE_MS).toBe(15_000);
    expect(RUNNING_STALE_MS).toBe(300_000);
  });

  it('does nothing when no database is configured', async () => {
    await expect(recoverQueuedTasks({})).resolves.toBe(0);
  });

  it('re-dispatches stale queued tasks through the queue binding', async () => {
    mocks.pending = [{ id: 'task-1', status: 'QUEUED' }, { id: 'task-2', status: 'RUNNING' }];
    mocks.updated = [{ id: 'task-1' }, { id: 'task-2' }];

    const recovered = await recoverQueuedTasks({ ...environment, TASK_QUEUE: { send: mocks.queueSend } });

    expect(recovered).toBe(2);
    expect(mocks.queueSend).toHaveBeenCalledTimes(2);
    expect(mocks.queueSend).toHaveBeenNthCalledWith(1, { taskId: 'task-1' });
    expect(mocks.queueSend).toHaveBeenNthCalledWith(2, { taskId: 'task-2' });
    expect(mocks.orderBy).toHaveBeenCalledOnce();
  });

  it('skips tasks another worker already claimed', async () => {
    mocks.pending = [{ id: 'task-1', status: 'QUEUED' }];
    mocks.updated = [];

    const recovered = await recoverQueuedTasks({ ...environment, TASK_QUEUE: { send: mocks.queueSend } });

    expect(recovered).toBe(0);
    expect(mocks.queueSend).not.toHaveBeenCalled();
  });

  it('respects the recovery batch limit', async () => {
    mocks.pending = [{ id: 'task-1', status: 'QUEUED' }];
    mocks.updated = [{ id: 'task-1' }];

    await recoverQueuedTasks({ ...environment, TASK_QUEUE: { send: mocks.queueSend } }, 3);

    expect(mocks.limit).toHaveBeenCalledWith(3);
  });
});
