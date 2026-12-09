# Architecture

## Runtime choice

The recommended first host is a Cloudflare Worker with Queues and a scheduled recovery sweep, paired with Neon PostgreSQL. The Worker is the Hono gateway and serves the built React dashboard from its static asset binding. The PostgreSQL HTTP driver works in both Cloudflare Workers and Node, so the core does not depend on a Cloudflare-specific database API.

Render is also supported through `@hono/node-server`. It serves the same dashboard and uses a PostgreSQL poller for task recovery. Because a free web process may sleep, Cloudflare Queues are preferred for tasks that must keep running while no requests arrive.

## Request path

1. A public client sends a Victorious API key to `/v1`.
2. The gateway hashes that key with SHA-256 and looks up an enabled client; raw client keys are never stored.
3. Client guardrails run before provider inference. Personal-router clients (`unlimited = true`, which is the default) and any client named "Fire Counsel" skip quota queries entirely; only explicitly limited clients are counted against per-minute, daily and monthly caps.
4. The router selects an enabled model and a connection tagged as free tier, excluding invalid, cooling-down, and disabled entries. Candidates are ordered circuit-breaker style: fewest failures, then `auto-fast` latency or `auto-reasoning` capability, then priority.
5. The selected credential is decrypted in memory and passed to an independent adapter with a per-attempt timeout (`MODEL_TIMEOUT_MS`, default 30s) and `redirect: 'error'`.
6. A successful response records usage, latency, health, and (for tasks) a provider attempt, then returns `X-Routed-Provider` / `X-Routed-Model` / `X-Fallback-Count` / `X-Route-Latency-Ms`.
7. Eligible provider errors are classified (`out_of_tokens`, `rate_limit`, `timeout`, `auth`, `model_unavailable`, `upstream_error`). Each classification writes a plain-language per-model badge, applies the matching cooldown, and continues to the next connection. Safety refusals stop failover without quarantining the key.
8. If every candidate fails — or none is eligible — the router calls the alert dispatcher, which emails the administrator (Resend → Brevo → webhook) with the per-model breakdown, deduplicated for 30 minutes, and returns `503` with `Retry-After`.

The currently included adapters are `gemini` and `openai-compatible`. The latter accepts custom HTTPS base URLs so additional compatible free APIs can be registered without hard-coding a vendor list.

## Persistent tasks

Task creation stores the caller, request, model alias, payload, status, idempotency key, and event. Cloudflare task submissions go to the configured Queue. Node/Render submissions run immediately and are also discoverable by the PostgreSQL poller. The Worker Cron and Node poller recover due or stale tasks.

The worker claims tasks through a conditional state update, so duplicate Queue deliveries do not intentionally execute a task already marked running/completed. Each provider attempt and checkpoint is persisted. If an answer ends with `finish_reason: "length"`, a checkpoint stores the accumulated text, relay count, and provider exclusions. The next eligible provider receives the original task plus the partial assistant output and an instruction to continue. This is application-level continuation, not a continuation of the first model's hidden generation state.

Task states: `QUEUED`, `RUNNING`, `CHECKPOINTED`, `RETRY_WAIT`, `COMPLETED`, `FAILED`, `CANCELLED`.

## Database

Neon PostgreSQL is the portable source of truth. `apps/api/src/db/schema.ts` defines the Drizzle schema and `apps/api/src/db/migrate.ts` applies the idempotent SQL migrations; the same statements are mirrored as standalone files in `apps/api/migrations/` for pasting into the Neon SQL editor. The migrations create tables for provider connections/models, API clients, tasks, attempts, checkpoints, events, API requests, usage, audit logs, admin alert records, and schema versions.

Per-model diagnostic columns (`health`, `status_message`, `last_error`, `failure_count`, `last_success_at`, `cooldown_until`) make the router's decisions observable and let the dashboard show exactly why a model was skipped. `admin_alerts` stores every exhaustion notification (channel, status, error) so email delivery failures are visible instead of silent.

## Alert delivery

`apps/api/src/services/alerts.ts` builds a plain-text and HTML breakdown of every exhausted or failing model and delivers it over HTTPS: Resend first, then Brevo, then a generic webhook. Delivery is best-effort and never blocks routing — failures are recorded, and an unconfigured deployment reports the exact missing variable.

Large object/file storage is not needed in this text-only MVP. Add R2 or another object store when file/image or large-output support is implemented.

## Future extension points

- Add providers in `apps/api/src/providers/` through `ProviderAdapter`.
- Add new durable jobs or workflow stages without changing the public `/v1` contract.
- Add capability-specific model selection once file, embeddings, tool, or image APIs are implemented.
- Add a shared repository interface if a D1/SQLite deployment target is later required; the current selected first database is PostgreSQL.
