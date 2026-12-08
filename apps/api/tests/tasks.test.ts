import { describe, expect, it, vi } from 'vitest';
import { ProviderPoolError } from '../src/services/routing.js';
import { continueMessages, joinContinuation, runContinuationWithFallback } from '../src/services/tasks.js';

describe('checkpoint continuation helpers', () => {
  it('adds the completed assistant output before the continuation instruction', () => {
    const messages = continueMessages([{ role: 'user', content: 'Write a report.' }], 'First section.');
    expect(messages).toHaveLength(3);
    expect(messages[1]).toEqual({ role: 'assistant', content: 'First section.' });
    expect(messages[2].content).toContain('Do not repeat');
  });

  it('removes an exact handoff overlap instead of duplicating text', () => {
    expect(joinContinuation('A completed sentence. The next', 'The next part follows.'))
      .toBe('A completed sentence. The next part follows.');
  });

  it('separates adjacent words when a provider returns a clean continuation', () => {
    expect(joinContinuation('The quick brown', 'fox jumps.')).toBe('The quick brown fox jumps.');
  });

  it('strips a model that repeats the full checkpoint before continuing', () => {
    const checkpoint = 'A completed paragraph. '.repeat(80);
    expect(joinContinuation(checkpoint, `${checkpoint}The next paragraph.`))
      .toBe(`${checkpoint}The next paragraph.`);
  });

  it('retries a length continuation with previous routes enabled when no alternate is eligible', async () => {
    const excluded = new Set(['openrouter-connection']);
    const routedResult = { providerKey: 'openrouter', modelId: 'openrouter/free' };
    const route = vi.fn(async (skipConnectionIds: Set<string>) => {
      if (skipConnectionIds.has('openrouter-connection')) {
        throw new ProviderPoolError('No healthy, enabled free-tier model is currently eligible for this request.', 30, true);
      }
      return routedResult;
    });
    const onFallback = vi.fn();

    await expect(runContinuationWithFallback(route, excluded, onFallback)).resolves.toEqual({
      result: routedResult,
      usedFallback: true,
    });
    expect(route).toHaveBeenCalledTimes(2);
    expect(route.mock.calls[0]?.[0]).toEqual(excluded);
    expect(route.mock.calls[1]?.[0]).toEqual(new Set());
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it('does not reopen routes for non-provider-pool errors', async () => {
    const route = vi.fn(async (_skipConnectionIds: Set<string>) => {
      throw new Error('database unavailable');
    });
    await expect(runContinuationWithFallback(route, new Set(['connection-a'])))
      .rejects.toThrow('database unavailable');
    expect(route).toHaveBeenCalledOnce();
  });

  it('does not retry already-attempted alternates when they failed', async () => {
    const route = vi.fn(async (_skipConnectionIds: Set<string>) => {
      throw new ProviderPoolError('All eligible providers failed.');
    });
    await expect(runContinuationWithFallback(route, new Set(['connection-a'])))
      .rejects.toThrow('All eligible providers failed.');
    expect(route).toHaveBeenCalledOnce();
  });
});
