import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  event: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/services/events.js', () => ({
  logEvent: mocks.event,
}));

import { notifyAdminAllModelsExhausted } from '../src/services/alerts.js';

const models = [
  {
    providerName: 'Google Gemini',
    providerKey: 'gemini',
    modelId: 'gemini-2.5-flash',
    health: 'out_of_tokens',
    statusMessage: 'Out of tokens / quota reached',
  },
  {
    providerName: 'Groq',
    providerKey: 'groq',
    modelId: 'llama-3.3-70b-versatile',
    health: 'rate_limited',
    statusMessage: 'Rate limited (60s cooldown)',
  },
];

function createFakeDb(recentAlerts: unknown[] = []) {
  const inserted: Record<string, unknown>[] = [];
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(recentAlerts),
  };
  const db = {
    select: () => chain,
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserted.push(values);
        return Promise.resolve();
      },
    }),
  };
  return { db: db as never, inserted };
}

function stubFetch(response: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.event.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('admin exhaustion alerts', () => {
  it('emails hillarymmaka@gmail.com through Resend by default and records the alert', async () => {
    const fetchMock = stubFetch(async () => new Response('{"id":"email_1"}', { status: 200 }));
    const { db, inserted } = createFakeDb([]);

    const result = await notifyAdminAllModelsExhausted(db, { RESEND_API_KEY: 're_test_key' }, {
      requestedModel: 'auto',
      models,
    });

    expect(result).toMatchObject({ sent: true, deduplicated: false, channel: 'resend', recipientEmail: 'hillarymmaka@gmail.com' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://api.resend.com/emails');
    const body = JSON.parse(String((init as RequestInit).body)) as {
      to: string[];
      subject: string;
      text: string;
      from: string;
    };
    expect(body.to).toEqual(['hillarymmaka@gmail.com']);
    expect(body.subject).toContain('Out of tokens');
    expect(body.text).toContain('Google Gemini');
    expect(body.text).toContain('Out of tokens / quota reached');
    expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer re_test_key' });

    expect(inserted[0]).toMatchObject({
      recipientEmail: 'hillarymmaka@gmail.com',
      channel: 'resend',
      status: 'sent',
    });
  });

  it('marks the alert as delivered even when the out-of-tokens breakdown is partial', async () => {
    stubFetch(async () => new Response('{}', { status: 200 }));
    const { db } = createFakeDb([]);

    const result = await notifyAdminAllModelsExhausted(db, { RESEND_API_KEY: 're_test_key' }, {
      requestedModel: 'gemini/gemini-2.5-flash',
      models: [models[0]!],
    });

    expect(result.sent).toBe(true);
  });

  it('deduplicates repeat alerts for the same key inside the 30 minute window', async () => {
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }));
    const { db, inserted } = createFakeDb([{ id: 'alert-recent' }]);

    const result = await notifyAdminAllModelsExhausted(db, { RESEND_API_KEY: 're_test_key' }, {
      requestedModel: 'auto',
      models,
    });

    expect(result).toMatchObject({ sent: false, deduplicated: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it('falls back to Brevo when Resend rejects the message', async () => {
    const fetchMock = stubFetch(async (input: RequestInfo | URL) => {
      if (String(input).includes('resend')) return new Response('{"message":"domain not verified"}', { status: 403 });
      return new Response('{"messageId":"brevo_1"}', { status: 201 });
    });
    const { db, inserted } = createFakeDb([]);

    const result = await notifyAdminAllModelsExhausted(db, {
      RESEND_API_KEY: 're_test_key',
      BREVO_API_KEY: 'xkeysib-test',
      BREVO_SENDER_EMAIL: 'alerts@example.com',
    }, { requestedModel: 'auto', models });

    expect(result).toMatchObject({ sent: true, channel: 'brevo' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, brevoInit] = fetchMock.mock.calls[1]!;
    expect((brevoInit as RequestInit).headers).toMatchObject({ 'api-key': 'xkeysib-test' });
    expect(inserted[0]).toMatchObject({ channel: 'brevo', status: 'sent' });
  });

  it('posts to a generic webhook when no email provider is configured', async () => {
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }));
    const { db } = createFakeDb([]);

    const result = await notifyAdminAllModelsExhausted(db, { ALERT_WEBHOOK_URL: 'https://hooks.example.com/router' }, {
      requestedModel: 'auto',
      models,
    });

    expect(result).toMatchObject({ sent: true, channel: 'webhook' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://hooks.example.com/router');
    const body = JSON.parse(String((init as RequestInit).body)) as { event: string; models: unknown[]; recipientEmail: string };
    expect(body.event).toBe('router.all_models_exhausted');
    expect(body.models).toHaveLength(2);
    expect(body.recipientEmail).toBe('hillarymmaka@gmail.com');
  });

  it('records an unconfigured alert instead of failing when no email channel is set up', async () => {
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }));
    const { db, inserted } = createFakeDb([]);

    const result = await notifyAdminAllModelsExhausted(db, {}, { requestedModel: 'auto', models });

    expect(result).toMatchObject({ sent: false, deduplicated: false, channel: 'logged_only' });
    expect(result.error).toContain('RESEND_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(inserted[0]).toMatchObject({ channel: 'logged_only', status: 'unconfigured' });
  });

  it('never throws when the database write fails, so routing is not blocked', async () => {
    stubFetch(async () => new Response('{}', { status: 200 }));
    const db = {
      select: () => { throw new Error('admin_alerts table missing'); },
      insert: () => { throw new Error('admin_alerts table missing'); },
    } as never;

    await expect(notifyAdminAllModelsExhausted(db, { RESEND_API_KEY: 're_test_key' }, { requestedModel: 'auto', models }))
      .resolves.toMatchObject({ sent: true });
  });

  it('honours a custom ADMIN_ALERT_EMAIL recipient', async () => {
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }));
    const { db } = createFakeDb([]);

    await notifyAdminAllModelsExhausted(db, {
      RESEND_API_KEY: 're_test_key',
      ADMIN_ALERT_EMAIL: 'oncall@example.com',
    }, { requestedModel: 'auto', models });

    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as { to: string[] };
    expect(body.to).toEqual(['oncall@example.com']);
  });
});
