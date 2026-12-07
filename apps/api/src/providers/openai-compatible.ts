import type { ProviderAdapter, ProviderCompletion, ProviderConnectionConfig, CompletionRequest } from './types.js';
import { ProviderError } from './types.js';

function endpointFor(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/u, '');
  return /\/chat\/completions$/iu.test(root) ? root : `${root}/chat/completions`;
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 3600);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, Math.min(Math.ceil((date - Date.now()) / 1000), 3600));
  return null;
}

function errorMessage(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === 'string') return error.slice(0, 400);
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string') return message.slice(0, 400);
    }
    const message = (payload as { message?: unknown }).message;
    if (typeof message === 'string') return message.slice(0, 400);
  }
  return 'Provider returned an unsuccessful response.';
}

function getContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join('');
  }
  return '';
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  async complete(connection: ProviderConnectionConfig, request: CompletionRequest): Promise<ProviderCompletion> {
    if (!connection.baseUrl) throw new ProviderError('This provider connection has no base URL.', 400, null, false);
    const timeout = request.timeoutMs ?? 45_000;
    let response: Response;
    try {
      response = await fetch(endpointFor(connection.baseUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          model: request.model,
          messages: request.messages,
          temperature: request.temperature,
          max_tokens: request.maxTokens,
          stream: false,
        }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ProviderError('Provider request timed out.', null, null, true);
      }
      throw new ProviderError('Unable to reach the provider endpoint.', null, null, true);
    }

    const rawBody = await response.text();
    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = { message: rawBody.slice(0, 300) };
    }
    if (!response.ok) {
      const refusal = [400, 403].includes(response.status) && /safety|policy|content filter|blocked/iu.test(errorMessage(body));
      throw new ProviderError(
        errorMessage(body),
        response.status,
        parseRetryAfter(response.headers.get('retry-after')),
        response.status === 429 || response.status >= 500 || response.status === 408,
        refusal,
      );
    }

    const root = body as {
      id?: unknown;
      model?: unknown;
      choices?: Array<{ message?: { content?: unknown; refusal?: unknown }; finish_reason?: unknown }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
    };
    const choice = root.choices?.[0];
    if (!choice) throw new ProviderError('Provider response did not contain a completion.', 502, null, true);
    const content = getContent(choice.message?.content);
    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
    if (!content && typeof choice.message?.refusal !== 'string') {
      throw new ProviderError('Provider returned an empty completion.', 502, null, true);
    }
    const promptTokens = Number(root.usage?.prompt_tokens ?? 0) || 0;
    const completionTokens = Number(root.usage?.completion_tokens ?? 0) || 0;

    return {
      id: typeof root.id === 'string' ? root.id : `completion_${crypto.randomUUID()}`,
      model: typeof root.model === 'string' ? root.model : request.model,
      content: content || String(choice.message?.refusal ?? ''),
      finishReason,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: Number(root.usage?.total_tokens ?? promptTokens + completionTokens) || 0,
      },
    };
  }
}
