<p align="center">
  <img src="brand/logo/readme-hero.svg" alt="Sintry — verified Postgres backups, in storage you control" width="100%">
</p>

<p align="center">
  <strong>Backups that live inside your database provider do not protect you from the provider.</strong><br>
  Sintry keeps a second, encrypted, restore-tested copy in storage you control.
</p>

<p align="center">
  <a href="SPEC.md">Specification</a> ·
  <a href="docs/spec/build-plan.md">Build plan</a> ·
  <a href="docs/spec/security.md">Security model</a> ·
  <a href="brand/README.md">Brand assets</a> ·
  <a href="DESIGN.md">Design</a>
</p>

<p align="center">
  <a href="https://github.com/shellhaki/sintry/actions/workflows/ci.yml"><img src="https://github.com/shellhaki/sintry/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

---

## What Sintry is

Sintry is a hosted backup service for Postgres. You connect a database — on Neon, Supabase, or any
Postgres host — switch on watch, and Sintry backs it up on a schedule, encrypts every copy, stores it
independently of the database provider, and then proves the backup works by restoring it into a
scratch database. If a backup fails, runs late, shrinks suspiciously, or fails verification, you hear
about it before you need it.

The name is the product: Sintry watches the thing nobody watches.

## Why it exists

| What people rely on today | Where it breaks |
|---|---|
| Provider built-in backups and branching | Same account, same vendor. An account lockout, billing suspension, provider failure or deleted project takes the backups with it. |
| Cron plus `pg_dump` scripts | Silent failures. Nobody tests the restore, nobody watches the job, and the first real test is the incident. |
| General hosted backup tools | Broad scope, backups rarely verified, not built around Neon and Supabase connection quirks. |

## How Sintry is different

1. **Every backup is restored automatically**, and the result is reported. A backup that has never
   been restored is a hope, not a backup.
2. **Provider independence.** Copies can sit in your own S3-compatible bucket, under credentials you
   control.
3. **Honest frequency limits.** The backup interval adapts to database size instead of promising a
   number a dump cannot deliver.
4. **First-class Neon and Supabase handling**, including the connection gotchas that quietly break
   naive `pg_dump` setups.

## How it works

```mermaid
flowchart LR
    DB[(Your Postgres<br/>Neon · Supabase · any host)] -->|read-only role| BW[Backup worker<br/>streamed pg_dump]
    BW -->|compress + encrypt| ST[(Storage you control<br/>S3 · Backblaze B2 · your bucket)]
    ST --> VW[Verify worker<br/>scratch restore]
    VW -->|pass / fail| CP[Control plane<br/>health, alerts, audit log]
    CP -->|email · webhook| YOU[You]
```

1. Create a project and paste a connection string, or pick a provider and follow its guide.
2. Sintry tests the connection and reports the Postgres version and database size.
3. Choose an interval and retention, and where backups are stored.
4. Turn on watch. The first backup and its verification run immediately.
5. The dashboard shows backup history, verification status and alerts from then on.

## MVP scope

Postgres 14–17 only. Scheduled `pg_dump` backups from 15-minute intervals, Sintry-managed or
bring-your-own S3-compatible storage, scratch-restore verification, email and webhook alerts, and
download or restore into a new database.

Explicitly out of the MVP: general monitoring, MySQL and MongoDB, and point-in-time recovery — PITR
arrives in phase 3 via logical replication. The full scope, with the reasoning, is in
[`docs/spec/product.md`](docs/spec/product.md).

## Stack

TypeScript end to end.

| Layer | Choice |
|---|---|
| Language and runtime | TypeScript, on Bun for workers and local development |
| API | Hono on Cloudflare Workers |
| Validation | Zod schemas shared by the API, job payloads, workers and the backup manifest |
| Control-plane database | Neon Postgres, reached from Workers through the serverless driver |
| Job queue and scheduling | Postgres queue with `SELECT ... FOR UPDATE SKIP LOCKED`, plus a Cron Trigger as the scheduler tick |
| Backup storage | S3-compatible object storage, Sintry-managed or the customer's own bucket |
| Backup and verify workers | Bun services in Docker, with `pg_dump` and `pg_restore` per supported major version |
| Encryption | AES-256-GCM through Web Crypto, master key as a Workers secret |
| Dashboard | A single-page app served from Workers static assets |

Cloudflare Workers cannot run `pg_dump` or `pg_restore`, so the backup and verify workers run as
containerised Bun services and everything else stays on Cloudflare. Details and trade-offs:
[`docs/spec/architecture.md`](docs/spec/architecture.md).

## Repository map

```text
.
├── SPEC.md                  Start here: the whole spec on one page
├── docs/spec/               Product, architecture, data model, pipeline,
│                            verification, security, API, build plan
├── brand/                   Logo system: every variant, usage rules, export script
├── public/                  Assets the app serves as-is (favicon, brand SVGs)
├── .hstack/ui/logo/         Logo working files: brief, concepts, final set
└── DESIGN.md                Visual identity in one page
```

## Start building

The backend is built: Hono + Bun + Zod API for Cloudflare Workers, plus Bun backup/verify
workers, and the dashboard SPA in `ui/` (vanilla TypeScript, served same-origin by Workers
static assets). See [`docs/backend.md`](docs/backend.md) to run and deploy it. The rough solo order is eight weeks to billing, hardening and a
private beta with five users:

1. **Week 1** — schema, auth, API skeleton, job queue
2. **Week 2** — connect a database, connection test, encrypted credential storage
3. **Weeks 3–4** — backup worker, streaming encryption, upload, manifests
4. **Week 5** — scheduler, intervals, load guards, retention pruning
5. **Week 6** — verification worker with scratch restores
6. **Week 7** — dashboard, alerts, Neon and Supabase guides
7. **Week 8** — billing, hardening, private beta

Before building, the validation steps in [`docs/spec/build-plan.md`](docs/spec/build-plan.md) come
first: talk to five developers running production Postgres on Neon or Supabase, and hand-run the
pipeline once against a real Neon database, timing dump and restore.

Secrets are managed in [Envi](https://envisecrets.com), not in a committed `.env` file. The backend's
required and optional secret names are declared there as requests; fill them in Envi's
Dashboard → Secrets for the Sintry project's `default` environment.

## Status

Backend and dashboard implemented and test-covered; not yet deployed. Real Neon, a live backup against a
customer database, and the Cloudflare deploy are still to verify once secrets are filled in Envi.
Pricing in the spec is a hypothesis to test with the first ten users, not a published plan.

## Brand

The mark is the Sintry eye: broken concentric rings — retention layers, watched in turn — around a
single verified point. Lime on near-black, with a full set of variants for light, dark, mono,
favicon, app icon, avatar and social use in [`brand/`](brand/README.md). Usage rules are in
[`brand/USAGE.md`](brand/USAGE.md).
