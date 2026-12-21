# Backup and Verification

Purpose: specify how backups are taken, proven by restore, handed back, and alerted on —
including the provider-specific traps.

## Backup pipeline

Each backup is a streamed `pg_dump` in custom format, compressed and encrypted on the fly,
so nothing large sits on disk. `pg_dump` reads from one consistent snapshot, so the result is
a coherent database at a single moment.

1. The scheduler enqueues a job when a database is due.
2. A worker opens one connection with short lock and statement timeouts and runs
   `pg_dump --format=custom`.
3. The stream is compressed (gzip first, zstd later) and encrypted with a fresh data key
   per backup.
4. The stream uploads in chunks to S3-compatible storage (Cloudflare R2, S3, Backblaze B2).
5. The worker writes a manifest: size, SHA-256, Postgres version, schema fingerprint,
   duration (see [data-model.md](data-model.md#backup-manifest)).
6. A verification job is queued for the new backup.
7. Retention deletes backups that fall outside the policy.

Load guards (one dump at a time, minimum interval of three times the last dump duration,
jitter, replica preference) are specified in
[architecture.md](architecture.md#keeping-load-on-the-customer-database-low).

## Verification

A backup counts as good only after a scratch restore succeeds, so every backup gets one
automatically.

1. A verification worker starts a throwaway Postgres container matching the backup's major
   version.
2. It downloads and decrypts the backup, then runs `pg_restore` into the container.
3. It runs the checks below and stores the results with the backup record.
4. The container and all decrypted data are destroyed.

| Check | Fails when |
|---|---|
| `pg_restore` exit status | Any error beyond known harmless warnings |
| Object counts | Tables, indexes, or sequences differ from the manifest's schema fingerprint |
| Row-count sanity | Estimated rows per table differ from the source by more than a set tolerance |
| Custom SQL check (later) | A user-defined query returns the wrong result |

Large databases are verified on a sample schedule, for example one backup per day, because a
restore costs far more than a dump. The sampling rule lives in the database's policy
(see [data-model.md](data-model.md#tables)); which backups were verified, and which were
skipped by sampling, must be visible in the dashboard rather than implied.

## Restore options

- Download the backup file.
- Restore into a new database by supplying a target connection string.
- Restore into a scratch database for inspection.
- Restoring over the source database needs a typed confirmation of the database name.

The MVP ships download and restore-into-new-database; scratch inspection and guarded
overwrite follow the same path. One-click restore to a new provider project is later
(see [product.md](product.md#mvp-scope)). Every restore and download is audit-logged.

## Alerts

Sintry watches the health of backups, not the health of the database. That keeps the scope
small and the signal useful.

| Alert | Trigger |
|---|---|
| Backup failed | A backup job ends in error after retries |
| Backup overdue | No successful backup within twice the interval |
| Size anomaly | Backup size drops by more than half versus the previous one |
| Verification failed | A scratch restore fails or a check fails |
| Connection broken | Credentials expire or the host becomes unreachable |

Channels in the MVP are email and signed webhooks; Slack and PagerDuty are later. Alert
state is `open -> resolved` as defined in [data-model.md](data-model.md#alerts).

## Provider gotchas

Each provider gets a short setup guide and a connection test that explains failures in plain
words. The notes below come from the plan and need checking against current provider docs
before launch.

| Provider | Connection to use | Gotchas |
|---|---|---|
| Neon | Direct (non-pooled) connection string | Pooled hosts contain `-pooler` and can break `pg_dump`. Compute may be suspended, and a dump wakes it and uses compute hours. Supports logical replication, which phase 3 relies on |
| Supabase | Direct connection or the session-mode pooler | Transaction-mode pooling does not suit dumps. Direct connections may be IPv6 only on some plans. Files in Supabase Storage are not in the database, so a database backup does not cover them |
| Generic Postgres (RDS, Railway, Render, self-hosted) | Any reachable host with TLS | Customers must allow Sintry's egress IPs. Needs a user with read access to all schemas |

The connection test should detect the common traps (pooled host, transaction-mode pooler,
insufficient privileges, unreachable host) and name the fix, rather than returning a raw
driver error. The MVP must publish a fixed list of egress IP addresses so customers can
allowlist them.

## Read-only backup role

The setup guide asks for a read-only backup role, never the owner account. On Postgres 14
and later, the backup user can be created like this:

```sql
CREATE ROLE sintry_backup LOGIN PASSWORD '<generated>';
GRANT pg_read_all_data TO sintry_backup;
```

See [security.md](security.md#least-privilege) for why this is non-negotiable.

## What "verified" promises

"Verified" means this specific backup was restored into a clean Postgres of the matching
major version and passed the checks above, at the time recorded on the verification. It does
not promise that the source data was correct, that application-level invariants hold, or that
a future restore into a different major version will behave identically. The dashboard and
marketing must use the word in this narrow, true sense; it is the product's credibility.
