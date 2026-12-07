import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('admin session routes', () => {
  const app = createApp();
  const env = {
    ADMIN_PASSWORD: 'a-strong-test-password',
    ADMIN_SESSION_SECRET: 'a-long-test-session-secret',
    CREDENTIAL_ENCRYPTION_KEY: 'ab'.repeat(32),
  };

  it('protects admin settings and accepts a signed login cookie', async () => {
    const unauthenticated = await app.fetch(new Request('http://localhost/admin/settings'), env);
    expect(unauthenticated.status).toBe(401);

    const login = await app.fetch(new Request('http://localhost/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }), env);
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie');
    expect(cookie).toContain('vstudio_admin=');

    const sessionCookie = cookie?.split(';', 1)[0];
    const settings = await app.fetch(new Request('http://localhost/admin/settings', {
      headers: { cookie: sessionCookie ?? '' },
    }), env);
    expect(settings.status).toBe(200);
    await expect(settings.json()).resolves.toMatchObject({
      configured: { database: false, encryptionKey: true, sessionSecret: true },
    });
  });
});
