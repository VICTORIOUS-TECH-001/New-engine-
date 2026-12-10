# Victorious AI Studio

A self-hosted AI gateway and dashboard: one OpenAI-compatible API for multiple authorized AI providers, with automatic failover, encrypted credentials, persistent task state, and a checkpointed relay path.

**Recommended first deployment:** Cloudflare Workers + Cloudflare Queues + Neon PostgreSQL. Hono keeps the API portable; the same codebase can also run as a Node service on Render. The admin console is a React/Vite app styled to follow the supplied Victorious AI Studio dashboard reference.

> This repository is the application code. You still need to create a Neon database, configure hosting secrets, and supply your own authorized provider keys. Never send secrets in chat or commit them to Git.

## What is included

- Hono + TypeScript gateway with `GET /v1/models`, `POST /v1/chat/completions`, and persistent `POST /v1/tasks` routes.
- OpenAI-compatible provider adapter for Groq, Cerebras, Mistral, NVIDIA NIM, SambaNova, OpenRouter, and other compatible endpoints, plus a native Gemini adapter.
- Dynamic provider/model registry. You choose the exact models available on your own accounts; the application does not assume a model is free or that separate model quotas are independent.
- Automatic routing and failover on rate limits, provider errors, timeouts, and outages. Model-specific 429 cooldowns do not unnecessarily disable other models on that provider.
- Task checkpoints and bounded relay continuation when a task ends with `finish_reason: "length"`. This passes application-level progress to another provider; it does **not** resume another model's hidden token state.
- AES-256-GCM encrypted provider credentials; high-entropy Victorious client keys are SHA-256 hashed and revealed only once.
- Admin password login with a signed, HTTP-only session cookie.
- Neon/PostgreSQL persistence for provider configuration, clients, requests, usage, tasks, attempts, checkpoints, activity, and audit records.
- **Unlimited by default.** This is a personal router: every client key (Fire Counsel and its mini-projects) gets unlimited requests and tokens. Optional per-client rate/token caps can still be switched on per key. Only connections explicitly marked as an authorized free-tier connection are eligible for routing.
- **Per-model diagnostics with automatic failover.** Every model carries a health state and a plain-language badge (`Out of tokens / quota reached`, `Rate limited`, `Stuck / not responding (30s timeout)`, `Invalid or rejected API key`). A stuck model is cut over after a 30-second attempt timeout.
- **Admin email alerts on pool exhaustion.** When every eligible model is out of tokens, rate limited or failing, the router emails the administrator with a per-model breakdown (Resend, Brevo, or a generic webhook), deduplicated for 30 minutes.
- **Routing observability headers.** `X-Routed-Provider`, `X-Routed-Model`, `X-Fallback-Count` and `X-Route-Latency-Ms` are returned on JSON and SSE responses (and exposed through CORS).
- **Provider onboarding auto-test.** A newly added provider or rotated key is tested immediately and is eligible for routing as soon as the test passes.
- Interactive dark dashboard: endpoint copy bar, provider/model management, connection tests, task playground, active tasks, event feed, usage view, and Fire Counsel integration snippet.
- Cloudflare Worker/Queue/Cron configuration and a Render Node deployment blueprint.

## Neon service configuration

`neon.ts` declares the requested Neon service configuration. After authenticating the Neon CLI, provision it from the repository root:

```bash
neon login
neon deploy
```

The CLI may write generated connection variables to `.env.local`; that file is ignored by Git and must remain private. The application currently uses PostgreSQL for persistence. Neon Auth, AI Gateway, object storage, Functions, and Realtime are declared for the requested setup but need additional app-level integration before the Studio uses them. For a minimal free MVP, PostgreSQL alone is sufficient; keep the additional services only if you plan to use them.

## Local development

### Requirements

- Node.js **22.18+** and npm 10+
- A Neon PostgreSQL database (free or paid plan, created by you)
- At least one authorized provider API key before trying inference

### Set up

```bash
npm install
cp .env.example .env
```

Set the following in `.env`:

