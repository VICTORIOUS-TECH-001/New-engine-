import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  client: {
    id: 'client-fire-counsel',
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
  },
  beginClientRequest: vi.fn(),
  finishClientRequest: vi.fn(),
}));

const database = {
  insert: vi.fn(() => ({ values: vi.fn(() => Promise.resolve()) })),
  update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
  select: vi.fn(),
};

vi.mock('../src/db/client.js', () => ({
  createDatabase: vi.fn(() => database),
}));

vi.mock('../src/auth/api-key.js', () => ({
  authenticateClient: vi.fn(async () => mocks.client),
  requirePermission: vi.fn(),
}));

vi.mock('../src/services/usage.js', () => ({
  beginClientRequest: mocks.beginClientRequest,
  finishClientRequest: mocks.finishClientRequest,
  estimateInputTokens: vi.fn(() => 5),
}));

vi.mock('../src/services/tasks.js', () => ({
  dispatchTask: vi.fn(() => Promise.resolve()),
  prepareManualTaskResume: vi.fn(() => Promise.resolve()),
}));

vi.mock('../src/services/routing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/routing.js')>();
  return { ...actual, runRoutedCompletion: mocks.run };
});

import { createApp } from '../src/app.js';
import { ProviderPoolError } from '../src/services/routing.js';

const app = createApp();
const environment = {
  DATABASE_URL: 'postgresql://test.invalid/studio',
  CREDENTIAL_ENCRYPTION_KEY: 'c1'.repeat(32),
};

const routed = {
  connectionId: 'provider-openrouter',
  providerKey: 'cerebras',
  providerName: 'Cerebras',
  modelId: 'llama-3.3-70b',
  latencyMs: 812,
  fallbackCount: 2,
  attemptedRoutes: [
    { providerKey: 'gemini', providerName: 'Google Gemini', modelId: 'gemini-2.5-flash', status: 'failed' as const, category: 'out_of_tokens', reason: 'Out of tokens / quota reached', latencyMs: 120 },
    { providerKey: 'groq', providerName: 'Groq', modelId: 'llama-3.3-70b', status: 'failed' as const, category: 'rate_limit', reason: 'Rate limited', latencyMs: 90 },
    { providerKey: 'cerebras', providerName: 'Cerebras', modelId: 'llama-3.3-70b', status: 'success' as const, latencyMs: 812 },
  ],
  completion: {
    id: 'completion-1',
    model: 'llama-3.3-70b',
    content: 'Failover worked.',
    finishReason: 'stop',
    usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17 },
  },
};

function chatRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.fetch(new Request('http://localhost/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer vst_test', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), environment);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.run.mockResolvedValue(routed);
  mocks.beginClientRequest.mockResolvedValue({ requestId: 'req-1', startedAt: Date.now() });
  mocks.finishClientRequest.mockResolvedValue(undefined);
});

describe('POST /v1/chat/completions', () => {
  it('exposes the routing trace through response headers', async () => {
    const response = await chatRequest({ model: 'auto', messages: [{ role: 'user', content: 'Hi' }] });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-routed-provider')).toBe('cerebras');
    expect(response.headers.get('x-routed-model')).toBe('llama-3.3-70b');
    expect(response.headers.get('x-fallback-count')).toBe('2');
    expect(response.headers.get('x-route-latency-ms')).toBe('812');
    expect(response.headers.get('access-control-expose-headers')).toContain('X-Routed-Provider');

    const body = await response.json() as { provider: string; fallback_count: number; model: string };
    expect(body.provider).toBe('cerebras');
    expect(body.fallback_count).toBe(2);
    expect(body.model).toBe('llama-3.3-70b');
    expect(mocks.finishClientRequest).toHaveBeenCalledWith(expect.anything(), 'req-1', expect.any(Number), 'success');
  });

  it('streams the already-failed-over answer with the same routing headers', async () => {
    const response = await chatRequest({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'Hi' }] });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-routed-provider')).toBe('cerebras');
    expect(response.headers.get('x-fallback-count')).toBe('2');

    const text = await response.text();
    expect(text).toContain('data: {"id":"chatcmpl_');
    expect(text).toContain('Failover worked.');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('returns 503 with Retry-After when every model is exhausted, and marks the request failed', async () => {
    mocks.run.mockRejectedValueOnce(new ProviderPoolError('All AI models in your router have reached their token/quota limit or are cooling down.', 45, true));

    const response = await chatRequest({ model: 'auto', messages: [{ role: 'user', content: 'Hi' }] });

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('45');
    const body = await response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('provider_pool_unavailable');
    expect(mocks.finishClientRequest).toHaveBeenCalledWith(expect.anything(), 'req-1', expect.any(Number), 'failed');
  });

  it('accepts Fire Counsel clients without any rate limit or token cap', async () => {
    await chatRequest({ model: 'auto', messages: [{ role: 'user', content: 'Hi' }] });

    const passedClient = mocks.beginClientRequest.mock.calls[0]?.[1] as { unlimited: boolean; name: string };
    expect(passedClient.unlimited).toBe(true);
    expect(passedClient.name).toBe('Fire Counsel');
  });

  it('rejects an invalid payload before touching the provider pool', async () => {
    const response = await chatRequest({ model: 'auto', messages: [] });
    expect(response.status).toBe(400);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('supports streaming when the first model already answers', async () => {
    mocks.run.mockResolvedValueOnce({ ...routed, fallbackCount: 0, attemptedRoutes: [routed.attemptedRoutes[2]] });
    const response = await chatRequest({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'Hi' }] });

    expect(response.headers.get('x-fallback-count')).toBe('0');
    const text = await response.text();
    expect(text).toContain('"finish_reason":"stop"');
  });
});
