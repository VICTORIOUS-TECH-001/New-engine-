import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const insertValues = vi.fn().mockResolvedValue(undefined);
  const updateWhere = vi.fn().mockResolvedValue(undefined);
  const updateSet = vi.fn(() => ({ where: updateWhere }));
  const database = {
    insert: vi.fn(() => ({ values: insertValues })),
    update: vi.fn(() => ({ set: updateSet })),
  };
  return {
    database,
    insertValues,
    updateWhere,
    runRoutedCompletion: vi.fn(),
  };
});

vi.mock('../src/db/client.js', () => ({
  createDatabase: vi.fn(() => mocks.database),
}));

vi.mock('../src/services/routing.js', () => ({
  ProviderPoolError: class ProviderPoolError extends Error {},
  runRoutedCompletion: mocks.runRoutedCompletion,
}));

import { createAdminSession } from '../src/auth/admin-session.js';
import { createApp } from '../src/app.js';

const app = createApp();
const environment = {
  DATABASE_URL: 'postgresql://test.invalid/studio',
  ADMIN_SESSION_SECRET: 'a-long-test-session-secret',
};
const routedCompletion = {
  connectionId: 'provider-openrouter',
  providerKey: 'openrouter',
  providerName: 'OpenRouter',
  modelId: 'openrouter/free',
  latencyMs: 42,
  completion: {
    id: 'completion-test',
    model: 'openrouter/free',
    content: 'Hello from the selected model.',
    finishReason: 'stop',
    usage: { promptTokens: 12, completionTokens: 7, totalTokens: 19 },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runRoutedCompletion.mockResolvedValue(routedCompletion);
});

describe('admin chat completion route', () => {
  it('requires the signed admin session and no client API key', async () => {
    const response = await app.fetch(new Request('http://localhost/admin/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Hello' }] }),
    }), environment);

    expect(response.status).toBe(401);
    expect(mocks.runRoutedCompletion).not.toHaveBeenCalled();
  });

  it('routes multi-turn messages and the selected model through the admin session', async () => {
    const session = await createAdminSession(environment.ADMIN_SESSION_SECRET);
    const messages = [
      { role: 'user', content: 'Remember the word: cedar.' },
      { role: 'assistant', content: 'I will remember cedar.' },
      { role: 'user', content: 'What word did I ask you to remember?' },
    ];
    const response = await app.fetch(new Request('http://localhost/admin/chat/completions', {
      method: 'POST',
      headers: {
        cookie: `vstudio_admin=${session}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'openrouter/openrouter/free', messages, max_tokens: 1024 }),
    }), environment);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      object: 'chat.completion',
      model: 'openrouter/free',
      provider: 'openrouter',
      choices: [{
        message: { role: 'assistant', content: 'Hello from the selected model.' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    });
    expect(mocks.runRoutedCompletion).toHaveBeenCalledWith(
      mocks.database,
      environment,
      expect.objectContaining({
        modelAlias: 'openrouter/openrouter/free',
        messages,
        maxTokens: 1024,
      }),
    );
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      route: '/admin/chat/completions',
      status: 'pending',
    }));
    expect(mocks.updateWhere).toHaveBeenCalledOnce();
  });
});
