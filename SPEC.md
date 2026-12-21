# Sintry — Specification

Sintry is a hosted service that backs up Postgres databases on a schedule, stores encrypted
copies the customer controls, and proves each backup works by restoring it. Users connect a
database from Neon, Supabase, or any Postgres host, switch on watch, and get independent,
verified backups with alerts when something goes wrong.

**Status: pre-build.** This spec is derived from the Sintry product and build plan dated
20 December 2026. Nothing here is shipped yet. Where the plan states a hypothesis or an open
question, the spec labels it as one; where the spec derives detail the plan did not spell out
(notably the API surface), it says so.

## How to read this spec

Start with [product.md](docs/spec/product.md) for what is being built and why, then
[architecture.md](docs/spec/architecture.md) for how it is put together. The remaining
documents go deep on one area each and cross-link to each other. Conventions for requirement
language, decisions, and open questions are in [docs/spec/README.md](docs/spec/README.md).

| Document | Covers |
|---|---|
| [docs/spec/README.md](docs/spec/README.md) | Index, conventions, how decisions and open questions are marked |
| [docs/spec/product.md](docs/spec/product.md) | Problem, positioning, target users, user flow, MVP scope, pricing hypothesis, validation |
| [docs/spec/architecture.md](docs/spec/architecture.md) | Control plane, workers, job queue, scheduler, storage, stack |
| [docs/spec/data-model.md](docs/spec/data-model.md) | Tables, relationships, states, backup manifest |
| [docs/spec/backup-and-verification.md](docs/spec/backup-and-verification.md) | Backup pipeline, scratch-restore verification, restores, alerts, provider gotchas |
| [docs/spec/security.md](docs/spec/security.md) | Trust model, credential handling, encryption, isolation, audit |
| [docs/spec/api-and-dashboard.md](docs/spec/api-and-dashboard.md) | Proposed MVP API surface and dashboard screens (derived, not from the plan) |
| [docs/spec/build-plan.md](docs/spec/build-plan.md) | Eight-week build order, validation, risks, open questions, first users |

## The MVP in one screen

- **Databases:** Postgres 14–17 on Neon, Supabase, or a generic host. Nothing else.
- **Backups:** scheduled `pg_dump` (custom format, streamed), intervals from 15 minutes,
  with the minimum interval adapting to measured dump duration.
- **Storage:** Sintry-managed bucket or the customer's own S3-compatible bucket.
  Every backup is compressed and encrypted (AES-256-GCM) with its own data key.
- **Verification:** every backup is restored into a throwaway Postgres of the matching major
  version and checked; the result is reported. Large databases are verified on a sample schedule.
- **Alerts:** email and webhook when a backup fails, is overdue, shrinks suspiciously,
  fails verification, or the connection breaks.
- **Restore:** download the backup file, or restore it into a new database.
- **Goal:** connect a database in under five minutes with a connection string, and never
  make the customer wonder whether the last backup actually works.

## Non-goals for the MVP

- General monitoring and metrics. Only backup health is tracked.
- MySQL, MongoDB, or any non-Postgres engine.
- Point-in-time recovery. It arrives in phase 3 through logical replication.
- Anything beyond scheduled, encrypted, verified backups with alerts and restore.

See [product.md](docs/spec/product.md#non-goals) for the full list and the reasoning.
