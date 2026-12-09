import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  alert: vi.fn(),
  audit: vi.fn().mockResolvedValue(undefined),
  event: vi.fn().mockResolvedValue(undefined),
  dispatch: vi.fn().mockResolvedValue(undefined),
  state: {
    connections: [] as Record<string, unknown>[],
    models: [] as Record<string, unknown>[],
    clients: [] as Record<string, unknown>[],
    alerts: [] as Record<string, unknown>[],
    tasks: [] as Record<string, unknown>[],
    requests: [] as Record<string, unknown>[],
    usage: [] as Record<string, unknown>[],
    events: [] as Record<string, unknown>[],
    audit: [] as Record<string, unknown>[],
    attempts: [] as Record<string, unknown>[],
    checkpoints: [] as Record<string, unknown>[],
  },
}));

vi.mock('../src/services/events.js', () => ({
  logAudit: mocks.audit,
  logEvent: mocks.event,
}));

vi.mock('../src/services/alerts.js', () => ({
  notifyAdminAllModelsExhausted: mocks.alert,
}));

vi.mock('../src/services/tasks.js', () => ({
  dispatchTask: mocks.dispatch,
  prepareManualTaskResume: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/providers/registry.js', () => ({
  availableAdapters: ['openai-compatible', 'gemini'],
  getProviderAdapter: () => ({ complete: mocks.complete }),
}));

vi.mock('../src/db/client.js', () => {
  const tables = [
    'providerConnections', 'providerModels', 'apiClients', 'adminAlerts', 'tasks',
    'apiRequests', 'usageRecords', 'taskEvents', 'auditLogs', 'taskAttempts', 'taskCheckpoints',
  ];
  // A minimal in-memory stand-in that behaves like the handful of Drizzle queries the admin
  // routes issue: list by table, insert-returning, and update-returning.
  const sqlToState: Record<string, string> = {
    provider_connections: 'connections',
    provider_models: 'models',
    api_clients: 'clients',
    admin_alerts: 'alerts',
    tasks: 'tasks',
    api_requests: 'requests',
    usage_records: 'usage',
    task_events: 'events',
    audit_logs: 'audit',
    task_attempts: 'attempts',
    task_checkpoints: 'checkpoints',
  };
  const resolveKey = (table: unknown): string => {
    const name = (table as { [key: symbol]: unknown })?.[Symbol.for('drizzle:Name')];
    if (typeof name === 'string' && sqlToState[name]) return sqlToState[name]!;
    return 'tasks';
  };
  return {
    createDatabase: () => ({
      select: () => {
        const chain = {
          from: (table: unknown) => {
            chain.table = resolveKey(table);
            return chain;
          },
          table: 'tasks',
          where: () => chain,
          orderBy: () => chain,
          groupBy: () => chain,
          limit: () => chain,
          innerJoin: () => chain,
          then: (resolve: (value: unknown[]) => void) => resolve(mocks.state[chain.table as keyof typeof mocks.state] ?? []),
        };
        return chain;
      },
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown> | Record<string, unknown>[]) => {
          const key = resolveKey(table);
          const rows = (Array.isArray(values) ? values : [values]).map((row) => ({
            createdAt: new Date(),
            updatedAt: new Date(),
            ...row,
          }));
          mocks.state[key as keyof typeof mocks.state]?.push(...rows);
          return {
            returning: () => Promise.resolve(rows),
            onConflictDoNothing: () => ({ returning: () => Promise.resolve(rows) }),
            then: (resolve: (value: unknown) => void) => resolve(undefined),
          };
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: () => Promise.resolve([{ ...values, id: `${resolveKey(table)}-updated` }]),
            then: (resolve: (value: unknown) => void) => resolve(undefined),
          }),
        }),
      }),
    }),
  };
});

import { createAdminSession } from '../src/auth/admin-session.js';
import { createApp } from '../src/app.js';

const app = createApp();
const environment = {
  DATABASE_URL: 'postgresql://test.invalid/studio',
  ADMIN_SESSION_SECRET: 'a-long-test-session-secret',
  ADMIN_PASSWORD: 'correct horse battery staple',
  CREDENTIAL_ENCRYPTION_KEY: 'a1'.repeat(32),
  RESEND_API_KEY: 're_test_key',
};

async function sessionCookie() {
  const session = await createAdminSession(environment.ADMIN_SESSION_SECRET);
  return `vstudio_admin=${session}`;
}

function request(path: string, init: RequestInit & { cookie?: string } = {}) {
  const { cookie, ...rest } = init;
  return app.fetch(new Request(`http://localhost${path}`, {
    ...rest,
    headers: {
      ...(rest.body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...rest.headers,
    },
  }), environment);
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(mocks.state) as (keyof typeof mocks.state)[]) mocks.state[key] = [];
  mocks.complete.mockResolvedValue({
    id: 'completion-test',
    model: 'gemini-2.5-flash',
    content: 'OK',
    finishReason: 'stop',
    usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
  });
  mocks.alert.mockResolvedValue({ sent: true, deduplicated: false, channel: 'resend', recipientEmail: 'hillarymmaka@gmail.com' });
});

