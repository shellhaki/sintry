# API and Dashboard (Proposed)

Purpose: derive a sensible MVP API surface and dashboard from the user flow, so building can
start. **This document is derived, not from the plan** — the plan defines the flow and the
data model, not endpoints or screens. Treat everything here as proposed and revise freely
during implementation.

## Basis

The surface follows the user flow in [product.md](product.md#user-flow) and the tables in
[data-model.md](data-model.md): orgs and users, databases, storage targets, policies,
backups, verifications, alerts, and audit events. Conventions assumed: JSON over HTTPS,
REST-style resources under `/v1`, session auth for the dashboard, errors in plain words
(especially connection-test failures, per
[backup-and-verification.md](backup-and-verification.md#provider-gotchas)).

## API surface

### Auth and orgs

| Endpoint | Purpose |
|---|---|
| `POST /v1/auth/signup`, `POST /v1/auth/login`, `POST /v1/auth/logout` | Account lifecycle |
| `GET /v1/me` | Current user, org, and role |
| `GET /v1/org`, `PATCH /v1/org` | Org name and settings |
| `GET /v1/org/members`, `POST /v1/org/members/invite` | Membership (owner invites) |

### Databases

| Endpoint | Purpose |
|---|---|
| `POST /v1/databases/test-connection` | Test a connection string before saving; returns Postgres version, size, detected provider, and plain-words failures |
| `POST /v1/databases` | Register a database (provider, encrypted connection string, storage target, policy) |
| `GET /v1/databases`, `GET /v1/databases/:id` | List and detail, including health state (below) |
| `PATCH /v1/databases/:id` | Interval, retention, storage target, pause/resume watch |
| `DELETE /v1/databases/:id` | Stop watching; does not delete backups in a customer bucket |
| `POST /v1/databases/:id/backup-now` | Enqueue an immediate backup (and its verification) |

Turning on watch enqueues the first backup and verification immediately, per the flow.

### Storage targets and policies

| Endpoint | Purpose |
|---|---|
| `GET /v1/storage-targets`, `POST /v1/storage-targets` | List; create managed or bring-your-own (bucket, endpoint, credentials) |
| `POST /v1/storage-targets/:id/test` | Verify write access before a backup depends on it |
| `GET /v1/databases/:id/policy`, `PUT /v1/databases/:id/policy` | Interval floor, retention rules, verification mode (every backup or sampled) |

### Backups, verifications, restores

| Endpoint | Purpose |
|---|---|
| `GET /v1/databases/:id/backups` | History with status, size, duration, verification result |
| `GET /v1/backups/:id` | Detail including manifest fields |
| `GET /v1/backups/:id/verifications` | Verification attempts and per-check results |
| `POST /v1/backups/:id/download` | Short-lived download of the backup file; audit-logged |
| `POST /v1/backups/:id/restore` | Restore into a new database from a supplied target connection string; audit-logged |

Restoring over the source database additionally requires the typed database name in the
request, matching the guard in
[backup-and-verification.md](backup-and-verification.md#restore-options).

### Alerts and webhooks

| Endpoint | Purpose |
|---|---|
| `GET /v1/alerts` | Open and resolved alerts for the org |
| `GET /v1/databases/:id/alerts` | Alerts for one database |
| `GET /v1/webhooks`, `POST /v1/webhooks`, `DELETE /v1/webhooks/:id` | Signed webhook endpoints for alert delivery |
| `POST /v1/webhooks/:id/test` | Send a test event |

Alert rules and triggers are defined in
[backup-and-verification.md](backup-and-verification.md#alerts); the API only exposes them.

### Audit

| Endpoint | Purpose |
|---|---|
| `GET /v1/audit-events` | Connect, backup, restore, and download events for the org |

Export is a Team-tier hypothesis; listing is MVP.

## Health states

One state per database, derived from backups, verifications, and alerts, shown everywhere
the database appears:

| State | Meaning |
|---|---|
| `pending` | Registered, connection test or first backup not yet complete |
| `healthy` | Last backup succeeded and is verified, within twice the interval |
| `degraded` | Backups succeeding but verification sampled, overdue, or size anomaly open |
| `failing` | Backup failed after retries, verification failed, or connection broken |
| `paused` | Watch switched off by the user |

The state must never claim `healthy` on the strength of an unverified backup; that is the
product's core promise (see [product.md](product.md#differentiators)).

## Dashboard screens

A single-page app served from Workers static assets (see
[architecture.md](architecture.md#stack)). Screens map to the flow:

1. **Sign up / log in**, then create a project (org).
2. **Connect a database** — paste a connection string or pick Neon/Supabase/generic and
   follow the provider guide, including the read-only role SQL. Connection test results in
   plain words, with the detected version and size.
3. **Configure watch** — interval (with the honest minimum for this database's measured
   size), retention, storage choice (managed or own bucket, with a write test).
4. **Databases list** — every database with its health state, last backup, last verified
   backup, next due, and measured dump duration and size.
5. **Database detail** — backup history, verification status per backup (including sampled
   skips), alerts, policy editing, pause/resume, backup now.
6. **Backup detail** — manifest, check results, download, restore into a new database.
7. **Alerts** — open and resolved, with the rule that fired and when it cleared.
8. **Settings** — org members, storage targets, webhooks, audit log, billing (free tier and
   one paid plan in the MVP).

The public backup-health badge for READMEs and status pages (see
[build-plan.md](build-plan.md#first-users)) is a read-only view of the health state, not a
separate system.
