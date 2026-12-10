import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiAdapter } from '../src/providers/gemini.js';
import { OpenAICompatibleAdapter, parseRetryAfter } from '../src/providers/openai-compatible.js';
import { classifyProviderFailure, describeModelIssue, ProviderError } from '../src/providers/types.js';

const openaiConnection = {
  id: 'provider-openrouter',
  providerKey: 'openrouter',
  adapter: 'openai-compatible' as const,
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKey: 'test-provider-key',
};

const geminiConnection = {
  id: 'provider-gemini',
  providerKey: 'gemini',
  adapter: 'gemini' as const,
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  apiKey: 'test-gemini-key',
};

const messages = [{ role: 'user' as const, content: 'Hello there' }];

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function stubFetch(implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(implementation);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function timeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('failure classification', () => {
  it('maps HTTP status and provider wording to a diagnostic category', () => {
    expect(classifyProviderFailure(429, 'Too many requests')).toBe('rate_limit');
    expect(classifyProviderFailure(402, 'Insufficient credits')).toBe('out_of_tokens');
    expect(classifyProviderFailure(401, 'Invalid API key')).toBe('auth');
    expect(classifyProviderFailure(403, 'invalid_api_key: nope')).toBe('auth');
    expect(classifyProviderFailure(404, 'The model does not exist')).toBe('model_unavailable');
    expect(classifyProviderFailure(503, 'upstream exploded')).toBe('upstream_error');
    expect(classifyProviderFailure(200, 'RESOURCE_EXHAUSTED: quota exceeded')).toBe('out_of_tokens');
    expect(classifyProviderFailure(200, 'rate limit reached for free models')).toBe('rate_limit');
    expect(classifyProviderFailure(400, 'Blocked by content filter', true)).toBe('safety_refusal');
    expect(classifyProviderFailure(null, 'Model timed out after 30s without responding.')).toBe('timeout');
  });

  it('describes each issue with the badge text shown next to the model', () => {
    expect(describeModelIssue('out_of_tokens').badge).toBe('Out of tokens / quota reached');
    expect(describeModelIssue('rate_limit').health).toBe('rate_limited');
    expect(describeModelIssue('timeout').badge).toContain('Stuck / not responding');
    expect(describeModelIssue('auth').health).toBe('invalid');
    expect(describeModelIssue('safety_refusal').health).toBe('healthy');
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfter('42')).toBe(42);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('not-a-date')).toBeNull();
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThanOrEqual(4);
  });
});

describe('OpenAI-compatible adapter', () => {
  const adapter = new OpenAICompatibleAdapter();

  it('returns content and token usage on success', async () => {
    const fetchMock = stubFetch(async () => jsonResponse(200, {
      id: 'gen-1',
      model: 'openrouter/free',
      choices: [{ message: { content: 'Hi there.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    }));

    await expect(adapter.complete(openaiConnection, { model: 'openrouter/free', messages, maxTokens: 128 }))
      .resolves.toMatchObject({ content: 'Hi there.', finishReason: 'stop', usage: { totalTokens: 11 } });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
    // redirects must be followed: 'error' turned a 301 from a provider edge
    // into a bogus "unreachable endpoint" failure for every model.
    expect((init as RequestInit).redirect).toBeUndefined();
    expect((init as RequestInit).method).toBe('POST');
  });

  it('classifies HTTP 429 as a rate limit and keeps the Retry-After hint', async () => {
    stubFetch(async () => jsonResponse(429, { error: { message: 'Rate limit exceeded' } }, { 'retry-after': '17' }));

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).category).toBe('rate_limit');
    expect((failure as ProviderError).retryAfterSeconds).toBe(17);
    expect((failure as ProviderError).retryable).toBe(true);
  });

  it('classifies HTTP 401 as an invalid key so the router can quarantine the connection', async () => {
    stubFetch(async () => jsonResponse(401, { error: { code: 'invalid_api_key', message: 'No auth credentials found' } }));

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('auth');
    expect((failure as ProviderError).status).toBe(401);
  });

  it('classifies HTTP 402 as out of tokens', async () => {
    stubFetch(async () => jsonResponse(402, { error: { message: 'Insufficient credits on this account' } }));

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('out_of_tokens');
  });

  it('converts an aborted request into a 30s timeout failure', async () => {
    stubFetch(async () => { throw timeoutError(); });

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages, timeoutMs: 30_000 })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('timeout');
    expect((failure as ProviderError).message).toContain('30s');
  });

  it('treats a content_filter finish reason as a safety refusal instead of a broken model', async () => {
    stubFetch(async () => jsonResponse(200, {
      choices: [{ message: { content: '', refusal: 'I cannot help with that.' }, finish_reason: 'content_filter' }],
    }));

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('safety_refusal');
    expect((failure as ProviderError).retryable).toBe(false);
  });

  it('reports a network failure without leaking the API key', async () => {
    stubFetch(async () => { throw new Error('getaddrinfo ENOTFOUND api.example.com'); });

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).status).toBeNull();
    expect((failure as ProviderError).message).not.toContain(openaiConnection.apiKey);
    // the underlying cause must survive into the badge / task log
    expect((failure as ProviderError).message).toContain('ENOTFOUND api.example.com');
  });

  it('surfaces the runtime cause instead of one opaque "unreachable" message', async () => {
    stubFetch(async () => { throw new TypeError('Invalid value'); });

    const failure = await adapter.complete(openaiConnection, { model: 'openrouter/free', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).message).toContain('Unable to reach the provider endpoint');
    expect((failure as ProviderError).message).toContain('TypeError: Invalid value');
  });

  it('strips control characters, zero-width characters and a pasted Bearer prefix from the key', async () => {
    const fetchMock = stubFetch(async () => jsonResponse(200, {
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }));

    await adapter.complete({ ...openaiConnection, apiKey: '  Bearer sk-test\r\n\u200B\u00A0 ' }, {
      model: 'openrouter/free',
      messages,
    });

    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk-test');
  });

  it('accepts a base URL typed without a scheme and without a trailing slash', async () => {
    const fetchMock = stubFetch(async () => jsonResponse(200, {
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }));

    await adapter.complete({ ...openaiConnection, baseUrl: 'api.groq.com/openai/v1/' }, {
      model: 'openai/gpt-oss-120b',
      messages,
    });

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.groq.com/openai/v1/chat/completions');
  });

  it('fails fast with an actionable message when the connection has no usable key', async () => {
    stubFetch(async () => jsonResponse(200, {}));

    const failure = await adapter.complete({ ...openaiConnection, apiKey: '  \r\n ' }, {
      model: 'openrouter/free',
      messages,
    }).catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('auth');
    expect((failure as ProviderError).message).toContain('no usable API key');
  });

  it('retries once when the transport drops the connection', async () => {
    let calls = 0;
    const fetchMock = stubFetch(async () => {
      calls += 1;
      if (calls === 1) throw new Error('Network connection lost');
      return jsonResponse(200, { choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }] });
    });

    await expect(adapter.complete(openaiConnection, { model: 'openrouter/free', messages }))
      .resolves.toMatchObject({ content: 'recovered' });
    expect(fetchMock.mock.calls).toHaveLength(2);
  });
});