- `DATABASE_URL`: Neon PostgreSQL connection string (use TLS/`sslmode=require`).
- `ADMIN_PASSWORD`: a strong, unique dashboard password.
- `ADMIN_SESSION_SECRET`: random signing secret, at least 32 bytes of entropy.
- `CREDENTIAL_ENCRYPTION_KEY`: exactly 32 random bytes, encoded as 64 hex characters or base64. Keep this stable and backed up; rotating it requires re-encrypting stored provider credentials.
- `PORT=8787` and `NODE_ENV=development` are suitable for local use.

Generate secrets locally, for example:

```bash
openssl rand -hex 32
openssl rand -base64 48
```

Use a different random value for the encryption key and session secret. Do not paste the values into chat.

Apply the initial PostgreSQL schema:

```bash
npm run db:migrate
```

Run both the API and the dashboard with one command:

```bash
npm run dev
```

The runner starts the Hono API on `PORT` (default 8787) and Vite on `5173`, waits for the API to answer `/health`, and shuts both down cleanly on Ctrl+C. To run them separately use `npm run dev:api` and `npm run dev:web`.

Open the Vite dashboard at `http://localhost:5173`. It proxies `/admin`, `/v1`, and `/health` to the local Hono API. Sign in with `ADMIN_PASSWORD`, add a provider (it is tested automatically on save), then create a Victorious API key under **API Access** — unlimited by default.

Optional environment settings for this build: `MODEL_TIMEOUT_MS` (default `30000`), `ALLOW_PAID_PROVIDERS` (default `false`), `ADMIN_ALERT_EMAIL` (default `hillarymmaka@gmail.com`), and any one of `RESEND_API_KEY` / `BREVO_API_KEY` + `BREVO_SENDER_EMAIL` / `ALERT_WEBHOOK_URL` for exhaustion emails.

## Cloudflare deployment (recommended)

Cloudflare is the recommended first host for this project because the Worker can serve the dashboard/API without an always-on VM, and Queues plus a scheduled recovery sweep give tasks a durable delivery path. Neon remains the PostgreSQL system of record. A custom domain is optional; enable the account's `workers.dev` subdomain for the initial app URL.

1. In Cloudflare Workers Builds, use the repository root as the project root. Build the dashboard and API bundle with:

   ```bash
   npm ci --include=dev
   npm run build
   ```

2. Sign in to Cloudflare Wrangler and create the configured queues:

   ```bash
   npx wrangler login
   npx wrangler queues create vstudio-tasks
   npx wrangler queues create vstudio-tasks-dead-letter
   ```

3. Add secrets from `apps/api` (the values are prompted for and are not stored in source):

   ```bash
   cd apps/api
   npx wrangler secret put DATABASE_URL
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put ADMIN_SESSION_SECRET
   npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
   # Optional: exhaustion alert delivery (see "Exhaustion alerts" above)
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put ADMIN_ALERT_EMAIL
   ```

4. In Cloudflare Workers Builds, set the deploy command to `npm run deploy:cloudflare` from the repository root. Locally, deploy with:

   ```bash
   npm run deploy:cloudflare
   ```

   The API workspace deploy script invokes a pinned Wrangler CLI version, so the deploy step does not depend on a globally installed `wrangler` binary. `apps/api/wrangler.toml` binds the Worker to the built dashboard assets, the `vstudio-tasks` queue, a dead-letter queue, and a five-minute recovery cron. Review the Wrangler plan limits and queue configuration for your account before public launch.

### Workers Builds settings (exact values that work)

Set these on the Worker's **Settings → Build** page:

| Setting | Value |
| --- | --- |
| Git repository | this repository (Worker name `new-engine`, per `apps/api/wrangler.toml`) |
| Production branch | `main` |
| Root directory | `/` (repository root — not `apps/api`) |
| Build command | `npm ci --include=dev && npm run build` |
| Deploy command | `npm run deploy:cloudflare` |
| Node version | `22.18.0` (or newer 22.x) |

`npm run deploy:cloudflare` runs `scripts/cloudflare-deploy.mjs`, which builds the dashboard if `apps/web/dist` is missing, creates `vstudio-tasks` and `vstudio-tasks-dead-letter` if they do not exist yet, validates **both** the production (`wrangler deploy`) and preview (`wrangler versions upload`) bundles, and only then deploys. Every failure is reported with a specific cause instead of a bare "Failed" badge.

