# Security notes

## Secrets and keys

- Provider API keys are encrypted with AES-256-GCM using a 12-byte random nonce, a versioned envelope, and authenticated additional data. The 32-byte encryption key is an environment secret and is never stored in PostgreSQL.
- Victorious client API keys are generated with 256 bits of random entropy, shown once, and stored only as SHA-256 hashes. SHA-256 is appropriate here because generated keys are high entropy; do not reuse this design for human passwords.
- Dashboard login uses one administrator password supplied as a hosting secret. Successful login returns a signed (HMAC-SHA-256), expiring, HTTP-only cookie with `SameSite=Lax`; HTTPS deployments mark it `Secure`. Sessions are verified with `crypto.subtle.verify` (constant-time) and the cookie value is length-capped before parsing.
- Login is rate limited per client IP (10 attempts per 5 minutes, reset on success), and every state-changing admin request with an `Origin` header must match the request origin (CSRF defence). Passwords are compared as SHA-256 digests so the comparison length never leaks.
- Provider base URLs are validated before storage: HTTPS only (HTTP permitted for `localhost` in development), and private, loopback, link-local, CGNAT, benchmark, multicast, IPv4-mapped IPv6 (including `::ffff:7f00:1`), `.internal`, `.local` and `.localhost` hosts are rejected. Outbound provider calls use `redirect: 'error'` so an upstream redirect cannot downgrade the request to a private address.
- Never log the provider key, send it to a browser, or commit `.env` files. Provider keys are not included in admin responses.

## Routing controls

- Only connections explicitly marked as free-tier and enabled are candidates.
- Do not mark a provider as free unless its current terms/account plan authorize that usage. Free quotas are not guaranteed by this code.
- 429 responses cool down the affected model (not all models on the account). 5xx/timeouts cool down the provider connection; rejected credentials quarantine the connection until corrected and tested.
- A safety refusal is returned without trying another provider. Streaming is buffered before the response is sent so a failed provider's partial output is never stitched into another provider's stream.
- A model that does not answer within `MODEL_TIMEOUT_MS` (default 30 seconds) is marked `Stuck / not responding`, cooled down, and skipped so the next model can serve the request. Failover is verified by automated tests for 429, invalid-key, timeout and streaming paths.
- This deployment is a personal router: client keys are **unlimited by default** (`unlimited = true`, zeroed caps) so Fire Counsel and its mini-projects are never throttled by this gateway. Optional per-client caps can still be enabled explicitly, and are then enforced with per-minute counts plus daily/monthly token sums computed in SQL. Paid providers are not eligible by default.

## Deployment

Set `DATABASE_URL`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`, and `CREDENTIAL_ENCRYPTION_KEY` as hosting secrets. Use TLS to Neon. Back up the encryption key securely: losing it makes stored provider credentials unreadable. Rotating it requires a controlled re-encryption migration.

## Exhaustion alerts

- When every eligible model is exhausted or failing, the router emails the administrator (default `hillarymmaka@gmail.com`) through Resend, Brevo, or a generic webhook — all HTTPS-only APIs, because Cloudflare Workers cannot open SMTP ports.
- Alert contents include provider/model identifiers and the recorded diagnostics. They never include provider API keys, client keys, or message bodies.
- Alerts are deduplicated for 30 minutes per route and recorded in `admin_alerts` (subject, body, channel, status, error) so delivery problems are auditable. The admin console can send a test alert, which is also recorded.
- Keep `RESEND_API_KEY` / `BREVO_API_KEY` / `ALERT_WEBHOOK_URL` in the hosting secret store. A webhook URL is effectively a credential: anyone holding it can post to that endpoint.

## Operational notes

Before production launch, add backups/restore tests, provider-specific usage reconciliation, distributed concurrency limits, and end-to-end load/security testing. The single-admin password flow is intentionally an MVP, not a public multi-tenant identity system.
