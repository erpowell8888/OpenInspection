# Render compatibility feasibility (standalone)

This branch is a technical investigation, not an alternate supported production deployment. The supported production engine currently targets Cloudflare Workers. The local simulator used by the browser test suite is **not** a hardened production hosting stack.

## Isolated runtime probe

The dedicated GitHub Actions job installs and builds the actual application, initializes local D1 with synthetic data only, then starts the compiled Worker through Wrangler in a local Docker sandbox limited to 512 MiB RAM and 0.5 CPU. The host port is bound to loopback. It initializes a synthetic workspace, creates an inspection, stops the container, starts a fresh container on the same persisted local state, and verifies authenticated access to that inspection. It reports the container's peak memory in bytes. A startup failure, failed API check or out-of-memory exit fails the probe. This is deliberately not a public Render service or a production start command. Only synthetic credentials and records are used.

### Memory profiling experiment

The follow-up probe uses the prebuilt Worker, skips redundant Wrangler bundling, caps the Node wrapper's old-space heap at 192 MiB, and limits glibc allocator arenas. It records whole-container peak memory and process RSS at startup and after authenticated writes. The heap cap is not a cap on the whole process or on workerd. The fresh test initializes and writes under 512 MiB. If that fails, a diagnostic control uses 2 GiB **on the GitHub runner only** for initial synthetic setup, followed by a fresh container limited to 512 MiB for reading the saved inspection and creating a second one. The fresh and control runs use independent copies of the migrated local database. A control pass does not make failure of fresh setup a pass, and neither case certifies production.

### Hosted smoke-test diagnostic

The optional separate hosted service is **not an inspection application**. Its build prepares a synthetic database, initializes a test-only workspace on loopback and writes a fake inspection. At instance startup, the real compiled Worker runs locally on `127.0.0.1:8789`, logs in, reads the prior synthetic inspection, creates a second one, and checks both are present. The public port is opened only after the simulator stops; it serves a read-only JSON summary at `/` and `/healthz`, returning 404 for all other routes. No production data, integrations, credentials, notifications, or booking traffic belong in this service.

Commands for an isolated disposable web service (Node 24, free plan, no attached disk):

- Environment: `RENDER_SMOKE_ONLY=1` and `WRANGLER_SEND_METRICS=false`.
- Build: `npm ci --include=dev --prefer-offline --no-audit --no-fund && node scripts/gen-e2e-dev-vars.mjs && npm run build && npm run db:migrate && bash scripts/render-host-smoke.sh seed`
- Start: `bash scripts/render-host-smoke.sh restart`
- Health check: `/healthz`.

The build artifact may contain only throwaway credentials and generated test state. The runtime filesystem can be discarded at any time. The test reports cgroup peak usage if available; a successful health response proves the startup checks completed, not that a production app can safely run within a particular memory limit. A developer client also runs on the constrained machine during the test, unlike the external client in the Docker experiment. No photo or PDF workload is covered.

## Production migration gates

| Subsystem | Existing native contract | Required for a non-Worker production host |
| --- | --- | --- |
| Application and auth | Hono, React Router, ES256 session tokens | Supported runtime, HTTPS and secure-cookie verification, production rate limiting, secret handling, health checks |
| Database | D1/Drizzle | Durable database and schema migrations with integrity and concurrent-write tests |
| Photos / PDF | R2 and Browser Rendering | Persistent binary storage, access control, tested report renderer with realistic photo load and bounded memory |
| Collaborative editor | Durable Objects, WebSockets, Yjs | Reliable reconnect and persistence across server restarts |
| Queues / scheduled work | Cloudflare Queues, scheduled handler, workflow binding | Durable job execution, backoff, restart recovery, cron scheduling and idempotent email/payment operations |
| Existing bookings | Separate legacy SQLite schema | Read-only export and reconciliation, independent staging import, no automatic replay of notifications or charges |
| External services | Native Google Calendar, Resend and Stripe settings | Existing credentials configured privately; real calendar and email test using designated test addresses; payments in test mode |

The simulator's data durability and measured memory use do not establish these capabilities, especially PDF rendering, security, cron and queues. Do not expose it to customers or replace a working service on the basis of this probe. On a 512 MiB plan, a realistic PDF/photo workload also needs a separate measured test. The persistent data path must remain on the attached disk, never the ephemeral filesystem. A cutover needs independently verified backups, migration rehearsal and rollback.

## Configuration and privacy

The booking estimate, native booking and property-lookup flags remain separate opt-ins. The transitional property lookup depends on the legacy exact-match, quota-capped endpoint; it must have a durable replacement before that endpoint is retired. Existing Google OAuth and email credentials are not copied into Git, nor are raw booking databases, customer records, test/live payment secrets or report photos. Only source and synthetic test fixtures belong in this public fork. No commercial service, new account or plan upgrade is provisioned by this job.