If the dashboard's deploy command is a plain `npx wrangler deploy`, it runs from the repository root where there is no `wrangler.toml`; either switch it to `npm run deploy:cloudflare` or pass the config explicitly: `npx wrangler deploy --config apps/api/wrangler.toml`.

### When a PR preview build fails but `main` deploys

Cloudflare builds two things for a connected repository: the production Worker (on `main`) and a **preview version** for each pull request. A preview needs its own prerequisites, so a green `main` deploy can coexist with failing PR builds:

- **Preview URLs need a registered `workers.dev` subdomain.** Workers & Pages → your account → *Your subdomain* → register one. Without it, preview creation fails while production deploys still work.
- **The project must point at an existing Worker.** A project whose Worker was renamed or deleted fails with `Preview creation failed: This Worker does not exist on your account.` Fix the Worker name in the project settings or delete the stale project.
- **Only one project per Worker.** If two Git-connected projects (`new-engine`, `aistudio`, …) target the same repository, both are built on every push; disable or delete the ones you do not use.
- **Queues must exist** for the account the preview deploys into — handled by `npm run deploy:cloudflare`, but a project running plain `wrangler deploy` will fail here first.
- Open the failing build's log (the **Failed** link in the PR comment) and read the last 20 lines: Cloudflare always states the exact reason there. `npm run deploy:cloudflare` mirrors those checks locally, and CI runs `wrangler deploy --dry-run` plus `wrangler versions upload --dry-run` on every push, so a bundling regression now fails in GitHub Actions instead of only in Cloudflare.

5. Visit the deployed Worker URL and sign in. Add provider credentials through the dashboard; never put upstream provider keys in a `wrangler.toml` vars block.

## Render deployment

`render.yaml` describes the Node/Hono service and health check. Create the Render service from the blueprint, set the same secrets in Render's environment settings, and ensure the Neon schema has been migrated. The Node server serves the built Vite dashboard from the same origin and starts a PostgreSQL-backed task recovery poller. A free web service may sleep while idle, so Cloudflare Queues are the preferred durable task path for work that must progress independently of incoming requests.

For a manual Render setup, use:

- Build: `npm ci --include=dev && npm run build`
- Start: `npm run start --workspace @vstudio/api`
- Health check: `/health`
- Environment: `DATABASE_URL`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `CORS_ORIGINS=*`

## Docker

Build and run the Node deployment image (supply secrets through your container platform, not the image):

```bash
docker build -t victorious-ai-studio .
docker run --rm -p 8787:8787 \
  -e DATABASE_URL="$DATABASE_URL" \
  -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e ADMIN_SESSION_SECRET="$ADMIN_SESSION_SECRET" \
  -e CREDENTIAL_ENCRYPTION_KEY="$CREDENTIAL_ENCRYPTION_KEY" \
  victorious-ai-studio
```

Apply the PostgreSQL migration from the repository before using the container (`npm run db:migrate` with `DATABASE_URL` set). The container serves the dashboard and API from the same origin.

## Connect Fire Counsel

Create a client key in **API Access** and store it only in Fire Counsel's server-side secret manager. Configure:

```env
AI_BASE_URL=https://YOUR-STUDIO-HOST/v1
AI_API_KEY=YOUR_VICTORIOUS_CLIENT_KEY
AI_DEFAULT_MODEL=auto
AI_TASK_MODE=automatic_failover
```

OpenAI SDK example:

```ts
import OpenAI from 'openai';

const ai = new OpenAI({
  baseURL: process.env.AI_BASE_URL,
  apiKey: process.env.AI_API_KEY,
});

const answer = await ai.chat.completions.create({
  model: process.env.AI_DEFAULT_MODEL ?? 'auto',
  messages: [{ role: 'user', content: 'Summarize the supplied research notes.' }],
});
```

For long or resumable work, use the task API and poll its task ID:

```bash
curl -X POST "$AI_BASE_URL/tasks" \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: research-2026-001' \
  -d '{"model":"auto","prompt":"Draft a research summary from the supplied materials."}'

curl "$AI_BASE_URL/tasks/TASK_ID" -H "Authorization: Bearer $AI_API_KEY"
```

