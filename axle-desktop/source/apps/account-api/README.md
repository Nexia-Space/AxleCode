# Axle account API

This service owns the application-specific account/profile/device/usage data in MongoDB (MongoDB
Atlas in production). The API verifies Clerk JWTs, with a legacy Neon Auth configuration fallback,
and never receives the database connection string from a browser.

Required environment variables:

- `MONGODB_URI` — server-only MongoDB connection string (`mongodb+srv://…`); a replica set is
  required for the transactional cloud-job ledger.
- `CLERK_ISSUER`; `CLERK_JWKS_URL` and `CLERK_AUDIENCE` are optional.

Existing deployments can instead supply all three legacy variables: `NEON_AUTH_JWKS_URL`,
`NEON_AUTH_ISSUER`, and `NEON_AUTH_AUDIENCE`.

Optional: `HOST`, `PORT`, and `AXLE_ACCOUNT_CORS_ORIGIN`.

## Transactional email

Account emails (welcome, receipts, plan-pass notices, cloud-job results,
schedule failures, usage alerts, and auth-worker events) are sent through
[Resend](https://resend.com). Delivery is best-effort and disabled until
`RESEND_API_KEY` is set, so local and preview deployments never send mail by
accident. The account API keeps Resend credentials server-side; the auth worker
calls its internal `/v1/internal/email/notify` route with the shared
`AXLE_INTERNAL_TOKEN`.

Set the runtime secret once per environment:

```sh
wrangler secret put RESEND_API_KEY
```

Optional overrides (defaults live in `src/email.ts`):

- `AXLE_EMAIL_FROM` — sender address, e.g. `Axle <notifications@heyaxle.click>`
- `AXLE_EMAIL_REPLY_TO` — reply-to and support address
- `AXLE_EMAIL_APP_URL` — base URL used by template CTA links
- `AXLE_EMAIL_LOGO_URL` — public transparent PNG shown in the email header
- `AXLE_EMAIL_API_URL` — Resend API base URL (default `https://api.resend.com`)

The worker cron trigger also scans active plan passes and sends ending/expired
notices; the delivery ledger keeps retries from producing duplicates.

To publish the same templates into the Resend dashboard, the key must have
template access (send-only keys will fail with `restricted_api_key`):

```sh
pnpm --filter @axle/account-api email:templates
```

That upserts and publishes templates named `axle_welcome`, `axle_purchase_receipt`,
`axle_plan_pass_ending`, `axle_plan_pass_expired`, `axle_cloud_job_result`,
`axle_schedule_failed`, `axle_usage_exhausted`, `axle_integration_disconnected`,
`axle_new_signin`, and `axle_account_deleted`.

Run locally with `pnpm --filter @axle/account-api dev`. The service automatically loads the gitignored
`apps/account-api/.env.local` file; use a development database connection for local verification.
Startup ensures every collection index idempotently (`src/mongo.ts`); collections are schema-on-use,
so a fresh database needs no separate schema step.

Device identifiers and session identifiers retain their original account owner. A conflicting or
revoked device registration returns HTTP 409 without returning the existing record. Repeated
registration by its active owner updates that record and preserves omitted metadata. An atomic
session upsert rejects a revoked or differently owned session with HTTP 401 before any protected
account route runs; ordinary traffic cannot clear a revocation marker. No schema migration is needed
for these checks.

The service does not yet expose device/session revocation endpoints or synchronize identity-provider
revocations. Database session revocation applies when the verified token includes `sid`, `sessionId`,
or `session_id`; legacy verified tokens without a session claim still rely on JWT validation and
expiry. Device registration is inventory, not an authorization entitlement, and devices are not yet
bound to account sessions.

Usage events remain authenticated, client-reported telemetry. Their aggregation is atomic and
deduplicates `(userId, eventId)`, but token counts and costs are not authoritative billing values.
Cloud-job credits are a separate, server-owned ledger (`src/cloudMongo.ts`). Bachs checkout and
webhooks are handled under `/v1/billing/*`; paid plans are one-time 30-day passes priced from the
Bachs product catalog (so every one-time corridor enabled on the account can be used), while
recurring subscription webhooks remain supported. Credits purchased there and the plan allowance are
applied to the hosted provider gateway's own balance through its internal credit route
(`src/gateway.ts`), which stays authoritative for model spend. Run-machine hours are a second
server-owned ledger (`axle_run_hour_accounts`): included monthly hours reset per UTC month, purchased
extra hours carry over, sessions auto-stop after ten idle minutes, and top-ups arrive only through
the `run_hours` Bachs webhook.

Focused verification from the monorepo directory:

```sh
vp test run apps/account-api/src/handler.test.ts apps/account-api/src/config.test.ts
```

The ownership tests exercise the real upsert predicates against an in-process
`mongodb-memory-server` instance. They cover cross-account conflicts, repeated registration, revoked
requests across all protected routes, and active sessions without requiring credentials or a server.
The cloud-job suite (`src/cloudMongo.integration.test.ts`) runs a single-node replica set so
transactions, lease fencing, and the credit ledger are exercised for real. Live Atlas behavior and
real Clerk/Neon JWT verification require a configured test deployment and are not covered by these
suites.

## Cloudflare Worker deployment

`src/worker.ts` reuses the same request handlers as the Node server and deploys as the
`axle-account` Worker (`wrangler.jsonc`). The MongoDB driver runs on Workers via `nodejs_compat`,
so there are no bundled migration files; configuration comes from Worker bindings instead of files.

From the repository root:

```sh
pnpm --filter @axle/account-api exec wrangler r2 bucket create axle-cloud-artifacts
pnpm --filter @axle/account-api exec wrangler deploy --dry-run --outdir dist   # bundle check
pnpm --filter @axle/account-api exec wrangler deploy
```

Cloud artifacts use the `AXLE_CLOUD_ARTIFACTS` R2 binding declared in
`wrangler.jsonc`; the target bucket is `axle-cloud-artifacts`. The binding is
required for worker uploads and owner downloads. Without it, cloud job
metadata still works but artifact routes return `cloud_storage_not_configured`
(503). Storage reservations and the plan quota live in MongoDB, while the
verified bytes live in R2. The Node development server does not emulate R2, so
artifact transfer must be verified through `wrangler dev` or a deployed Worker.

Set the runtime secrets once per environment (values from the production GitHub environment):

```sh
wrangler secret put MONGODB_URI
wrangler secret put RESEND_API_KEY
wrangler secret put CLERK_ISSUER
wrangler secret put CLERK_JWKS_URL
wrangler secret put CLERK_AUDIENCE
wrangler secret put AXLE_CLOUD_CONFIG            # JSON from docs/cloud-execution.md
wrangler secret put AXLE_GITHUB_TOKEN            # optional: resolves branch/tag job sources on GitHub
wrangler secret put AXLE_BILLING_CONFIG
wrangler secret put AXLE_BACHS_API_KEY
wrangler secret put AXLE_PRO_BACHS_PRODUCT_ID
wrangler secret put AXLE_RUN_HOURS_BACHS_PRODUCT_ID
wrangler secret put AXLE_PRO_PLUS_BACHS_PRODUCT_ID
wrangler secret put AXLE_ULTRA_BACHS_PRODUCT_ID
wrangler secret put AXLE_CREDITS_BACHS_PRODUCT_ID
wrangler secret put AXLE_BACHS_WEBHOOK_SECRET
wrangler secret put AXLE_GATEWAY_INTERNAL_URL    # gateway origin, no /v1 suffix
wrangler secret put AXLE_INTERNAL_TOKEN          # same value as the gateway's INTERNAL_API_TOKEN
```

`AXLE_PRO_BACHS_PRODUCT_ID` is the required Pro product. The Pro+/Ultra/credits ids remain optional
for existing accounts, and `AXLE_RUN_HOURS_BACHS_PRODUCT_ID` enables extra run-hour top-ups.
`AXLE_TEAM_BACHS_PRODUCT_ID` remains supported as the legacy name for the Pro+ product when
`AXLE_PRO_PLUS_BACHS_PRODUCT_ID` is unset.

The worker reaches the gateway (credit grants) and the auth worker (JWKS) through the
`AXLE_GATEWAY_SERVICE` and `AXLE_AUTH_SERVICE` service bindings in `wrangler.jsonc`. They are
required in production: same-zone worker-to-worker `fetch()` fails with Cloudflare error 1042.
Set up the same binding on the gateway as `ACCOUNT_API_SERVICE` so its plan checks work too.

Non-secret vars (`AXLE_ACCOUNT_CORS_ORIGIN`, optional Bachs redirect/corridor settings) live in
`wrangler.jsonc`. The deployed URL is `https://axle-account.<workers.dev subdomain>`; set the
repository `AXLE_ACCOUNT_API_URL` Actions variable (consumed by release builds as
`VITE_ACCOUNT_API_URL`) to it. The Bachs webhook endpoint is
`https://axle-account.<workers.dev subdomain>/v1/billing/webhook`.

Index creation runs lazily on the first request in each Worker isolate; `createIndex` is idempotent,
so cold starts are safe to repeat.
