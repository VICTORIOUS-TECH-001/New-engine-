import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  alert: vi.fn().mockResolvedValue({ sent: false, deduplicated: false, channel: 'logged_only', recipientEmail: 'hillarymmaka@gmail.com' }),
  event: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/auth/credential-vault.js', () => ({
  decryptCredential: vi.fn(async () => 'decrypted-provider-key'),
}));

vi.mock('../src/providers/registry.js', () => ({
  getProviderAdapter: () => ({ complete: mocks.complete }),
}));

vi.mock('../src/services/alerts.js', () => ({
  notifyAdminAllModelsExhausted: mocks.alert,
}));

vi.mock('../src/services/events.js', () => ({
  logEvent: mocks.event,
}));

import { providerConnections, providerModels } from '../src/db/schema.js';
import { ProviderError } from '../src/providers/types.js';
import { matchesModel, orderCandidates, ProviderPoolError, runRoutedCompletion } from '../src/services/routing.js';

const environment = {
  DATABASE_URL: 'postgresql://test.invalid/studio',
  CREDENTIAL_ENCRYPTION_KEY: 'b1'.repeat(32),
};

const messages = [{ role: 'user' as const, content: 'Hello' }];

type ConnectionRow = typeof providerConnections.$inferSelect;
type ModelRow = typeof providerModels.$inferSelect;

function connectionFixture(overrides: Partial<ConnectionRow> = {}): ConnectionRow {
  return {
    id: 'connection-openrouter',
    providerKey: 'openrouter',
    name: 'OpenRouter',
    adapter: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    encryptedApiKey: 'v1.nonce.cipher',
    freeTier: true,
    enabled: true,
    health: 'healthy',
    cooldownUntil: null,
    lastTestedAt: null,
    lastError: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  } as ConnectionRow;
}

function modelFixture(overrides: Partial<ModelRow> = {}): ModelRow {
  return {
    id: 'model-openrouter-free',
    connectionId: 'connection-openrouter',
    modelId: 'openrouter/free',
    displayName: 'OpenRouter Free',
    capabilities: ['chat'],
    enabled: true,
    priority: 10,
    health: 'healthy',
    statusMessage: null,
    lastError: null,
    failureCount: 0,
    lastLatencyMs: null,
    lastSuccessAt: null,
    cooldownUntil: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  } as ModelRow;
}

type Row = { connection: ConnectionRow; model: ModelRow };

function createFakeDb(rows: Row[], eligibleRows: Row[] = rows) {
  const updates: { table: 'connection' | 'model'; values: Record<string, unknown> }[] = [];
  const inserts: { table: 'usage' | 'other'; values: Record<string, unknown> }[] = [];
  let selectCalls = 0;

  const selectChain = () => {
    // The first query is the eligibility scan (already filtered by SQL in production);
    // the later one is the diagnostic summary that must still see every configured model.
    const result = selectCalls++ === 0 ? eligibleRows : rows;
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => Promise.resolve(result),
      orderBy: () => Promise.resolve(result),
      limit: () => Promise.resolve(result),
      groupBy: () => chain,
    };
    return chain;
  };

  const db = {
    select: () => selectChain(),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table: table === providerModels ? 'other' : 'usage', values });
        return Promise.resolve();
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          updates.push({ table: table === providerConnections ? 'connection' : 'model', values });
          return Promise.resolve();
        },
      }),
    }),
  };

  return { db: db as never, updates, inserts };
}

const completion = (content = 'Hello from the model.') => ({
  id: 'completion-1',
  model: 'openrouter/free',
  content,
  finishReason: 'stop',
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.alert.mockResolvedValue({ sent: false, deduplicated: false, channel: 'logged_only', recipientEmail: 'hillarymmaka@gmail.com' });
});

