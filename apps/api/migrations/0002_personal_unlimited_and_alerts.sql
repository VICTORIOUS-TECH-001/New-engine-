-- ============================================================================
-- Victorious AI Studio — Personal Router Upgrade & Unlimited Migration
-- Run this in your Neon SQL Editor (or run `npm run db:migrate`).
-- Safe to run multiple times (idempotent).
-- ============================================================================

BEGIN;

-- 1. Ensure migration tracking exists
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Add per-model health status, diagnostic badge message ("Out of tokens", etc.),
--    failure circuit-breaker counter, and last success timestamp
ALTER TABLE provider_models
  ADD COLUMN IF NOT EXISTS health TEXT NOT NULL DEFAULT 'healthy',
  ADD COLUMN IF NOT EXISTS status_message TEXT,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ;

-- 3. Allow existing 'unknown' provider connections to route immediately
ALTER TABLE provider_connections
  ALTER COLUMN health SET DEFAULT 'healthy';

UPDATE provider_connections
SET health = 'healthy',
    updated_at = NOW()
WHERE health = 'unknown';

-- 4. Upgrade API clients to Unlimited by default (and make Fire Counsel unlimited)
ALTER TABLE api_clients
  ADD COLUMN IF NOT EXISTS monthly_token_limit INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unlimited BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE api_clients
  ALTER COLUMN requests_per_minute SET DEFAULT 0,
  ALTER COLUMN daily_token_limit SET DEFAULT 0,
  ALTER COLUMN monthly_token_limit SET DEFAULT 0;

-- Make Fire Counsel and all existing connected projects unlimited
UPDATE api_clients
SET unlimited = TRUE,
    requests_per_minute = 0,
    daily_token_limit = 0,
    monthly_token_limit = 0
WHERE LOWER(name) LIKE '%fire counsel%' OR unlimited = TRUE;

-- 5. Add admin email alert tracking table (for hillarymmaka@gmail.com notifications
--    and anti-spam deduplication when all models hit token/quota limits)
CREATE TABLE IF NOT EXISTS admin_alerts (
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
);

CREATE INDEX IF NOT EXISTS admin_alerts_key_created_idx
  ON admin_alerts (alert_key, created_at);

CREATE INDEX IF NOT EXISTS admin_alerts_created_idx
  ON admin_alerts (created_at);

-- 6. Performance index for 24h summary analytics
CREATE INDEX IF NOT EXISTS api_requests_created_idx
  ON api_requests (created_at);

-- 7. Record applied migration version
INSERT INTO schema_migrations (version)
VALUES ('0002_personal_unlimited_model_health_alerts')
ON CONFLICT (version) DO NOTHING;

COMMIT;
