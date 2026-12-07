import { config as loadDotenv } from 'dotenv';
import { resolve, sep } from 'node:path';
import type { RuntimeEnv } from './env.js';
import { recoverQueuedTasks } from './services/tasks.js';

const currentDirectory = process.cwd();
const repositoryRoot = currentDirectory.endsWith(`${sep}apps${sep}api`) ? resolve(currentDirectory, '../..') : currentDirectory;
loadDotenv({ path: resolve(repositoryRoot, '.env') });

const env: RuntimeEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
  CREDENTIAL_ENCRYPTION_KEY: process.env.CREDENTIAL_ENCRYPTION_KEY,
  CORS_ORIGINS: process.env.CORS_ORIGINS ?? '*',
  NODE_ENV: process.env.NODE_ENV,
};

if (!env.DATABASE_URL) throw new Error('DATABASE_URL must be set to run the task worker.');
console.log('Victorious AI Studio PostgreSQL task recovery worker started.');

let busy = false;
const poll = async () => {
  if (busy) return;
  busy = true;
  try {
    const recovered = await recoverQueuedTasks(env, 10);
    if (recovered) console.log(`Recovered ${recovered} queued task(s).`);
  } catch (error) {
    console.error('Task worker poll failed:', error);
  } finally {
    busy = false;
  }
};

void poll();
setInterval(() => { void poll(); }, 5_000);
