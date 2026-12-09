import type { ChatMessage, ModelHealthStatus } from '../db/schema.js';

export type ProviderAdapterKind = 'openai-compatible' | 'gemini';

export type ProviderErrorCategory =
  | 'out_of_tokens'
  | 'rate_limit'
  | 'timeout'
  | 'auth'
  | 'safety_refusal'
  | 'model_unavailable'
  | 'upstream_error';

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ProviderCompletion {
  id: string;
  model: string;
  content: string;
  finishReason: string | null;
  usage: CompletionUsage;
}

export interface ProviderConnectionConfig {
  id: string;
  providerKey: string;
  adapter: ProviderAdapterKind;
  baseUrl: string | null;
  apiKey: string;
}

export interface ProviderAdapter {
  complete(connection: ProviderConnectionConfig, request: CompletionRequest): Promise<ProviderCompletion>;
}

export class ProviderError extends Error {
  public readonly category: ProviderErrorCategory;

  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryAfterSeconds: number | null = null,
    public readonly retryable = true,
    public readonly safetyRefusal = false,
    category?: ProviderErrorCategory,
  ) {
    super(message);
    this.name = 'ProviderError';
    this.category = category ?? classifyProviderFailure(status, message, safetyRefusal);
  }
}

export function classifyProviderFailure(
  status: number | null,
  message: string,
  safetyRefusal = false,
): ProviderErrorCategory {
  if (safetyRefusal) return 'safety_refusal';
  if (status === null || status === 408 || status === 504 || /timed?\s*out|stuck|not responding|deadline/iu.test(message)) {
    if (/timed?\s*out|stuck|not responding|deadline/iu.test(message) || status === 408 || status === 504) {
      return 'timeout';
    }
  }
  if (
    status === 402
    || /insufficient_quota|out of tokens|quota[_\s-]*exceeded|billing|credit balance|credits? exhausted|resource_exhausted|daily limit|token limit|budget exceeded|exceeded your current quota|free[_\s-]*models?[_\s-]*per[_\s-]*day/iu.test(message)
  ) {
    return 'out_of_tokens';
  }
  if (status === 429 || /rate[_\s-]*limit|too many requests|rpm|tpm|requests per minute/iu.test(message)) {
    return 'rate_limit';
  }
  if (
    status === 401
    || (status === 403 && /api[_\s-]*key|invalid[_\s-]*key|unauthorized|unauthenticated|credential|invalid authentication|permission_denied.*api key/iu.test(message))
  ) {
    return 'auth';
  }
  if (status === 404 || /model.*not found|deprecated|does not exist|unsupported model|unavailable model/iu.test(message)) {
    return 'model_unavailable';
  }
  return 'upstream_error';
}

export function describeModelIssue(category: ProviderErrorCategory, detail?: string): {
  health: ModelHealthStatus;
  badge: string;
} {
  switch (category) {
    case 'out_of_tokens':
      return { health: 'out_of_tokens', badge: 'Out of tokens / quota reached' };
    case 'rate_limit':
      return { health: 'rate_limited', badge: 'Rate limited — cooling down' };
    case 'timeout':
      return { health: 'timeout', badge: 'Stuck / not responding (timed out)' };
    case 'auth':
      return { health: 'invalid', badge: 'Invalid or restricted API key' };
    case 'model_unavailable':
      return { health: 'error', badge: detail ? `Model unavailable: ${detail.slice(0, 80)}` : 'Model unavailable' };
    case 'safety_refusal':
      return { health: 'healthy', badge: 'Healthy' };
    default:
      return { health: 'error', badge: detail ? `Provider error: ${detail.slice(0, 80)}` : 'Provider error' };
  }
}

export interface AttemptedRouteSummary {
  providerKey: string;
  providerName: string;
  modelId: string;
  status: 'failed' | 'success';
  category?: ProviderErrorCategory;
  reason?: string;
  latencyMs: number;
}

export interface RoutedCompletion {
  connectionId: string;
  providerKey: string;
  providerName: string;
  modelId: string;
  completion: ProviderCompletion;
  latencyMs: number;
  fallbackCount: number;
  attemptedRoutes: AttemptedRouteSummary[];
}