`$AI_BASE_URL` above is the `/v1` base, so the task route resolves to `/v1/tasks`. Keep Fire Counsel's legal database-first research policy and source verification in Fire Counsel; this gateway only routes inference.

## Personal router mode (unlimited access)

This deployment is a **private router for you** (Fire Counsel and its mini-projects), not a public multi-tenant service. That changes the default client behaviour:

| Behaviour | Default |
| --- | --- |
| `api_clients.unlimited` | `true` |
| Requests per minute | `0` (no limit) |
| Daily token cap | `0` (no cap) |
| Monthly token cap | `0` (no cap) |

- Any client key whose name contains **Fire Counsel** is always treated as unlimited, even if limits were stored earlier.
- To cap a key deliberately, create it with **Unlimited calls & tokens** unchecked, or use **Set limits** in *API Access*. Turning unlimited back on zeroes the stored caps.
- The gate in `apps/api/src/services/usage.ts` skips all quota queries for unlimited clients, so a personal router adds no per-request accounting latency.

## Model health, badges and 30-second failover

Each provider model stores `health`, `status_message`, `last_error`, `failure_count`, `cooldown_until`, `last_latency_ms` and `last_success_at`. The dashboard renders this next to the model name:

| Situation | Badge | Router action |
| --- | --- | --- |
| Quota/token limit reached (402, `insufficient_quota`, `RESOURCE_EXHAUSTED`) | `Out of tokens / quota reached` | 5-minute model cooldown, fail over immediately |
| HTTP 429 / rate limit | `Rate limited · retry in Ns` | Cooldown from `Retry-After` (default 60s), fail over |
| No response within `MODEL_TIMEOUT_MS` (30s) | `Stuck / not responding (30s timeout)` | 45-second cooldown, fail over; connection cools down after 2 failures |
| 401 / rejected key | `Invalid or rejected API key` | Connection quarantined until a key is rotated and re-tested |
| 404 / deprecated model | `Model unavailable` | 10-minute cooldown |
| Safety refusal (content policy) | — | Failover **stops**; valid keys are not quarantined |

Candidates are ordered circuit-breaker style: fewest recent failures first, then `auto-fast` by measured latency or `auto-reasoning` by reasoning-capable model IDs, then priority. **Reset** clears a single model's health and cooldown; **Add model** and **Remove** manage the roster inline; **Test connection** re-runs the live check.

### Request budget (why a caller is never left hanging)

`MODEL_TIMEOUT_MS` (default 30 000) bounds a single model attempt. `ROUTE_BUDGET_MS` (default 45 000) bounds the **whole** request across every failover hop, with a hard cap of 4 attempts. The remaining budget is handed to the next attempt as its timeout, and when it runs out the router answers immediately with:

```json
{ "error": { "code": "provider_pool_unavailable",
             "message": "Every model tried failed. The router stopped after 2 attempts…",
             "details": { "attempts": [ { "providerName": "Groq", "modelId": "llama-3.3-70b",
                                          "status": "failed", "category": "timeout",
                                          "reason": "Stuck / not responding (30s timeout)" } ] } } }
```

plus a `Retry-After` header. Before this existed, a pool of dead providers made one request run for minutes, so callers with a 30–60 s client timeout reported *their own* timeout ("did not respond in time") and the real reason was never seen. Clients that read `error.details.attempts` can now display which providers were tried and why each one failed.

## Exhaustion alerts (email)

When every eligible model is exhausted or failing, the router notifies the administrator (default `hillarymmaka@gmail.com`) with the full per-model breakdown. Delivery uses the first configured channel:

1. **Resend** — recommended. 3,000 free emails/month, single API key, one HTTPS call.
   ```env
   RESEND_API_KEY=re_...
   # ALERT_EMAIL_FROM=Victorious AI Studio <alerts@your-verified-domain.com>
   ```
   Without a verified domain, leave `ALERT_EMAIL_FROM` unset; the shared `onboarding@resend.dev` sender is used and mail can only be sent to the account owner's address — perfect for a personal router.
2. **Brevo** — 300 free emails/day, no custom domain required (verify your own address as a sender).
   ```env
   BREVO_API_KEY=xkeysib-...
   BREVO_SENDER_EMAIL=you@example.com
   ```
