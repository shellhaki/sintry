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
`SESSION_SECRET` (32+ chars).

Optional: `EMAIL_PROVIDER_API_KEY`, `ALERT_FROM_EMAIL` (Resend-style email),
`STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`,
`STORAGE_SECRET_ACCESS_KEY`, `STORAGE_REGION` (Sintry-managed S3-compatible bucket;
leave empty for bring-your-own-bucket only), `APP_URL`, `SCRATCH_DATABASE_URL`
(worker only: throwaway Postgres for verification restores).
Partial config is an error: the four `STORAGE_*` managed-bucket variables are
all-or-none, and `EMAIL_PROVIDER_API_KEY`/`ALERT_FROM_EMAIL` are both-or-neither.

`SINTRY_ALLOW_PRIVATE_HOSTS=1` is a dev/preview-only escape hatch: it relaxes
the SSRF guards (private/loopback hosts, non-TLS connection strings, http
storage/webhook endpoints) so seeded local databases and buckets keep
working. Never set it in production.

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

## Deploy runbook

Topology (decided 2026-12-21): frontend + docs on Cloudflare, API on
Cloudflare Workers, backup/verify worker in Docker on the boxd machine,
managed bucket on Cloudflare R2. Hostnames for now (real domain later):
frontend `sintry.nikka.boxd.sh`, docs `docs.sintry.nikka.boxd.sh`,
api `api.sintry.nikka.boxd.sh`. Caveat: boxd.sh is not a Cloudflare zone
we control, so those hostnames cannot be Worker custom domains yet —
interim same-origin deploy (workers.dev / boxd proxy) works with the same
code; attach custom domains when a real domain lands in Cloudflare.
Docs ship in the same SPA: `#/docs` everywhere, root experience on
`docs.*` hostnames (hostname routing in `ui/src/main.ts`).

### 0. Merge order (done 2026-12-21)

PR #1 `feat/backend` -> `main`, then PR #2 `feat/ui` retargeted to `main`
and merged. CI green on both. Deploy from `main` only.

### 1. Secrets (Envi -> targets)

Values live in Envi (Sintry / default), filled by Haki. Names:
`DATABASE_URL`, `DATABASE_URL_DIRECT`, `SINTRY_MASTER_KEY`,
`SESSION_SECRET`, `EMAIL_PROVIDER_API_KEY`, `ALERT_FROM_EMAIL`,
`STORAGE_ENDPOINT` (`https://<account-id>.r2.cloudflarestorage.com`),
`STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`,
`STORAGE_REGION=auto`, `APP_URL=https://sintry.nikka.boxd.sh`,
`SCRATCH_DATABASE_URL` (worker only).

### 2. Migrate the control plane

```bash
bun install
# inject DATABASE_URL_DIRECT from Envi into the shell, then:
bun run db:migrate
```

### 3. API Worker (Cloudflare)

```bash
bunx wrangler login
for n in DATABASE_URL DATABASE_URL_DIRECT SINTRY_MASTER_KEY SESSION_SECRET \
         EMAIL_PROVIDER_API_KEY ALERT_FROM_EMAIL STORAGE_ENDPOINT \
         STORAGE_BUCKET STORAGE_ACCESS_KEY_ID STORAGE_SECRET_ACCESS_KEY \
         STORAGE_REGION; do bunx wrangler secret put "$n"; done
bun run build:ui   # assets fallback; split frontend builds separately below
bunx wrangler deploy
```

`wrangler.toml` vars already carry `APP_URL`, `CORS_ALLOWED_ORIGINS`
(docs origin; APP_URL origin is automatic) and `SESSION_COOKIE_DOMAIN=
.sintry.nikka.boxd.sh` for the split. Interim same-origin deploy: clear
`SESSION_COOKIE_DOMAIN` and set `APP_URL` to the origin in use, or login
cookies will be rejected for domain mismatch. Cron trigger `*/5` ships
with the Worker (scheduler tick).

### 4. Frontend + docs (Cloudflare)

```bash
SINTRY_API_BASE_URL=https://api.sintry.nikka.boxd.sh bun run build:ui
# deploy public/ as a static-assets Worker or Pages project, e.g.:
bunx wrangler pages deploy public --project-name sintry
```

Attach `sintry.nikka.boxd.sh` + `docs.sintry.nikka.boxd.sh` when DNS
control exists (real domain in Cloudflare, or boxd subdomain proxies
`boxd machine proxy new docs --port <port>` for preview). The SPA serves
landing, dashboard and docs from one bundle; `docs.*` opens at `#/docs`.

### 5. Worker (boxd machine, Docker)

```bash
docker build -t sintry-worker .
docker run -d --restart unless-stopped --name sintry-worker \
  --env-file <injected-by-envi> sintry-worker
```

Env must include everything in step 1 including `SCRATCH_DATABASE_URL`
(throwaway Postgres for verification restores; one verify at a time).
Publish the machine's egress IPs for customer allowlisting. Never set
`SINTRY_ALLOW_PRIVATE_HOSTS` in production.

### 6. Smoke tests

```bash
curl -s https://api.sintry.nikka.boxd.sh/health
curl -si -X OPTIONS https://api.sintry.nikka.boxd.sh/v1/me \
  -H 'Origin: https://sintry.nikka.boxd.sh' \
  -H 'Access-Control-Request-Method: GET' | grep -i access-control
```

Then in a browser: landing loads, Docs link opens docs, sign in with an
email code, connect a throwaway database, Back up now, confirm the
backup reaches verified, download it, restore it to a scratch target,
and confirm an alert webhook test delivers.

## Not verified yet

- Real Neon control plane (HTTP driver path) and a live `pg_dump`/`pg_restore`
  against a real customer database — tests use fakes/stubs plus a real local
  Postgres for queue/scheduler/migration integration.
- A live S3-compatible bucket (SigV4 is stub-verified with independent signature
  recomputation; do a multipart + presign smoke test against the chosen provider).
- Cloudflare Workers deploy and cron trigger.
- Email delivery (Resend-style API assumed).
- Known limits: test-connection is parse+warnings only (live test deferred to
  worker), credentialed CORS is exact-origin only (APP_URL +
  CORS_ALLOWED_ORIGINS). SSRF guards block private/loopback/metadata IP literals
  and internal names at create and dispatch time, but do not resolve DNS, so
  a public name resolving to a private address (rebinding) is not caught.
  Cooldowns (test-connection, storage/webhook test, download) are in-memory
  per instance; caps and dedupe are enforced in Postgres.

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

## Roles

Enforced server-side on every mutation (UI hides/disables to match):

- **member**: read everything, back up now, own profile.
- **admin**: + connect/patch databases (incl. credential rotation), backup
  policy, storage targets, webhooks, invite/revoke/remove members,
  acknowledge/resolve alerts.
- **owner**: + restore, download, backup manifest, delete database, rename
  workspace, invite/revoke/remove admins.

## Decrypt exit path (no Sintry required)

Every backup object `<key>.dump.gz.enc` has a manifest sidecar next to it in
the same bucket: `<key>.dump.gz.enc.manifest.json` (full manifest incl. the
wrapped per-backup data key — safe in your bucket; it is useless without the
master key). Owners can also fetch it from `GET /v1/backups/:id/manifest`.
With the object, the manifest and your master key:

```bash
SINTRY_MASTER_KEY=<base64 master key> bun run scripts/decrypt-backup.ts \
  --manifest backup.dump.gz.enc.manifest.json \
  --input backup.dump.gz.enc \
  --output backup.dump
pg_restore --dbname=postgres://... backup.dump
```

The tool verifies size + SHA-256 against the manifest before decrypting.
