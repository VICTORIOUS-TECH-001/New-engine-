import { config as loadDotenv } from 'dotenv';
import { resolve, sep } from 'node:path';
import type { RuntimeEnv } from './env.js';
import { recoverQueuedTasks } from './services/tasks.js';

const currentDirectory = process.cwd();
const repositoryRoot = currentDirectory.endsWith(`${sep}apps${sep}api`)
  ? resolve(currentDirectory, '../..')
  : currentDirectory;
loadDotenv({ path: resolve(repositoryRoot, '.env') });

const env: RuntimeEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
  CREDENTIAL_ENCRYPTION_KEY: process.env.CREDENTIAL_ENCRYPTION_KEY,
  CORS_ORIGINS: process.env.CORS_ORIGINS ?? '*',
  ALLOW_PAID_PROVIDERS: process.env.ALLOW_PAID_PROVIDERS,
  MODEL_TIMEOUT_MS: process.env.MODEL_TIMEOUT_MS,
  ADMIN_ALERT_EMAIL: process.env.ADMIN_ALERT_EMAIL,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  ALERT_EMAIL_FROM: process.env.ALERT_EMAIL_FROM,
  BREVO_API_KEY: process.env.BREVO_API_KEY,
  BREVO_SENDER_EMAIL: process.env.BREVO_SENDER_EMAIL,
  ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL,
  NODE_ENV: process.env.NODE_ENV,
};

if (!env.DATABASE_URL) throw new Error('DATABASE_URL must be set to run the task worker.');
console.log('Victorious AI Studio PostgreSQL task recovery worker started.');

let busy = false;
let shuttingDown = false;

const poll = async () => {
  if (busy || shuttingDown) return;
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
const timer = setInterval(() => { void poll(); }, 8_000);

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; stopping task worker...`);
  clearInterval(timer);
  const checkDone = setInterval(() => {
    if (!busy) {
      clearInterval(checkDone);
      process.exit(0);
    }
  }, 100);
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