3. **Generic webhook** — Slack/Discord/Zapier/n8n/Make or your own endpoint; receives `{ event: "router.all_models_exhausted", recipientEmail, subject, message, models[], timestamp }`.
   ```env
   ALERT_WEBHOOK_URL=https://hooks.example.com/router
   ```

Notes:

- Alerts are deduplicated for **30 minutes per route** so an outage cannot spam the inbox.
- Every attempt is stored in `admin_alerts` and shown in *Settings → Exhaustion alerts*, with a **Send test alert** button.
- With no channel configured, alerts are still logged (status `unconfigured`) and the exact missing variable is reported in the dashboard and in the API response.
- Cloudflare Workers cannot open SMTP port 25/587, which is why delivery is HTTP-only.

## Troubleshooting: "Unable to reach the provider endpoint"

That message means **no HTTP response was received at all** — DNS, TCP, TLS or request construction failed before the provider could answer. It is never a spent quota: a quota rejection is a real HTTP response (`429`, `402`, `RESOURCE_EXHAUSTED`) and is classified as *Out of tokens* / *Rate limited* instead.

Free tiers also do not share one reset clock, so "it resets at midnight" is not a valid assumption:

| Provider | Reset behaviour |
| --- | --- |
| Groq | per-minute rate window **and** a daily token/request cap |
| Google Gemini | daily quota resets at midnight **Pacific Time**, not UTC |
| Cloudflare Workers AI | daily free neuron allowance resets **00:00 UTC** |
| OpenRouter `:free` models | dynamic throttling, not a fixed daily counter |
| NVIDIA NIM | rolling **~40 requests/minute**, no published daily counter |
| SambaNova / Z.AI | per-account limits that change without notice |

What to do when a provider goes unreachable:

1. **Read the badge.** The adapter now records the real exception (`TypeError: Invalid value`, `getaddrinfo ENOTFOUND …`, `Network connection lost`, …) instead of one opaque sentence. Long text wraps on mobile.
2. **Probe the transport directly.** While signed in, open `/admin/providers/<providerId>/diagnose`. It performs one plain `GET` against the base URL (`/models`) without touching health, cooldowns or usage, and returns `reachable`, `status`, `latencyMs`, the raw body or the exact exception plus a hint.
3. **Fix the usual causes.** A key with a trailing newline, zero-width character or a pasted `Bearer ` prefix; a base URL missing `https://` or missing the API path (`/openai/v1`, `/api/v1`, `/api/paas/v4`, `/client/v4/accounts/<id>/ai/v1`); a region where the provider is blocked.
4. **Press Test.** The adapter normalises the base URL (adds the scheme, drops trailing slashes), strips control/zero-width characters from the key, follows redirects instead of rejecting them, retries once on a dropped connection, and only then records a failure.

## Routing observability

Every completion response carries the routing decision, so any client can audit failover:

```bash
curl -i "$AI_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'
```

```text
x-routed-provider: cerebras
x-routed-model: llama-3.3-70b
x-fallback-count: 2
x-route-latency-ms: 812
retry-after: 45            # only when the whole pool is exhausted (503)
```

The same headers are sent with `stream: true`, and the admin chat view shows a per-message routing trace with the failure reason for each skipped model. `GET /v1/models` lists `auto`, `auto-fast`, `auto-reasoning` plus every configured model with `health`, `status_message` and `available`.

## Provider onboarding and key hygiene

- Adding a provider runs a real one-line completion against the first model on save. Success marks the connection `healthy` and it can route immediately; failure stores the exact diagnostic badge and keeps it out of rotation.
- Rotating a key resets the connection and its models to healthy, then re-tests. A failed re-test leaves the provider paused rather than silently serving 401s.
- Give each provider connection its own dedicated API key instead of sharing one key between several tools. Shared Gemini keys in particular hit a single free-tier request/token bucket, which looks like your router "breaking" when another tool is busy. Create a dedicated key in Google AI Studio for this router, and a separate one per heavy mini-project.
- Free-tier quotas are per provider project/account and change without notice. Verify current terms; do not add paid fallbacks unless `ALLOW_PAID_PROVIDERS=true`.

