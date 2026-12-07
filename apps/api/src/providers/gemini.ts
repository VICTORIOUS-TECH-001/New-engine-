import type { ProviderAdapter, ProviderCompletion, ProviderConnectionConfig, CompletionRequest } from './types.js';
import { ProviderError } from './types.js';

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(Math.ceil(seconds), 3600) : null;
}

function readError(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const error = (payload as { error?: { message?: unknown } }).error;
    if (typeof error?.message === 'string') return error.message.slice(0, 400);
  }
  return 'Gemini returned an unsuccessful response.';
}

export class GeminiAdapter implements ProviderAdapter {
  async complete(connection: ProviderConnectionConfig, request: CompletionRequest): Promise<ProviderCompletion> {
    const base = (connection.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/u, '');
    const model = encodeURIComponent(request.model);
    const endpoint = `${base}/models/${model}:generateContent`;
    const systemText = request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
    const contents = request.messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'assistant' ? 'model' as const : 'user' as const,
        parts: [{ text: message.content }],
      }));

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': connection.apiKey,
        },
        body: JSON.stringify({
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          generationConfig: {
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
            ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }),
          },
        }),
        signal: AbortSignal.timeout(request.timeoutMs ?? 45_000),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ProviderError('Gemini request timed out.', null, null, true);
      }
      throw new ProviderError('Unable to reach the Gemini endpoint.', null, null, true);
    }

    const rawBody = await response.text();
    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = {};
    }
    if (!response.ok) {
      throw new ProviderError(
        readError(body),
        response.status,
        parseRetryAfter(response.headers.get('retry-after')),
        response.status === 429 || response.status >= 500 || response.status === 408,
        [400, 403].includes(response.status) && /safety|policy|blocked/iu.test(readError(body)),
      );
    }

    const root = body as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> }; finishReason?: unknown }>;
      usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; totalTokenCount?: unknown };
    };
    const candidate = root.candidates?.[0];
    if (!candidate) throw new ProviderError('Gemini response did not contain a completion.', 502, null, true);
    const text = candidate.content?.parts?.map((part) => typeof part.text === 'string' ? part.text : '').join('') ?? '';
    const rawFinish = typeof candidate.finishReason === 'string' ? candidate.finishReason : null;
    const finishReason = rawFinish === 'MAX_TOKENS' ? 'length' : rawFinish === 'SAFETY' ? 'content_filter' : rawFinish?.toLowerCase() ?? null;
    const promptTokens = Number(root.usageMetadata?.promptTokenCount ?? 0) || 0;
    const completionTokens = Number(root.usageMetadata?.candidatesTokenCount ?? 0) || 0;

    return {
      id: `gemini_${crypto.randomUUID()}`,
      model: request.model,
      content: text,
      finishReason,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: Number(root.usageMetadata?.totalTokenCount ?? promptTokens + completionTokens) || 0,
      },
    };
  }
}
