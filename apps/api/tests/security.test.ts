import { describe, expect, it } from 'vitest';
import { decryptCredential, encryptCredential } from '../src/auth/credential-vault.js';
import { createAdminSession, verifyAdminSession } from '../src/auth/admin-session.js';
import { validateProviderBaseUrl } from '../src/utils/provider-url.js';

describe('credential vault', () => {
  const key = 'a2'.repeat(32);

  it('round-trips an AES-256-GCM encrypted provider key', async () => {
    const stored = await encryptCredential('secret-provider-key', key);
    expect(stored).not.toContain('secret-provider-key');
    expect(stored.split('.')).toHaveLength(3);
    await expect(decryptCredential(stored, key)).resolves.toBe('secret-provider-key');
  });

  it('rejects a tampered credential envelope', async () => {
    const stored = await encryptCredential('secret-provider-key', key);
    const [version, nonce, ciphertext] = stored.split('.');
    const replacement = `${ciphertext.slice(0, -1)}${ciphertext.endsWith('A') ? 'B' : 'A'}`;
    await expect(decryptCredential(`${version}.${nonce}.${replacement}`, key)).rejects.toThrow();
  });
});

describe('admin session', () => {
  it('accepts a signed session and rejects a changed secret', async () => {
    const token = await createAdminSession('a-long-session-secret');
    await expect(verifyAdminSession(token, 'a-long-session-secret')).resolves.toBe(true);
    await expect(verifyAdminSession(token, 'a-different-session-secret')).resolves.toBe(false);
  });
});

describe('provider endpoint validation', () => {
  it('accepts HTTPS custom OpenAI-compatible endpoints', () => {
    expect(validateProviderBaseUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1');
  });

  it('rejects private or non-HTTPS endpoints', () => {
    expect(() => validateProviderBaseUrl('http://192.168.1.2/v1')).toThrow(/HTTPS/u);
    expect(() => validateProviderBaseUrl('https://127.0.0.1/v1')).toThrow(/private\/local/u);
  });
});