## Database migrations (SQL)

Run the bundled runner:

```bash
npm run db:migrate
```

Or paste the SQL into the Neon SQL Editor (`apps/api/migrations/`, oldest first). `0002_personal_unlimited_and_alerts.sql` is idempotent and:

1. adds per-model `health`, `status_message`, `last_error`, `failure_count`, `last_success_at`;
2. defaults provider connections to `healthy` so existing rows route immediately;
3. adds `api_clients.unlimited` (default `TRUE`) and zeroes the stored rate/token caps for Fire Counsel and every unlimited client;
4. creates `admin_alerts` plus its deduplication indexes;
5. records the migration version in `schema_migrations`.

### Revoking client keys and issuing a new one

`scripts/sql/reset-and-reissue-keys.sql` holds the copy-paste SQL for the Neon SQL Editor, in escalating order:

- **A — revoke only.** `DELETE FROM api_clients;` Keys stop working immediately (401); usage history is kept with `client_id = NULL`.
- **B — fresh start (recommended).** Revokes keys and clears tasks, attempts, checkpoints, events, requests, usage, alerts and audit rows. Provider pool and upstream keys are untouched.
- **C — full wipe (destructive).** `TRUNCATE ... CASCADE` over every table including `provider_connections` / `provider_models`; every provider and upstream key must be re-added afterwards.
- **D — issue a new Fire Counsel key from SQL.** `api_clients.key_hash` is `sha256_hex(raw_key)`, so a key minted in SQL is only valid if you hash the exact string you hand to Fire Counsel. Run `D1` (shows the plaintext key), then `D2` with that value pasted over `PASTE_KEY_HERE`. `pgcrypto` provides `digest()`.

The dashboard alternative (**API Access → Create key**) is equivalent and simpler: it generates `vst_…`, stores the hash and shows the key once, with `unlimited` forced on for any client named "Fire Counsel".

## Provider setup

The admin UI includes convenient presets for common services, but exact free-tier access, model identifiers, rate limits, and terms can change. Select the adapter and enter the model IDs available on the account you control. Use **OpenAI-compatible API** for compatible endpoints (including custom/free APIs not listed in the presets) or **Google Gemini API** for Gemini's native API. Adding another provider family requires implementing the small `ProviderAdapter` interface in `apps/api/src/providers/`.

The router only considers connections marked **Authorized free-tier connection**. Unchecked connections are intentionally excluded. The software does not cycle accounts, bypass quotas, or decide that a provider/model is free on your behalf; configure only keys and usage permitted by the provider's current terms.

## API behavior and important limits

- `POST /v1/chat/completions` accepts text `messages`, `model`, `temperature`, `max_tokens`, and `stream`. `stream: true` returns SSE framing after a complete provider response has been buffered. This deliberately avoids mixing partial output from different providers; it is not token-by-token upstream streaming yet.
- `POST /v1/tasks` returns a persistent task record. Poll `GET /v1/tasks/:id`; inspect `GET /v1/tasks/:id/events`; resume recoverable work with `POST /v1/tasks/:id/resume`; cancel with `POST /v1/tasks/:id/cancel`.
- Provider failover is attempted before a response is emitted, with a 30-second timeout per attempt (`MODEL_TIMEOUT_MS`). Safety refusals stop failover. 429 cooldowns apply to the specific model; upstream 5xx/timeouts cool down the provider connection.
- Responses include `X-Routed-Provider`, `X-Routed-Model`, `X-Fallback-Count` and `X-Route-Latency-Ms`. A fully exhausted pool returns `503` with `Retry-After` and triggers an admin alert email.
- A task can hand off at most four times. Checkpoints preserve completed text and provider attempt history. A different model may still repeat part of a sentence, so output should be reviewed for high-stakes use.
- Text chat is implemented first. Image inputs, provider-native token streaming, embeddings, tool/function calling, user registration, and multi-tenant admin roles are not part of this initial MVP.
- A successful health check confirms the process is responding; configure a real Neon database before using protected routes.

## Commands

```bash
npm run typecheck
npm test
npm run build
npm run db:migrate
```

See [Architecture](docs/ARCHITECTURE.md) and [Security notes](docs/SECURITY.md) for more detail.