describe('candidate ordering and matching', () => {
  it('prefers models with fewer recorded failures, then priority', () => {
    const healthy = { connection: connectionFixture(), model: modelFixture({ id: 'm1', priority: 30, failureCount: 0 }) };
    const degraded = { connection: connectionFixture(), model: modelFixture({ id: 'm2', priority: 10, failureCount: 3 }) };
    const sameFailureHigherPriority = { connection: connectionFixture(), model: modelFixture({ id: 'm3', priority: 5, failureCount: 0 }) };

    expect(orderCandidates('auto', [degraded, healthy, sameFailureHigherPriority]).map((entry) => entry.model.id))
      .toEqual(['m3', 'm1', 'm2']);
  });

  it('prefers the lowest measured latency for auto-fast', () => {
    const slow = { connection: connectionFixture(), model: modelFixture({ id: 'slow', priority: 1, lastLatencyMs: 2400 }) };
    const fast = { connection: connectionFixture(), model: modelFixture({ id: 'fast', priority: 90, lastLatencyMs: 180 }) };

    expect(orderCandidates('auto-fast', [slow, fast]).map((entry) => entry.model.id)).toEqual(['fast', 'slow']);
  });

  it('prefers reasoning-capable models for auto-reasoning', () => {
    const plain = { connection: connectionFixture(), model: modelFixture({ id: 'plain', modelId: 'llama-3.3-70b', priority: 1 }) };
    const reasoning = { connection: connectionFixture(), model: modelFixture({ id: 'reason', modelId: 'deepseek-r1:free', priority: 80 }) };

    expect(orderCandidates('auto-reasoning', [plain, reasoning]).map((entry) => entry.model.id)).toEqual(['reason', 'plain']);
  });

  it('matches aliases, bare model IDs and provider-prefixed IDs', () => {
    const candidate = { connection: connectionFixture(), model: modelFixture() };
    expect(matchesModel('auto', candidate)).toBe(true);
    expect(matchesModel('auto-fast', candidate)).toBe(true);
    expect(matchesModel('openrouter/free', candidate)).toBe(true);
    expect(matchesModel('OpenRouter/openrouter/free', candidate)).toBe(true);
    expect(matchesModel('gemini-2.5-flash', candidate)).toBe(false);
  });
});