describe('admin authentication guards', () => {
  it('rejects unauthenticated admin reads', async () => {
    const response = await request('/admin/summary');
    expect(response.status).toBe(401);
    expect((await response.json() as { error: { code: string } }).error.code).toBe('admin_auth_required');
  });

  it('blocks cross-origin mutations even with a valid session', async () => {
    const response = await request('/admin/clients', {
      method: 'POST',
      cookie: await sessionCookie(),
      headers: { origin: 'https://evil.example' },
      body: JSON.stringify({ name: 'Attacker', unlimited: true }),
    });

    expect(response.status).toBe(403);
    expect((await response.json() as { error: { code: string } }).error.code).toBe('csrf_origin_mismatch');
  });

  it('rate limits repeated failed sign-in attempts', async () => {
    const headers = { 'cf-connecting-ip': '203.0.113.77' };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await request('/admin/login', {
        method: 'POST',
        headers,
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      expect(response.status).toBe(401);
    }
    const blocked = await request('/admin/login', {
      method: 'POST',
      headers,
      body: JSON.stringify({ password: environment.ADMIN_PASSWORD }),
    });
    expect(blocked.status).toBe(429);
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe('login_rate_limited');
  });

  it('accepts the configured password', async () => {
    const response = await request('/admin/login', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '198.51.100.4' },
      body: JSON.stringify({ password: environment.ADMIN_PASSWORD }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('vstudio_admin=');
  });
});

describe('provider onboarding', () => {
  it('auto-tests a new provider on save and returns the result', async () => {
    const response = await request('/admin/providers', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({
        providerKey: 'gemini',
        name: 'Google Gemini',
        adapter: 'gemini',
        apiKey: 'AIza-test-key',
        freeTier: true,
        models: [{ modelId: 'gemini-2.5-flash' }],
      }),
    });

    expect(response.status).toBe(201);
    const body = await response.json() as {
      provider: { health: string; models: { modelId: string }[] };
      autoTest: { success: boolean; latencyMs: number };
    };
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(body.autoTest.success).toBe(true);
    expect(body.provider.health).toBe('healthy');
    expect(body.provider.models[0]?.modelId).toBe('gemini-2.5-flash');
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), 'admin', 'provider.created', 'provider', expect.any(String), expect.anything());
  });

  it('marks a provider unhealthy when the automatic onboarding test fails', async () => {
    mocks.complete.mockRejectedValueOnce(new Error('Invalid API key'));
    const response = await request('/admin/providers', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({
        providerKey: 'groq',
        name: 'Groq',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: 'gsk-bad-key',
        freeTier: true,
        models: [{ modelId: 'llama-3.3-70b-versatile' }],
      }),
    });

    expect(response.status).toBe(201);
    const body = await response.json() as { provider: { health: string }; autoTest: { success: boolean; message: string } };
    expect(body.autoTest.success).toBe(false);
    expect(body.provider.health).toBe('cooldown');
  });

  it('rejects an SSRF-style private base URL', async () => {
    const response = await request('/admin/providers', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({
        providerKey: 'internal',
        name: 'Internal',
        adapter: 'openai-compatible',
        baseUrl: 'https://169.254.169.254/v1',
        apiKey: 'key',
        freeTier: true,
        models: [{ modelId: 'x' }],
      }),
    });

    expect(response.status).toBe(400);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it('auto-tests a rotated key and reactivates the provider immediately', async () => {
    const { encryptCredential } = await import('../src/auth/credential-vault.js');
    mocks.state.connections.push({
      id: 'provider-1',
      providerKey: 'gemini',
      name: 'Google Gemini',
      adapter: 'gemini',
      baseUrl: null,
      encryptedApiKey: await encryptCredential('AIza-old-key', environment.CREDENTIAL_ENCRYPTION_KEY),
      freeTier: true,
      enabled: true,
      health: 'invalid',
      cooldownUntil: null,
      lastTestedAt: null,
      lastError: 'Invalid or restricted API key',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mocks.state.models.push({
      id: 'model-1',
      connectionId: 'provider-1',
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      capabilities: ['chat'],
      enabled: true,
      priority: 10,
      health: 'invalid',
      statusMessage: 'Invalid or restricted API key',
      lastError: 'Invalid or restricted API key',
      failureCount: 3,
      lastLatencyMs: null,
      lastSuccessAt: null,
      cooldownUntil: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const response = await request('/admin/providers/provider-1/credential', {
      method: 'PATCH',
      cookie: await sessionCookie(),
      body: JSON.stringify({ apiKey: 'AIza-new-key' }),
    });

    expect(response.status).toBe(200);
    const body = await response.json() as { apiKeyConfigured: boolean; autoTest: { success: boolean } };
    expect(body.apiKeyConfigured).toBe(true);
    expect(body.autoTest.success).toBe(true);
    expect(mocks.complete).toHaveBeenCalledOnce();
  });

  it('reports a missing provider instead of rotating a phantom connection', async () => {
    const response = await request('/admin/providers/does-not-exist/credential', {
      method: 'PATCH',
      cookie: await sessionCookie(),
      body: JSON.stringify({ apiKey: 'AIza-new-key' }),
    });
    expect(response.status).toBe(404);
  });
});

describe('personal router client limits', () => {
  it('creates Fire Counsel with unlimited calls and zeroed caps', async () => {
    const response = await request('/admin/clients', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({ name: 'Fire Counsel', unlimited: false, requestsPerMinute: 5, dailyTokenLimit: 1000, monthlyTokenLimit: 5000 }),
    });

    expect(response.status).toBe(201);
    const body = await response.json() as { key: string; client: { unlimited: boolean; requestsPerMinute: number; dailyTokenLimit: number; monthlyTokenLimit: number } };
    expect(body.key).toMatch(/^vst_/u);
    expect(body.client.unlimited).toBe(true);
    expect(body.client.requestsPerMinute).toBe(0);
    expect(body.client.dailyTokenLimit).toBe(0);
    expect(body.client.monthlyTokenLimit).toBe(0);
  });

  it('defaults other personal projects to unlimited', async () => {
    const response = await request('/admin/clients', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({ name: 'Fire Counsel Website', unlimited: true }),
    });

    const body = await response.json() as { client: { unlimited: boolean } };
    expect(body.client.unlimited).toBe(true);
  });

  it('still allows an explicitly limited client when limits are requested', async () => {
    const response = await request('/admin/clients', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({ name: 'Shared demo', unlimited: false, requestsPerMinute: 20, dailyTokenLimit: 5000, monthlyTokenLimit: 40000 }),
    });

    const body = await response.json() as { client: { unlimited: boolean; requestsPerMinute: number; dailyTokenLimit: number } };
    expect(body.client.unlimited).toBe(false);
    expect(body.client.requestsPerMinute).toBe(20);
    expect(body.client.dailyTokenLimit).toBe(5000);
  });

  it('never returns the stored key hash', async () => {
    const response = await request('/admin/clients', {
      method: 'POST',
      cookie: await sessionCookie(),
      body: JSON.stringify({ name: 'Fire Counsel' }),
    });
    const body = await response.json() as { client: Record<string, unknown> };
    expect(body.client.keyHash).toBeUndefined();
  });
});

