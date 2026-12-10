-- ============================================================================
-- Victorious AI Studio — revoke Fire Counsel keys and issue a fresh one
-- ----------------------------------------------------------------------------
-- Run these in the Neon SQL editor (Dashboard -> SQL Editor), one section at a
-- time. Read the header of each section before running it: sections B and C
-- delete real data and cannot be undone.
--
-- How keys work in this app:
--   api_clients.key_hash = sha256_hex("vst_...")  (lower-case hex, 64 chars)
--   The plaintext key is shown exactly once and is never stored.
--   Therefore a hand-made SQL key only works if you hash the SAME string you
--   paste into Fire Counsel. Section D does this correctly.
-- ============================================================================


-- ============================================================================
-- SECTION A — Revoke every API key (the safe, targeted reset)
-- Deletes every client row. Keys stop authenticating instantly (401).
-- Tasks / requests / usage rows are kept; their client_id becomes NULL
-- (ON DELETE SET NULL), so historical analytics survive.
-- ============================================================================

-- Preview first — see what is about to disappear:
SELECT id, name, unlimited, enabled, last_used_at, created_at
FROM api_clients
ORDER BY created_at;

-- Then delete:
DELETE FROM api_clients;


-- ============================================================================
-- SECTION B — Fresh start (RECOMMENDED for your case)
-- Revokes all keys AND clears the activity/usage history so the dashboard
-- metrics start from zero. Provider pool, provider keys and model settings
-- are NOT touched — Z.AI / SambaNova / OpenRouter / Cloudflare stay connected.
-- ============================================================================

BEGIN;

-- children before parents
DELETE FROM task_events;
DELETE FROM task_attempts;
DELETE FROM task_checkpoints;
DELETE FROM tasks;

DELETE FROM api_requests;
DELETE FROM usage_records;
DELETE FROM admin_alerts;
DELETE FROM audit_logs;

DELETE FROM api_clients;

COMMIT;


-- ============================================================================
-- SECTION C — Full wipe (DESTRUCTIVE)
-- Everything, including the provider pool. You will have to re-add every
-- provider and re-paste every upstream API key (Z.AI, SambaNova, OpenRouter,
-- NVIDIA, ...) in the dashboard afterwards, because the credentials are
-- encrypted with CREDENTIAL_ENCRYPTION_KEY and cannot be restored.
-- ============================================================================

TRUNCATE TABLE
  task_events,
  task_attempts,
  task_checkpoints,
  tasks,
  api_requests,
  usage_records,
  admin_alerts,
  audit_logs,
  api_clients,
  provider_models,
  provider_connections
RESTART IDENTITY CASCADE;


-- ============================================================================
-- SECTION D — Issue a new Fire Counsel key from SQL
-- Two steps on purpose: step 1 shows you the plaintext key, step 2 stores its
-- hash. Never store the plaintext anywhere but Fire Counsel's own config.
-- ============================================================================

-- pgcrypto provides digest(); Neon allows this and it is a no-op if present.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- D1. Generate the key. Copy the value from the result grid and keep it safe.
SELECT 'vst_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
       AS new_api_key;

-- D2. Paste that exact string over PASTE_KEY_HERE (keep the single quotes).
INSERT INTO api_clients (
  id,
  name,
  key_hash,
  permissions,
  unlimited,
  requests_per_minute,
  daily_token_limit,
  monthly_token_limit,
  enabled
)
VALUES (
  'client_' || replace(gen_random_uuid()::text, '-', ''),
  'Fire Counsel',
  encode(digest('PASTE_KEY_HERE', 'sha256'), 'hex'),
  '["chat","tasks","models"]'::jsonb,
  true,   -- unlimited: no token or rate caps for this client
  0,      -- requests_per_minute  (0 = off)
  0,      -- daily_token_limit    (0 = off)
  0,      -- monthly_token_limit  (0 = off)
  true
)
RETURNING id, name, unlimited, enabled, created_at;


-- ----------------------------------------------------------------------------
-- D-alt. One-shot version: generates AND inserts, printing the key as a NOTICE.
-- Use this if you would rather not copy/paste. The key appears in the editor's
-- output/notices panel — copy it before closing the tab.
-- ----------------------------------------------------------------------------
-- CREATE EXTENSION IF NOT EXISTS pgcrypto;
-- DO $$
-- DECLARE
--   new_key text := 'vst_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
--   new_id  text := 'client_' || replace(gen_random_uuid()::text, '-', '');
-- BEGIN
--   INSERT INTO api_clients (id, name, key_hash, permissions, unlimited,
--                            requests_per_minute, daily_token_limit, monthly_token_limit, enabled)
--   VALUES (new_id, 'Fire Counsel',
--           encode(digest(new_key, 'sha256'), 'hex'),
--           '["chat","tasks","models"]'::jsonb,
--           true, 0, 0, 0, true);
--   RAISE NOTICE 'FIRE COUNSEL API KEY (shown once): %', new_key;
-- END $$;


-- ============================================================================
-- SECTION E — Verify
-- ============================================================================

-- Must list exactly the clients you expect, all unlimited = true.
SELECT id, name, unlimited, enabled, last_used_at, created_at
FROM api_clients
ORDER BY created_at DESC;

-- Sanity check: the stored hash must equal sha256 of your key.
-- Replace the literal with the key you issued; the row must be returned.
-- SELECT id, name FROM api_clients
-- WHERE key_hash = encode(digest('vst_PASTE_THE_NEW_KEY_HERE', 'sha256'), 'hex');
