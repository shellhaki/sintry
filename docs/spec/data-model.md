# Data Model

Purpose: define the control-plane tables, their relationships, lifecycle states, and the
backup manifest. Column lists are the plan's; state names and relationship detail are
elaborated to make them buildable.

## Principles

- The control plane stores metadata only. Backup files live in object storage, never in this
  database (see [architecture.md](architecture.md#control-plane-notes)).
- Connection strings are stored encrypted; see [security.md](security.md#credentials-at-rest).
- Every backup carries a manifest (below) so verification and restore never have to guess
  what a file is.

## Tables

| Table | Key columns |
|---|---|
| `orgs`, `users` | Org name, plan, user email, role |
| `databases` | Org, provider, encrypted connection string, Postgres version, interval in minutes, status |
| `storage_targets` | Org, kind (managed or bring-your-own), bucket, endpoint, encrypted credentials |
| `policies` | Database, retention rules, verification mode |
| `backups` | Database, start and end time, size in bytes, SHA-256, storage object key, status, error |
| `verifications` | Backup, status, duration, check results (JSONB) |
| `jobs` | Kind (backup, verify, prune), payload, run-at, attempts, locked-by, status |
| `alerts` | Database, rule, opened and resolved time, channels notified |
| `audit_events` | Actor, action, target, timestamp, IP |

Notes on individual tables:

- **`orgs` / `users`** — an org owns everything below it. `plan` refers to the pricing
  hypothesis tiers in [product.md](product.md#pricing-hypothesis); plan limits are not final.
  User `role` distinguishes at least owner from member.
- **`databases`** — `provider` is one of Neon, Supabase, or generic. `status` covers at
  least: pending connection test, watching, paused, and connection broken. The measured
  size and last dump duration (used by the scheduler's load guards) belong here or on the
  latest backup; see [architecture.md](architecture.md#keeping-load-on-the-customer-database-low).
- **`storage_targets`** — `kind` is `managed` (Sintry's bucket) or `byo` (the customer's
  S3-compatible bucket). For BYO, credentials should be write-only where the provider allows
  it; see [security.md](security.md#bring-your-own-bucket).
- **`policies`** — one policy per database: backup interval floor, retention rules (the
  default shape is in [architecture.md](architecture.md#retention)), and verification mode
  (every backup, or sampled for large databases).
- **`backups`** — one row per attempted backup, including failures, so history and alerts
  have something to point at. `error` holds the failure reason when `status` is failed.
- **`verifications`** — one row per verification attempt against a backup. `check results`
  is JSONB keyed by check name (see
  [backup-and-verification.md](backup-and-verification.md#verification)).
- **`alerts`** — one row per opened alert, with resolution recorded on the same row.
  Rules are enumerated in [backup-and-verification.md](backup-and-verification.md#alerts).
- **`audit_events`** — append-only. Every connect, backup, restore, and download is recorded.

## Relationships

```text
orgs 1---* users
orgs 1---* databases *---1 storage_targets
databases 1---1 policies
databases 1---* backups 1---* verifications
databases 1---* alerts
databases 1---* jobs        (via payload reference)
orgs 1---* audit_events
```

- A database points at exactly one storage target; an org may have several targets
  (for example, one per client for an agency).
- Deleting a database must not silently delete its backups in a customer-owned bucket;
  retention pruning is the only path that deletes backup objects, and it follows the policy.

## States

### Backups

`queued -> running -> succeeded | failed`

- `succeeded` means the encrypted object and its manifest are fully uploaded and checksummed.
  It does not yet mean verified; that is the verification's state.
- A backup whose verification later fails stays `succeeded` as a backup, with a failed
  verification attached, and raises an alert. Do not rewrite history.

### Verifications

`queued -> running -> passed | failed`

- `passed` requires every check in
  [backup-and-verification.md](backup-and-verification.md#verification) to pass.
- The dashboard's "last verified backup" is the newest backup with a `passed` verification.

### Jobs

`queued -> running -> succeeded | failed`, with `attempts` incremented per try and
`locked-by` naming the worker that claimed the job. Claiming uses
`SELECT ... FOR UPDATE SKIP LOCKED` (see [architecture.md](architecture.md#job-queue)).
A job that exhausts retries ends `failed` and, for backup and verify kinds, feeds the
alerting rules.

### Alerts

`open -> resolved`. An alert resolves when its condition clears (for example, a successful
backup after an overdue alert), not merely when it is acknowledged.

## Backup manifest

Written when a backup completes, stored with the backup metadata, and validated with the
shared Zod schema (see [architecture.md](architecture.md#stack)):

| Field | Meaning |
|---|---|
| Backup ID and database ID | What this file belongs to |
| Start and end time | When the dump ran; the snapshot point is the start |
| Size in bytes | Size of the stored (compressed, encrypted) object |
| SHA-256 | Checksum of the stored object |
| Object key | Location in the storage target |
| Postgres version | Source server major version; selects the verify/restore image |
| Schema fingerprint | Object counts used by verification (tables, indexes, sequences) |
| Dump duration | Feeds the scheduler's minimum-interval rule |

The encryption data key is wrapped per customer and is never stored in plaintext alongside
the manifest; see [security.md](security.md#encrypted-backups).
