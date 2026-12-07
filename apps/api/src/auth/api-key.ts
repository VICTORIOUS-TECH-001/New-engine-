import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { apiClients, type ChatPermission } from '../db/schema.js';
import { HttpError } from '../utils/errors.js';

const encoder = new TextEncoder();

export async function hashApiKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
  return match?.[1]?.trim() || null;
}

export async function authenticateClient(db: Database, authorization: string | undefined) {
  const token = bearerToken(authorization);
  if (!token || token.length > 512) throw new HttpError(401, 'A valid Victorious API key is required.', 'invalid_api_key');
  const keyHash = await hashApiKey(token);
  const [client] = await db.select().from(apiClients).where(eq(apiClients.keyHash, keyHash)).limit(1);
  if (!client?.enabled) throw new HttpError(401, 'A valid Victorious API key is required.', 'invalid_api_key');
  await db.update(apiClients).set({ lastUsedAt: new Date() }).where(eq(apiClients.id, client.id));
  return client;
}

export function requirePermission(permissions: ChatPermission[], needed: ChatPermission): void {
  if (!permissions.includes(needed)) {
    throw new HttpError(403, `This API key does not have the ${needed} permission.`, 'permission_denied');
  }
}
