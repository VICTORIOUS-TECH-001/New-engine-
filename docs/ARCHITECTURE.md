# Architecture

## Runtime choice

The recommended first host is a Cloudflare Worker with Queues and a scheduled recovery sweep, paired with Neon PostgreSQL. The Worker is the Hono gateway and serves the built React dashboard from its static asset binding. The PostgreSQL HTTP driver works in both Cloudflare Workers and Node, so the core does not depend on a Cloudflare-specific database API.

Render is also supported through `@hono/node-server`. It serves the same dashboard and uses a PostgreSQL poller for task recovery. Because a free web process may sleep, Cloudflare Queues are preferred for tasks that must keep running while no requests arrive.

## Request path

1. A public client sends a Victorious API key to `/v1`.
2. The gateway hashes that key with SHA-256 and looks up an enabled client; raw client keys are never stored.
3. Per-client request-rate, daily-token, and monthly-token guardrails run before provider inference.
4. The router selects an enabled model and a connection tagged as free tier, excluding invalid, cooling-down, and disabled entries.
5. The selected credential is decrypted in memory and passed to an independent adapter.
6. A successful response records usage, latency, health, and (for tasks) a provider attempt.
7. Eligible provider errors trigger model/provider cooldown and another configured connection. Safety refusals do not trigger failover.

The currently included adapters are `gemini` and `openai-compatible`. The latter accepts custom HTTPS base URLs so additional compatible free APIs can be registered without hard-coding a vendor list.

## Persistent tasks

Task creation stores the caller, request, model alias, payload, status, idempotency key, and event. Cloudflare task submissions go to the configured Queue. Node/Render submissions run immediately and are also discoverable by the PostgreSQL poller. The Worker Cron and Node poller recover due or stale tasks.

The worker claims tasks through a conditional state update, so duplicate Queue deliveries do not intentionally execute a task already marked running/completed. Each provider attempt and checkpoint is persisted. If an answer ends with `finish_reason: "length"`, a checkpoint stores the accumulated text, relay count, and provider exclusions. The next eligible provider receives the original task plus the partial assistant output and an instruction to continue. This is application-level continuation, not a continuation of the first model's hidden generation state.

Task states: `QUEUED`, `RUNNING`, `CHECKPOINTED`, `RETRY_WAIT`, `COMPLETED`, `FAILED`, `CANCELLED`.

## Database

Neon PostgreSQL is the portable source of truth. `apps/api/src/db/schema.ts` defines the Drizzle schema and `apps/api/src/db/migrate.ts` applies the initial idempotent SQL migration. The migration creates tables for provider connections/models, API clients, tasks, attempts, checkpoints, events, API requests, usage, audit logs, and schema versions.

Large object/file storage is not needed in this text-only MVP. Add R2 or another object store when file/image or large-output support is implemented.

## Future extension points

- Add providers in `apps/api/src/providers/` through `ProviderAdapter`.
- Add new durable jobs or workflow stages without changing the public `/v1` contract.
- Add capability-specific model selection once file, embeddings, tool, or image APIs are implemented.
- Add a shared repository interface if a D1/SQLite deployment target is later required; the current selected first database is PostgreSQL.
