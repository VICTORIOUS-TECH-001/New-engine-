import { neon } from '@neondatabase/serverless';
import { config as loadDotenv } from 'dotenv';
import { resolve, sep } from 'node:path';

const currentDirectory = process.cwd();
const repositoryRoot = currentDirectory.endsWith(`${sep}apps${sep}api`) ? resolve(currentDirectory, '../..') : currentDirectory;
loadDotenv({ path: resolve(repositoryRoot, '.env') });

export const migrationStatements = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS provider_connections (
    id TEXT PRIMARY KEY,
    provider_key TEXT NOT NULL,
    name TEXT NOT NULL,
    adapter TEXT NOT NULL,
    base_url TEXT,
    encrypted_api_key TEXT NOT NULL,
    free_tier BOOLEAN NOT NULL DEFAULT TRUE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    health TEXT NOT NULL DEFAULT 'healthy',
    cooldown_until TIMESTAMPTZ,
    last_tested_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS provider_connections_enabled_idx ON provider_connections (enabled, health)`,
  `CREATE TABLE IF NOT EXISTS provider_models (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    capabilities JSONB NOT NULL DEFAULT '["chat"]'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    priority INTEGER NOT NULL DEFAULT 100,
    health TEXT NOT NULL DEFAULT 'healthy',
    status_message TEXT,
    last_error TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0,
    cooldown_until TIMESTAMPTZ,
    last_latency_ms INTEGER,
    last_success_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT provider_models_connection_model_unique UNIQUE (connection_id, model_id)
  )`,
  `ALTER TABLE provider_models ADD COLUMN IF NOT EXISTS health TEXT NOT NULL DEFAULT 'healthy'`,
  `ALTER TABLE provider_models ADD COLUMN IF NOT EXISTS status_message TEXT`,
  `ALTER TABLE provider_models ADD COLUMN IF NOT EXISTS last_error TEXT`,
  `ALTER TABLE provider_models ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE provider_models ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS provider_models_enabled_priority_idx ON provider_models (enabled, priority)`,
  `CREATE TABLE IF NOT EXISTS api_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    permissions JSONB NOT NULL DEFAULT '["chat","tasks","models"]'::jsonb,
    unlimited BOOLEAN NOT NULL DEFAULT TRUE,
    requests_per_minute INTEGER NOT NULL DEFAULT 0,
    daily_token_limit INTEGER NOT NULL DEFAULT 0,
    monthly_token_limit INTEGER NOT NULL DEFAULT 0,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE api_clients ADD COLUMN IF NOT EXISTS monthly_token_limit INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE api_clients ADD COLUMN IF NOT EXISTS unlimited BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE api_clients ALTER COLUMN requests_per_minute SET DEFAULT 0`,
  `ALTER TABLE api_clients ALTER COLUMN daily_token_limit SET DEFAULT 0`,
  `ALTER TABLE api_clients ALTER COLUMN monthly_token_limit SET DEFAULT 0`,
  `UPDATE api_clients SET unlimited = TRUE, requests_per_minute = 0, daily_token_limit = 0, monthly_token_limit = 0 WHERE LOWER(name) LIKE '%fire counsel%'`,
  `UPDATE provider_connections SET health = 'healthy' WHERE health = 'unknown'`,
  `CREATE INDEX IF NOT EXISTS api_clients_enabled_idx ON api_clients (enabled)`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    client_id TEXT REFERENCES api_clients(id) ON DELETE SET NULL,
    idempotency_key TEXT,
    model_alias TEXT NOT NULL DEFAULT 'auto',
    payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'QUEUED',
    output TEXT,
    error TEXT,
    current_stage TEXT NOT NULL DEFAULT 'queued',
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_relay_hops INTEGER NOT NULL DEFAULT 2,
    retry_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT tasks_client_idempotency_unique UNIQUE (client_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS tasks_status_updated_idx ON tasks (status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS tasks_client_created_idx ON tasks (client_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS task_attempts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    connection_id TEXT REFERENCES provider_connections(id) ON DELETE SET NULL,
    provider_key TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status TEXT NOT NULL,
    finish_reason TEXT,
    output TEXT,
    error TEXT,
    latency_ms INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS task_attempts_task_created_idx ON task_attempts (task_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS task_checkpoints (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    stage TEXT NOT NULL,
    state JSONB NOT NULL,
    output TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT task_checkpoints_task_version_unique UNIQUE (task_id, version)
  )`,
  `CREATE INDEX IF NOT EXISTS task_checkpoints_task_created_idx ON task_checkpoints (task_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    message TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS task_events_created_idx ON task_events (created_at)`,
  `CREATE INDEX IF NOT EXISTS task_events_task_idx ON task_events (task_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS api_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT REFERENCES api_clients(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    route TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    latency_ms INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS api_requests_client_created_idx ON api_requests (client_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS api_requests_created_idx ON api_requests (created_at)`,
  `CREATE TABLE IF NOT EXISTS usage_records (
    id TEXT PRIMARY KEY,
    client_id TEXT REFERENCES api_clients(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    provider_key TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS usage_records_client_created_idx ON usage_records (client_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS usage_records_created_idx ON usage_records (created_at)`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs (created_at)`,
  `CREATE TABLE IF NOT EXISTS admin_alerts (
    id TEXT PRIMARY KEY,
    alert_key TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'none',
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS admin_alerts_key_created_idx ON admin_alerts (alert_key, created_at)`,
  `CREATE INDEX IF NOT EXISTS admin_alerts_created_idx ON admin_alerts (created_at)`,
];

export async function migrate(databaseUrl = process.env.DATABASE_URL): Promise<void> {
  if (!databaseUrl) throw new Error('Set DATABASE_URL before running migrations.');
  const sql = neon(databaseUrl);
  for (const statement of migrationStatements) await sql(statement);
  await sql(`INSERT INTO schema_migrations (version) VALUES ('0001_initial') ON CONFLICT (version) DO NOTHING`);
  await sql(`INSERT INTO schema_migrations (version) VALUES ('0002_personal_unlimited_model_health_alerts') ON CONFLICT (version) DO NOTHING`);
  console.log('Victorious AI Studio database schema is up to date.');
}

const isDirectRun = process.argv[1]?.endsWith('migrate.ts') || process.argv[1]?.endsWith('migrate.js');
if (isDirectRun) {
  migrate().catch((error: unknown) => {
    console.error('Database migration failed:', error);
    process.exitCode = 1;
  });
}
