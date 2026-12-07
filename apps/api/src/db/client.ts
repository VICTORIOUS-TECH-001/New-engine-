import { neon } from '@neondatabase/serverless';
import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { schema } from './schema.js';

export type Database = NeonHttpDatabase<typeof schema>;

export function createDatabase(databaseUrl: string): Database {
  if (!databaseUrl) throw new Error('DATABASE_URL is not configured.');
  const sql = neon(databaseUrl);
  return drizzle(sql, { schema });
}
