import { GeminiAdapter } from './gemini.js';
import { OpenAICompatibleAdapter } from './openai-compatible.js';
import type { ProviderAdapter, ProviderAdapterKind } from './types.js';

const adapters: Record<ProviderAdapterKind, ProviderAdapter> = {
  'openai-compatible': new OpenAICompatibleAdapter(),
  gemini: new GeminiAdapter(),
};

export function getProviderAdapter(kind: string): ProviderAdapter {
  const adapter = adapters[kind as ProviderAdapterKind];
  if (!adapter) throw new Error(`Unsupported provider adapter: ${kind}`);
  return adapter;
}

export const availableAdapters: ProviderAdapterKind[] = ['openai-compatible', 'gemini'];
