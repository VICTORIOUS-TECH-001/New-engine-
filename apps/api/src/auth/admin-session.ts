import { fromBase64Url, toArrayBuffer, toBase64Url } from '../utils/id.js';

const encoder = new TextEncoder();
const SESSION_SECONDS = 60 * 60 * 8;

function getHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', toArrayBuffer(encoder.encode(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function createAdminSession(secret: string): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = toBase64Url(encoder.encode(JSON.stringify({ role: 'admin', exp: expiresAt })));
  const signature = await crypto.subtle.sign('HMAC', await getHmacKey(secret), toArrayBuffer(encoder.encode(payload)));
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function verifyAdminSession(token: string | undefined, secret: string | undefined): Promise<boolean> {
  if (!token || !secret || token.length > 2048) return false;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return false;
  try {
    const ok = await crypto.subtle.verify(
      'HMAC',
      await getHmacKey(secret),
      toArrayBuffer(fromBase64Url(signature)),
      toArrayBuffer(encoder.encode(payload)),
    );
    if (!ok) return false;
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as { role?: string; exp?: number };
    return parsed.role === 'admin' && Number.isFinite(parsed.exp) && (parsed.exp ?? 0) > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

export const ADMIN_COOKIE = 'vstudio_admin';
export const ADMIN_SESSION_MAX_AGE = SESSION_SECONDS;
