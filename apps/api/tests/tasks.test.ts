import { describe, expect, it } from 'vitest';
import { continueMessages, joinContinuation } from '../src/services/tasks.js';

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
});