describe('runRoutedCompletion failover', () => {
  it('fails over from a rate-limited model to the next model and reports the trace', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'llama-3.3-70b', priority: 10 }) },
      { connection: connectionFixture({ id: 'conn-b', providerKey: 'cerebras', name: 'Cerebras' }), model: modelFixture({ id: 'model-b', connectionId: 'conn-b', modelId: 'llama-3.3-70b', priority: 20 }) },
    ];
    const { db, updates } = createFakeDb(rows);

    mocks.complete
      .mockRejectedValueOnce(new ProviderError('Rate limit exceeded', 429, 20))
      .mockResolvedValueOnce(completion('Served by Cerebras.'));

    const result = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages });

    expect(result.providerKey).toBe('cerebras');
    expect(result.fallbackCount).toBe(1);
    expect(result.completion.content).toBe('Served by Cerebras.');
    expect(result.attemptedRoutes).toHaveLength(2);
    expect(result.attemptedRoutes[0]).toMatchObject({ providerKey: 'groq', status: 'failed', category: 'rate_limit' });
    expect(result.attemptedRoutes[1]).toMatchObject({ providerKey: 'cerebras', status: 'success' });

    const rateLimitedUpdate = updates.find((entry) => entry.table === 'model' && entry.values.health === 'rate_limited');
    expect(rateLimitedUpdate?.values.statusMessage).toContain('Rate limited');
    expect(rateLimitedUpdate?.values.cooldownUntil).toBeInstanceOf(Date);

    const healthyUpdate = updates.find((entry) => entry.table === 'model' && entry.values.health === 'healthy');
    expect(healthyUpdate?.values.failureCount).toBe(0);
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('quarantines a connection whose API key is rejected, then falls over', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'llama', priority: 10 }) },
      { connection: connectionFixture({ id: 'conn-b', providerKey: 'mistral', name: 'Mistral' }), model: modelFixture({ id: 'model-b', connectionId: 'conn-b', modelId: 'mistral-small', priority: 20 }) },
    ];
    const { db, updates } = createFakeDb(rows);

    mocks.complete
      .mockRejectedValueOnce(new ProviderError('Invalid API key provided', 401))
      .mockResolvedValueOnce(completion('Served by Mistral.'));

    const result = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages });

    expect(result.providerKey).toBe('mistral');
    expect(updates.find((entry) => entry.table === 'connection' && entry.values.health === 'invalid')).toBeTruthy();
    expect(updates.find((entry) => entry.table === 'model' && entry.values.health === 'invalid')?.values.statusMessage)
      .toBe('Invalid or restricted API key');
  });

  it('cuts over when a model is stuck for the 30s attempt timeout', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'gemini', name: 'Google Gemini' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'gemini-2.5-flash', priority: 10 }) },
      { connection: connectionFixture({ id: 'conn-b', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-b', connectionId: 'conn-b', modelId: 'llama', priority: 20 }) },
    ];
    const { db, updates } = createFakeDb(rows);

    mocks.complete
      .mockRejectedValueOnce(new ProviderError('Model timed out after 30s without responding.', 408, null, true, false, 'timeout'))
      .mockResolvedValueOnce(completion('Answered on the second try.'));

    const result = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages });

    expect(result.providerKey).toBe('groq');
    const timeoutUpdate = updates.find((entry) => entry.table === 'model' && entry.values.health === 'timeout');
    expect(timeoutUpdate?.values.statusMessage).toContain('Stuck / not responding (30s timeout)');
    expect(mocks.complete.mock.calls[0]?.[1]).toMatchObject({ timeoutMs: 30_000 });
  });

  it('marks a model out of tokens and keeps routing to the next model', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'gemini', name: 'Google Gemini' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'gemini-free', priority: 10 }) },
      { connection: connectionFixture({ id: 'conn-b', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-b', connectionId: 'conn-b', modelId: 'llama', priority: 20 }) },
    ];
    const { db, updates } = createDb(rows);

    mocks.complete
      .mockRejectedValueOnce(new ProviderError('RESOURCE_EXHAUSTED: quota exceeded', 429))
      .mockResolvedValueOnce(completion('Served after quota failure.'));

    const result = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages });

    expect(result.providerKey).toBe('groq');
    const outOfTokens = updates.find((entry) => entry.table === 'model' && entry.values.health === 'out_of_tokens');
    expect(outOfTokens?.values.statusMessage).toBe('Out of tokens / quota reached');
    expect(outOfTokens?.values.cooldownUntil).toBeInstanceOf(Date);

    function createDb(row: Row[]) { return createFakeDb(row); }
  });

  it('stops failover on a safety refusal without quarantining healthy keys', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'gemini', name: 'Google Gemini' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'gemini-2.5-flash' }) },
      { connection: connectionFixture({ id: 'conn-b', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-b', connectionId: 'conn-b', modelId: 'llama' }) },
    ];
    const { db, updates } = createFakeDb(rows);

    mocks.complete.mockRejectedValueOnce(new ProviderError('Gemini safety block (SAFETY).', 403, null, false, true, 'safety_refusal'));

    await expect(runRoutedCompletion(db, environment, { modelAlias: 'auto', messages }))
      .rejects.toMatchObject({ status: 403, code: 'safety_refusal' });

    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(updates.some((entry) => entry.values.health === 'invalid' || entry.values.health === 'out_of_tokens')).toBe(false);
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('alerts the admin and returns 503 when every model fails', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'llama', priority: 10 }) },
      { connection: connectionFixture({ id: 'conn-b', providerKey: 'gemini', name: 'Google Gemini' }), model: modelFixture({ id: 'model-b', connectionId: 'conn-b', modelId: 'gemini-2.5-flash', priority: 20 }) },
    ];
    const { db } = createFakeDb(rows);

    mocks.complete
      .mockRejectedValueOnce(new ProviderError('insufficient_quota', 402))
      .mockRejectedValueOnce(new ProviderError('Model timed out after 30s without responding.', 408, null, true, false, 'timeout'));

    const failure = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderPoolError);
    expect((failure as ProviderPoolError).status).toBe(503);
    expect((failure as ProviderPoolError).message).toContain('alert has been sent');
    expect(mocks.alert).toHaveBeenCalledOnce();
    const alertInput = mocks.alert.mock.calls[0]?.[2] as { models: { health: string }[]; requestedModel: string };
    expect(alertInput.requestedModel).toBe('auto');
    expect(alertInput.models.map((model) => model.health)).toEqual(['out_of_tokens', 'timeout']);
  });

  it('reports a clear message when no provider/model is configured at all', async () => {
    const { db } = createFakeDb([]);

    const failure = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderPoolError);
    expect((failure as ProviderPoolError).noEligibleCandidates).toBe(true);
    expect((failure as ProviderPoolError).message).toContain('Add a provider/model in Provider Pool');
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('explains an exhausted pool and still alerts when configured models are all cooling down', async () => {
    const soonest = new Date(Date.now() + 120_000);
    const rows: Row[] = [
      {
        connection: connectionFixture({ id: 'conn-a', health: 'cooldown', cooldownUntil: soonest }),
        model: modelFixture({ id: 'model-a', health: 'out_of_tokens', statusMessage: 'Out of tokens / quota reached', cooldownUntil: soonest }),
      },
    ];
    const { db } = createFakeDb(rows, []);

    const failure = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderPoolError);
    expect((failure as ProviderPoolError).message).toContain('token/quota limit');
    expect((failure as ProviderPoolError).retryAfterSeconds).toBeGreaterThan(60);
    expect(mocks.alert).toHaveBeenCalledOnce();
    const alertInput = mocks.alert.mock.calls[0]?.[2] as { models: { health: string; statusMessage: string }[] };
    expect(alertInput.models[0]).toMatchObject({ health: 'out_of_tokens', statusMessage: 'Out of tokens / quota reached' });
  });

  it('does not alert when the pool is empty only because a relay already tried it', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a', providerKey: 'groq', name: 'Groq' }), model: modelFixture({ id: 'model-a', connectionId: 'conn-a', modelId: 'llama' }) },
    ];
    const { db } = createFakeDb(rows);

    await expect(runRoutedCompletion(db, environment, {
      modelAlias: 'auto',
      messages,
      skipConnectionIds: new Set(['conn-a']),
      taskId: 'task-1',
    })).rejects.toThrow(/No alternate model is currently eligible/u);

    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it('refuses to call providers when credential encryption is not configured', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a' }), model: modelFixture({ id: 'model-a' }) },
    ];
    const { db } = createFakeDb(rows);

    await expect(runRoutedCompletion(db, { DATABASE_URL: environment.DATABASE_URL }, { modelAlias: 'auto', messages }))
      .rejects.toMatchObject({ status: 503, code: 'credential_vault_unavailable' });
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it('caps one request at four failover attempts and reports every attempt', async () => {
    const rows: Row[] = Array.from({ length: 6 }, (_, index) => ({
      connection: connectionFixture({ id: `conn-${index}`, providerKey: `provider-${index}`, name: `Provider ${index}` }),
      model: modelFixture({ id: `model-${index}`, connectionId: `conn-${index}`, modelId: `model-${index}`, priority: index }),
    }));
    const { db } = createFakeDb(rows);
    mocks.complete.mockRejectedValue(new ProviderError('Unable to reach the provider endpoint (TypeError: Invalid value).', null));

    const failure = await runRoutedCompletion(db, environment, { modelAlias: 'auto', messages }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderPoolError);
    expect(mocks.complete).toHaveBeenCalledTimes(4);
    const details = (failure as ProviderPoolError).details as { attempts: unknown[] };
    expect(details.attempts).toHaveLength(4);
  });

  it('stops walking the pool once the request budget is spent so the caller is not left hanging', async () => {
    const rows: Row[] = Array.from({ length: 4 }, (_, index) => ({
      connection: connectionFixture({ id: `conn-${index}`, providerKey: `provider-${index}`, name: `Provider ${index}` }),
      model: modelFixture({ id: `model-${index}`, connectionId: `conn-${index}`, modelId: `model-${index}`, priority: index }),
    }));
    const { db } = createFakeDb(rows);

    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    mocks.complete.mockImplementation(async () => {
      clock += 7_000; // this hop alone consumes the whole 6 s budget
      throw new ProviderError('Unable to reach the provider endpoint (getaddrinfo ENOTFOUND api.example.com).', null);
    });

    const failure = await runRoutedCompletion(db, { ...environment, ROUTE_BUDGET_MS: '6000' }, { modelAlias: 'auto', messages })
      .catch((error: unknown) => error);
    nowSpy.mockRestore();

    expect(failure).toBeInstanceOf(ProviderPoolError);
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect((failure as ProviderPoolError).message).toMatch(/request budget/u);
    expect((failure as ProviderPoolError).retryAfterSeconds).toBeGreaterThan(0);
  });

  it('hands the remaining budget to the last attempt instead of a fixed 30s timeout', async () => {
    const rows: Row[] = [
      { connection: connectionFixture({ id: 'conn-a' }), model: modelFixture({ id: 'model-a', modelId: 'first', priority: 1 }) },
      { connection: connectionFixture({ id: 'conn-b' }), model: modelFixture({ id: 'model-b', modelId: 'second', priority: 2 }) },
    ];
    const { db } = createFakeDb(rows);

    let clock = 2_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    mocks.complete
      .mockImplementationOnce(async () => {
        clock += 10_000;
        throw new ProviderError('Server error', 500);
      })
      .mockResolvedValueOnce({ ...completion('Second model answered.'), model: 'second' });

    const result = await runRoutedCompletion(db, { ...environment, ROUTE_BUDGET_MS: '20000', MODEL_TIMEOUT_MS: '30000' }, { modelAlias: 'auto', messages });
    nowSpy.mockRestore();

    expect(result.modelId).toBe('second');
    const secondCallTimeout = (mocks.complete.mock.calls[1]?.[1] as { timeoutMs: number }).timeoutMs;
    expect(secondCallTimeout).toBeLessThan(30_000);
    expect(secondCallTimeout).toBeGreaterThanOrEqual(6_000);
  });
});
