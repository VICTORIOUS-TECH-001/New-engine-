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
    const replacement = `${ciphertext.startsWith('A') ? 'B' : 'A'}${ciphertext.slice(1)}`;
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

describe('provider endpoint SSRF hardening', () => {
  it('rejects IPv4-mapped IPv6 loopback in both notations', () => {
    expect(() => validateProviderBaseUrl('https://[::ffff:127.0.0.1]/v1')).toThrow(/private\/local/u);
    expect(() => validateProviderBaseUrl('https://[::ffff:7f00:1]/v1')).toThrow(/private\/local/u);
  });

  it('rejects CGNAT, benchmark, multicast and link-local ranges', () => {
    expect(() => validateProviderBaseUrl('https://100.64.12.9/v1')).toThrow(/private\/local/u);
    expect(() => validateProviderBaseUrl('https://198.18.4.2/v1')).toThrow(/private\/local/u);
    expect(() => validateProviderBaseUrl('https://224.0.0.1/v1')).toThrow(/private\/local/u);
    expect(() => validateProviderBaseUrl('https://169.254.169.254/latest/meta-data')).toThrow(/private\/local/u);
    expect(() => validateProviderBaseUrl('https://[fd00::1]/v1')).toThrow(/private\/local/u);
    expect(() => validateProviderBaseUrl('https://metadata.google.internal/v1')).toThrow(/private\/local/u);
  });

  it('rejects embedded credentials, query strings and fragments', () => {
    expect(() => validateProviderBaseUrl('https://user:pass@api.example.com/v1')).toThrow(/private\/local|credentials/u);
    expect(() => validateProviderBaseUrl('https://api.example.com/v1?key=leak')).toThrow(/private\/local|credentials/u);
    expect(() => validateProviderBaseUrl('https://api.example.com/v1#frag')).toThrow(/private\/local|credentials/u);
  });

  it('normalises trailing slashes on an accepted public endpoint', () => {
    expect(validateProviderBaseUrl('https://api.groq.com/openai/v1/')).toBe('https://api.groq.com/openai/v1');
  });

  it('allows a localhost HTTP endpoint only in explicit development mode', () => {
    expect(() => validateProviderBaseUrl('http://localhost:11434/v1', false, false)).toThrow(/HTTPS/u);
    expect(validateProviderBaseUrl('http://localhost:11434/v1', false, true)).toBe('http://localhost:11434/v1');
  });

  it('permits the Gemini default endpoint shorthand', () => {
    expect(validateProviderBaseUrl(null, true)).toBeNull();
    expect(() => validateProviderBaseUrl(null, false)).toThrow(/required/u);
  });
});
