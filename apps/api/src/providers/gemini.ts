import type { ProviderAdapter, ProviderCompletion, ProviderConnectionConfig, CompletionRequest } from './types.js';
import { parseRetryAfter } from './openai-compatible.js';
import { describeFetchFailure, fetchWithRetry, normaliseBaseUrl, sanitiseApiKey } from './transport.js';
import { ProviderError } from './types.js';

function readError(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const error = (payload as { error?: { status?: unknown; code?: unknown; message?: unknown } }).error;
    if (error && typeof error === 'object') {
      const status = typeof error.status === 'string' ? error.status : '';
      const message = typeof error.message === 'string' ? error.message : '';
      const combined = [status, message].filter(Boolean).join(': ');
      if (combined) return combined.slice(0, 400);
    }
  }
  return 'Gemini returned an unsuccessful response.';
}

function buildGeminiContents(messages: CompletionRequest['messages']): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  const nonSystem = messages.filter((message) => message.role !== 'system');
  if (nonSystem.length === 0) {
    // Gemini requires at least one user content entry even when only system prompts were passed.
    return [{ role: 'user', parts: [{ text: 'Please follow the system instructions.' }] }];
  }
  const merged: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const message of nonSystem) {
    const role: 'user' | 'model' = message.role === 'assistant' ? 'model' : 'user';
    const last = merged.at(-1);
    if (last && last.role === role) {
      last.parts.push({ text: message.content });
    } else {
      merged.push({ role, parts: [{ text: message.content }] });
    }
  }
  if (merged[0]?.role === 'model') {
    merged.unshift({ role: 'user', parts: [{ text: 'Continue.' }] });
  }
  return merged;
}

export class GeminiAdapter implements ProviderAdapter {
  async complete(connection: ProviderConnectionConfig, request: CompletionRequest): Promise<ProviderCompletion> {
    const base = normaliseBaseUrl(connection.baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
    const model = encodeURIComponent(request.model);
    const endpoint = `${base}/models/${model}:generateContent`;
    const systemText = request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
    const contents = buildGeminiContents(request.messages);
    const timeout = request.timeoutMs ?? 30_000;

    let response: Response;
    try {
      response = await fetchWithRetry(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': sanitiseApiKey(connection.apiKey),
        },
        body: JSON.stringify({
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          generationConfig: {
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
            ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }),
          },
        }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ProviderError(`Gemini model timed out after ${Math.round(timeout / 1000)}s without responding.`, 408, null, true, false, 'timeout');
      }
      throw new ProviderError(`Unable to reach the Gemini endpoint (${describeFetchFailure(error)}).`, null, null, true);
    }

    const rawBody = await response.text();
    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = {};
    }
    if (!response.ok) {
      const msg = readError(body);
      const refusal = [400, 403].includes(response.status) && /safety|content[_\s-]*policy|prohibited/iu.test(msg);
      throw new ProviderError(
        msg,
        response.status,
        parseRetryAfter(response.headers.get('retry-after')),
        !refusal,
        refusal,
      );
    }

    const root = body as {
      promptFeedback?: { blockReason?: unknown };
      candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> }; finishReason?: unknown }>;
      usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; totalTokenCount?: unknown };
    };
    if (typeof root.promptFeedback?.blockReason === 'string' && root.promptFeedback.blockReason.length > 0) {
      throw new ProviderError(
        `Gemini safety block (${root.promptFeedback.blockReason}).`,
        403,
        null,
        false,
        true,
        'safety_refusal',
      );
    }
    const candidate = root.candidates?.[0];
    if (!candidate) throw new ProviderError('Gemini response did not contain a completion.', 502, null, true);
    const text = candidate.content?.parts?.map((part) => (typeof part.text === 'string' ? part.text : '')).join('') ?? '';
    const rawFinish = typeof candidate.finishReason === 'string' ? candidate.finishReason : null;
    if ((rawFinish === 'SAFETY' || rawFinish === 'PROHIBITED_CONTENT' || rawFinish === 'BLOCKLIST') && !text) {
      throw new ProviderError(`Gemini refused the prompt (${rawFinish}).`, 403, null, false, true, 'safety_refusal');
    }
    if (!text) {
      throw new ProviderError('Gemini returned an empty completion.', 502, null, true);
    }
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
