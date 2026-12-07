import type { ChatMessage } from '../db/schema.js';

export type ProviderAdapterKind = 'openai-compatible' | 'gemini';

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
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryAfterSeconds: number | null = null,
    public readonly retryable = true,
    public readonly safetyRefusal = false,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface RoutedCompletion {
  connectionId: string;
  providerKey: string;
  providerName: string;
  modelId: string;
  completion: ProviderCompletion;
  latencyMs: number;
}
