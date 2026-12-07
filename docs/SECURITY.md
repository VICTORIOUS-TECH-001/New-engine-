# Security notes

## Secrets and keys

- Provider API keys are encrypted with AES-256-GCM using a 12-byte random nonce, a versioned envelope, and authenticated additional data. The 32-byte encryption key is an environment secret and is never stored in PostgreSQL.
- Victorious client API keys are generated with 256 bits of random entropy, shown once, and stored only as SHA-256 hashes. SHA-256 is appropriate here because generated keys are high entropy; do not reuse this design for human passwords.
- Dashboard login uses one administrator password supplied as a hosting secret. Successful login returns a signed, expiring, HTTP-only cookie with `SameSite=Lax`; HTTPS deployments mark it `Secure`.
- Never log the provider key, send it to a browser, or commit `.env` files. Provider keys are not included in admin responses.

## Routing controls

- Only connections explicitly marked as free-tier and enabled are candidates.
- Do not mark a provider as free unless its current terms/account plan authorize that usage. Free quotas are not guaranteed by this code.
- 429 responses cool down the affected model (not all models on the account). 5xx/timeouts cool down the provider connection; rejected credentials quarantine the connection until corrected and tested.
- A safety refusal is returned without trying another provider. Streaming is buffered before the response is sent so a failed provider's partial output is never stitched into another provider's stream.
- Each API client has a per-minute request cap plus daily and monthly token caps. These guardrails are conservative request-time estimates backed by persisted usage, not billing guarantees. Paid providers are not eligible by default.

## Deployment

Set `DATABASE_URL`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`, and `CREDENTIAL_ENCRYPTION_KEY` as hosting secrets. Use TLS to Neon. Back up the encryption key securely: losing it makes stored provider credentials unreadable. Rotating it requires a controlled re-encryption migration.

Before production launch, add stronger administrator identity/rate limiting, backups/restore tests, provider-specific usage reconciliation, distributed concurrency limits, and end-to-end load/security testing. The single-admin password flow is intentionally an MVP, not a public multi-tenant identity system.