describe('settings and alerting', () => {
  it('exposes the alert recipient and the 30s model timeout', async () => {
    const response = await request('/admin/settings', { cookie: await sessionCookie() });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      adminAlertEmail: string;
      modelTimeoutSeconds: number;
      configured: Record<string, boolean>;
    };
    expect(body.adminAlertEmail).toBe('hillarymmaka@gmail.com');
    expect(body.modelTimeoutSeconds).toBe(30);
    expect(body.configured.emailAlerts).toBe(true);
    expect(body.configured.encryptionKey).toBe(true);
  });

  it('sends a test alert on demand', async () => {
    const response = await request('/admin/alerts/test', { method: 'POST', cookie: await sessionCookie() });
    expect(response.status).toBe(200);
    const body = await response.json() as { sent: boolean; channel: string };
    expect(body.sent).toBe(true);
    expect(body.channel).toBe('resend');
    expect(mocks.alert).toHaveBeenCalledOnce();
    const options = mocks.alert.mock.calls[0]?.[2] as { force: boolean; models: { health: string }[] };
    expect(options.force).toBe(true);
    expect(options.models[0]?.health).toBe('out_of_tokens');
  });

  it('lists recorded alerts for the dashboard', async () => {
    mocks.state.alerts.push({
      id: 'alert-1',
      alertKey: 'pool_exhausted:auto',
      recipientEmail: 'hillarymmaka@gmail.com',
      subject: '[Victorious AI Studio] Out of tokens',
      body: 'body',
      channel: 'resend',
      status: 'sent',
      error: null,
      createdAt: new Date(),
    });

    const response = await request('/admin/alerts', { cookie: await sessionCookie() });
    const body = await response.json() as { alerts: { id: string }[] };
    expect(body.alerts.some((alert) => alert.id === 'alert-1')).toBe(true);
  });
});

describe('health endpoint', () => {
  it('reports the personal-unlimited router mode without secrets', async () => {
    const response = await app.fetch(new Request('http://localhost/health'), environment);
    const body = await response.json() as { mode: string; configured: Record<string, unknown> };
    expect(body.mode).toBe('personal-unlimited-router');
    expect(body.configured.alertRecipient).toBe('hillarymmaka@gmail.com');
    expect(body.configured.emailAlerts).toBe(true);
    expect(JSON.stringify(body)).not.toContain(environment.ADMIN_PASSWORD);
  });
});
