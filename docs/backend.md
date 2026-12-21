# Sintry backend

Hono + Bun + Zod. The API runs on Cloudflare Workers; backup/verify/restore/prune
jobs run in a Bun worker container because Workers cannot run `pg_dump`/`pg_restore`.

## Layout

| Path | What |
|---|---|
| `src/index.ts` | Workers entry: `fetch` (API) + `scheduled` (scheduler tick, cron `*/5`) |
| `src/dev.ts` | Local Bun dev server for the same Hono app |
| `src/api/` | Hono app: auth (email code + session), orgs, databases, storage targets, policies, backups, alerts, webhooks, audit |
| `src/db/` | SQL migrations + Neon (Workers) and TCP (Bun) clients behind one `Db` interface |
| `src/queue/` | Postgres job queue (`SELECT ... FOR UPDATE SKIP LOCKED`), backoff, stale reclaim |
| `src/scheduler/` | Due-database tick, load guards, retention selection |
| `src/crypto/` | AES-256-GCM envelope encryption (strings + chunked backup streams), Web Crypto only |
| `src/storage/` | S3-compatible client, SigV4 via Web Crypto, multipart upload, presigned downloads |
| `src/worker/` | Bun worker: backup, verify, restore, prune, alert dispatch (signed webhooks + email) |

## Secrets (Envi)

Names are declared in Envi (project Sintry, environment `default`). No `.env.example`,
no committed values.

Required: `DATABASE_URL` (Neon pooled, API), `DATABASE_URL_DIRECT` (Neon direct,
workers/migrations/scheduler), `SINTRY_MASTER_KEY` (base64, 32 bytes),
`SESSION_SECRET` (16+ chars).

Optional: `EMAIL_PROVIDER_API_KEY`, `ALERT_FROM_EMAIL` (Resend-style email),
`STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`,
`STORAGE_SECRET_ACCESS_KEY`, `STORAGE_REGION` (Sintry-managed S3-compatible bucket;
leave empty for bring-your-own-bucket only), `APP_URL`, `SCRATCH_DATABASE_URL`
(worker only: throwaway Postgres for verification restores).

## Run locally

```bash
bun install
# export the required names above in your shell (or inject via Envi), then:
bun run db:migrate     # applies src/db/migrations using DATABASE_URL_DIRECT
bun run dev            # API on PORT (default 8787)
bun run worker         # job worker loop; add --once for a single job
bun test               # full suite (Postgres integration tests skip without SINTRY_TEST_DATABASE_URL)
bun run typecheck
```

## Deploy

API (Cloudflare Workers):

```bash
bunx wrangler secret put DATABASE_URL
bunx wrangler secret put DATABASE_URL_DIRECT
bunx wrangler secret put SINTRY_MASTER_KEY
bunx wrangler secret put SESSION_SECRET
# optional secrets the same way
bunx wrangler deploy
```

Run `bun run db:migrate` against the production Neon database before first deploy.

Worker (any Docker host; small VPS for MVP):

```bash
docker build -t sintry-worker .
docker run --env-file <injected-by-envi> sintry-worker
```

The worker needs outbound access to customer databases (publish its egress IPs for
allowlisting) and a scratch Postgres via `SCRATCH_DATABASE_URL`. Verification
currently uses one scratch database, so run a single verify-capable worker until
per-job scratch containers land.

## Not verified yet

- Real Neon control plane (HTTP driver path) and a live `pg_dump`/`pg_restore`
  against a real customer database — tests use fakes/stubs plus a real local
  Postgres for queue/scheduler/migration integration.
- A live S3-compatible bucket (SigV4 is stub-verified with independent signature
  recomputation; do a multipart + presign smoke test against the chosen provider).
- Cloudflare Workers deploy and cron trigger.
- Email delivery (Resend-style API assumed).
- Known limits: no queue heartbeat (stale reclaim at 30 min can duplicate a very
  long dump), test-connection is parse+warnings only (live test deferred to
  worker), no CORS, no org member invites/roles yet.

## Dashboard UI

Vanilla TypeScript SPA in `ui/` (no framework, no extra dependencies), bundled
by `bun run build:ui` into `public/` (`app.js`, `index.html`, `styles.css` —
generated, gitignored). In production, Workers static assets serve it
same-origin with the API (`wrangler.toml` `[assets]`, `run_worker_first` for
`/v1/*` and `/health`), so the session cookie needs no CORS. Locally,
`bun run dev` serves the same files next to the API. Screens: email-code
login, watch-floor overview with health verdicts, connect flow with
provider hints and connection-string warnings, database detail (backups,
verification proof, download, restore, policy), storage targets, alerts,
webhooks, audit log, workspace settings. Healthy is only ever shown for a
restore-verified backup, and lime is reserved for verified/primary actions.