describe('Gemini adapter', () => {
  const adapter = new GeminiAdapter();

  it('merges consecutive same-role turns and hoists system prompts into systemInstruction', async () => {
    const fetchMock = stubFetch(async () => jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: 'Answer.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4, totalTokenCount: 24 },
    }));

    await adapter.complete(geminiConnection, {
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
        { role: 'assistant', content: 'Reply' },
      ],
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/models/gemini-2.5-flash:generateContent');
    const payload = JSON.parse(String((init as RequestInit).body)) as {
      systemInstruction: { parts: { text: string }[] };
      contents: { role: string; parts: { text: string }[] }[];
    };
    expect(payload.systemInstruction.parts[0]!.text).toBe('You are terse.');
    expect(payload.contents.map((entry) => entry.role)).toEqual(['user', 'model']);
    expect(payload.contents[0]!.parts.map((part) => part.text)).toEqual(['First', 'Second']);
  });

  it('always sends at least one user turn for system-only prompts', async () => {
    const fetchMock = stubFetch(async () => jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: 'Ok.' }] }, finishReason: 'STOP' }],
    }));

    await adapter.complete(geminiConnection, {
      model: 'gemini-2.5-flash',
      messages: [{ role: 'system', content: 'Only a system prompt.' }],
    });

    const payload = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as {
      contents: { role: string }[];
    };
    expect(payload.contents).toHaveLength(1);
    expect(payload.contents[0]!.role).toBe('user');
  });

  it('treats promptFeedback.blockReason as a safety refusal', async () => {
    stubFetch(async () => jsonResponse(200, { promptFeedback: { blockReason: 'SAFETY' } }));

    const failure = await adapter.complete(geminiConnection, { model: 'gemini-2.5-flash', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('safety_refusal');
    expect((failure as ProviderError).safetyRefusal).toBe(true);
  });

  it('maps RESOURCE_EXHAUSTED quota errors to out of tokens', async () => {
    stubFetch(async () => jsonResponse(429, {
      error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for free tier' },
    }));

    const failure = await adapter.complete(geminiConnection, { model: 'gemini-2.5-flash', messages })
      .catch((error: unknown) => error);

    expect((failure as ProviderError).category).toBe('out_of_tokens');
  });

  it('maps MAX_TOKENS to a length finish reason so truncation is visible', async () => {
    stubFetch(async () => jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: 'Partial answer' }] }, finishReason: 'MAX_TOKENS' }],
    }));

    await expect(adapter.complete(geminiConnection, { model: 'gemini-2.5-flash', messages }))
      .resolves.toMatchObject({ content: 'Partial answer', finishReason: 'length' });
  });
});
