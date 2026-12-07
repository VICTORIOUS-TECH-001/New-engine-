import { neon } from '@neondatabase/serverless';
import { config as loadDotenv } from 'dotenv';
import { resolve, sep } from 'node:path';

const currentDirectory = process.cwd();
const repositoryRoot = currentDirectory.endsWith(`${sep}apps${sep}api`) ? resolve(currentDirectory, '../..') : currentDirectory;
loadDotenv({ path: resolve(repositoryRoot, '.env') });

const migrationStatements = [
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
    health TEXT NOT NULL DEFAULT 'unknown',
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
    cooldown_until TIMESTAMPTZ,
    last_latency_ms INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT provider_models_connection_model_unique UNIQUE (connection_id, model_id)
  )`,
  `CREATE INDEX IF NOT EXISTS provider_models_enabled_priority_idx ON provider_models (enabled, priority)`,
  `CREATE TABLE IF NOT EXISTS api_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    permissions JSONB NOT NULL DEFAULT '["chat","tasks","models"]'::jsonb,
    requests_per_minute INTEGER NOT NULL DEFAULT 30,
    daily_token_limit INTEGER NOT NULL DEFAULT 100000,
    monthly_token_limit INTEGER NOT NULL DEFAULT 3000000,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE api_clients ADD COLUMN IF NOT EXISTS monthly_token_limit INTEGER NOT NULL DEFAULT 3000000`,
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
];

async function migrate(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Set DATABASE_URL before running migrations.');
  const sql = neon(databaseUrl);
  for (const statement of migrationStatements) await sql(statement);
  await sql(`INSERT INTO schema_migrations (version) VALUES ('0001_initial') ON CONFLICT (version) DO NOTHING`);
  console.log('Victorious AI Studio database schema is up to date.');
}

migrate().catch((error: unknown) => {
  console.error('Database migration failed:', error);
  process.exitCode = 1;
});
