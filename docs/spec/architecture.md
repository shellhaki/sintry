# Architecture

Purpose: describe the system shape — control plane, workers, queue, scheduler, and storage —
and the constraints that forced it.

## Shape

The control plane queues jobs. Backup workers dump the customer database over a read-only
role and upload encrypted backups. Verify workers restore each backup into a scratch Postgres
and report the result.

```text
Dashboard / API (Hono on Cloudflare Workers)
        |
        v
Control-plane Postgres (Neon)  -- job queue (SKIP LOCKED) --+
        ^                                                    |
        | results, manifests, health                         v
        |                                          Backup workers (Docker, Bun)
        |                                          Verify workers (Docker, Bun)
        |                                                    |
        +------------------  Object storage (managed or customer S3 bucket)
```

## Stack

The stack is TypeScript end to end, with Neon Postgres for the control plane and Cloudflare
for the API and storage.

| Layer | Choice |
|---|---|
| Language and runtime | TypeScript, on Bun for workers and local development |
| API | Hono on Cloudflare Workers |
| Validation and contracts | Zod schemas shared by the API, job payloads, workers, and the backup manifest |
| Control-plane database | Neon Postgres, reached from Workers through the `@neondatabase/serverless` driver |
| Job queue and scheduling | Postgres queue with `SKIP LOCKED`, plus a Cron Trigger as the scheduler tick |
| Backup storage | S3-compatible object storage (Sintry-managed or the customer's own bucket) |
| Backup and verify workers | Bun services in Docker with `pg_dump` and `pg_restore` per supported major version |
| Encryption | AES-256-GCM through Web Crypto, master key as a Workers secret, `age` for customer-held keys later |
| Dashboard | A single-page app served from Workers static assets |
| Email and webhooks | A transactional email provider plus signed webhooks |

## Why the workers are not on Workers

Cloudflare Workers cannot run `pg_dump` or `pg_restore`, which are native binaries with long
runtimes. The backup and verify workers therefore run as Bun services in containers, and
everything else stays on Cloudflare.

| Option | Fit |
|---|---|
| A small VPS running Docker and Bun | Best for the MVP: predictable, with no time limit on long dumps. Workers claim jobs directly from the Postgres queue |
| Cloudflare Containers | Keeps everything on one platform. Check current availability, pricing, and limits for long-running jobs before relying on it |

**Open question:** which region to run workers in first (see
[build-plan.md](build-plan.md#open-questions)). Worker egress IPs must be publishable so
customers can allowlist them; see
[backup-and-verification.md](backup-and-verification.md#provider-gotchas).

## Control plane notes

- The `@neondatabase/serverless` driver sends single queries over HTTP and uses WebSockets
  for interactive transactions and sessions. Use a WebSocket Pool or Client where a
  transaction needs several steps.
- The API uses Neon's pooled connection string. Workers use a direct connection.
- Workers are long-lived, so they use a regular TCP Postgres client (Bun's built-in client
  or `postgres`), not the serverless driver.
- Backup files live in object storage, never in the control-plane database. The control
  plane stores metadata and manifests only (see [data-model.md](data-model.md)).
- Neon can suspend an idle database, which adds a short delay to the first query after a
  quiet period. Check the effect on dashboard load times.
- Check driver behaviour and Neon limits against current documentation before launch.
- Sintry backs up its own control-plane database with itself and keeps a second export
  elsewhere, so the two never depend on each other.

## Job queue

A Postgres job queue using `SELECT ... FOR UPDATE SKIP LOCKED` is enough for the MVP, so
Cloudflare Queues is not needed. Job types are backup, verify, and prune; the schema and
states are in [data-model.md](data-model.md#jobs).

- Workers claim jobs directly from the queue; a claimed job must not be claimable twice.
- Each job runs in a fresh container with an ephemeral disk that is wiped afterwards.
  Workers never share tenants (see [security.md](security.md#isolated-workers)).
- Failed jobs retry with backoff; a backup that still fails after retries raises an alert
  (see [backup-and-verification.md](backup-and-verification.md#alerts)).

## Scheduler

A Cron Trigger ticks the scheduler. On each tick, the scheduler enqueues a job for every
database that is due, subject to the load guards below. Turning on watch enqueues the first
backup and its verification immediately, without waiting for a tick.

### Keeping load on the customer database low

- One dump at a time per database. If the previous one is still running, the next is skipped
  and flagged.
- The minimum interval is at least three times the last dump duration, so a slow dump never
  causes back-to-back runs. This is the "honest frequency" rule from
  [product.md](product.md#differentiators): the advertised interval adapts to measured size.
- Dumps use a read replica or secondary compute when the provider offers one.
- Start times get random jitter so many customers do not hit a provider at the same moment.
- The dashboard shows measured dump duration and size, so users see what their interval costs.

## Retention

Default retention shape (plans change the numbers, not the shape):

- Keep every backup for 24 hours,
- then one per day for 7 days,
- one per week for 4 weeks,
- one per month for 6 months.

Pruning runs as a job. A backup must never be deleted before a newer verified backup exists
for that database; see [security.md](security.md) and the risk notes in
[build-plan.md](build-plan.md#risks).

## Verification placement

Verification is a separate job from backup, queued when a backup completes. A verification
worker starts a throwaway Postgres container matching the backup's major version (14–19),
restores into it, runs checks, and destroys the container and all decrypted data. Details in
[backup-and-verification.md](backup-and-verification.md#verification).
