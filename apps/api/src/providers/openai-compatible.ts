import type { ProviderAdapter, ProviderCompletion, ProviderConnectionConfig, CompletionRequest } from './types.js';
import { ProviderError } from './types.js';
import { describeFetchFailure, fetchWithRetry, normaliseBaseUrl, sanitiseApiKey } from './transport.js';

function endpointFor(baseUrl: string | null): string {
  const root = normaliseBaseUrl(baseUrl);
  return /\/chat\/completions$/iu.test(root) ? root : `${root}/chat/completions`;
}

export function parseRetryAfter(value: string | null): number | null {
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
      const code = (error as { code?: unknown }).code;
      const type = (error as { type?: unknown }).type;
      const message = (error as { message?: unknown }).message;
      const prefix = [code, type].filter((item): item is string => typeof item === 'string' && item.length > 0).join(' ');
      if (typeof message === 'string') {
        return `${prefix ? `${prefix}: ` : ''}${message}`.slice(0, 400);
      }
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
    const endpoint = endpointFor(connection.baseUrl);
    if (!endpoint) throw new ProviderError('This provider connection has no base URL.', 400, null, false);
    if (!/^https?:\/\/\S+$/iu.test(endpoint)) {
      throw new ProviderError(`This provider's base URL is not a valid http(s) URL: ${endpoint.slice(0, 80)}`, 400, null, false);
    }
    const apiKey = sanitiseApiKey(connection.apiKey);
    if (!apiKey) throw new ProviderError('This provider connection has no usable API key.', 401, null, false, false, 'auth');
    const timeout = request.timeoutMs ?? 30_000;
    let response: Response;
    try {
      response = await fetchWithRetry(endpoint, {
        method: 'POST',
        // Never 'error': a single 301/302 from a provider edge (http->https,
        // CDN hop, trailing-slash rewrite) used to be reported as an unreachable
        // endpoint. Following redirects is the standard, forgiving behaviour.
        headers: {
          authorization: `Bearer ${apiKey}`,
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
        throw new ProviderError(`Model timed out after ${Math.round(timeout / 1000)}s without responding.`, 408, null, true, false, 'timeout');
      }
      // Keep the real cause visible: the dashboard badge and the task log are
      // the only debugging surface for a Worker, so masking it is a bug.
      throw new ProviderError(
        `Unable to reach the provider endpoint (${describeFetchFailure(error)}).`,
        null,
        null,
        true,
      );
    }

    const rawBody = await response.text();
    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = { message: rawBody.slice(0, 300) };
    }
    if (!response.ok) {
      const msg = errorMessage(body);
      const refusal = [400, 403].includes(response.status) && /safety|content[_\s-]*filter|content[_\s-]*policy|moderation/iu.test(msg);
      throw new ProviderError(
        msg,
        response.status,
        parseRetryAfter(response.headers.get('retry-after')),
        !refusal,
        refusal,
      );
    }

    const root = body as {
      id?: unknown;
      model?: unknown;
      choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown; refusal?: unknown }; finish_reason?: unknown }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
    };
    const choice = root.choices?.[0];
    if (!choice) throw new ProviderError('Provider response did not contain a completion.', 502, null, true);
    const content = getContent(choice.message?.content);
    const refusalText = typeof choice.message?.refusal === 'string' ? choice.message.refusal : '';
    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
    if (finishReason === 'content_filter' && !content) {
      throw new ProviderError(refusalText || 'Blocked by upstream safety filter.', 403, null, false, true, 'safety_refusal');
    }
    if (!content && !refusalText) {
      throw new ProviderError('Provider returned an empty completion.', 502, null, true);
    }
    const promptTokens = Number(root.usage?.prompt_tokens ?? 0) || 0;
    const completionTokens = Number(root.usage?.completion_tokens ?? 0) || 0;

    return {
      id: typeof root.id === 'string' ? root.id : `completion_${crypto.randomUUID()}`,
      model: typeof root.model === 'string' ? root.model : request.model,
      content: content || refusalText,
      finishReason,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: Number(root.usage?.total_tokens ?? promptTokens + completionTokens) || 0,
      },
    };
  }
}
