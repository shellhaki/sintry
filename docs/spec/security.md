# Security

Purpose: state the trust model plainly and the controls that make it true. Sintry holds
production credentials, so trust is the product; the design limits what a breach of Sintry
could expose.

## Principles

- Least privilege everywhere: read-only database roles, write-only bucket credentials where
  possible, per-job isolation.
- Encryption at rest for credentials and backups, with keys separated from the data they
  protect.
- Independence: a customer who keeps copies in their own bucket is not locked in, including
  if Sintry itself fails.
- Everything sensitive is recorded in an audit log the customer can inspect.

## Least privilege

- The setup guide asks for a read-only backup role, never the owner account. The role
  creation SQL is in
  [backup-and-verification.md](backup-and-verification.md#read-only-backup-role).
- Sintry must never require write access to a customer database for backup. Restore into a
  new database uses a target connection string the customer supplies for that operation.
- The connection test should warn if the supplied role can write, and refuse owner-level
  credentials where that is detectable.

## Credentials at rest

- Connection strings are encrypted with envelope encryption. The master key lives in a
  secret manager or KMS, never in the database or the logs.
- Storage-target credentials are encrypted the same way (see
  [data-model.md](data-model.md#tables)).
- Secrets must not appear in logs, job payloads in plaintext, error messages, or the
  dashboard. Connection-test failures are explained in plain words without echoing the
  credential back.

## Encrypted backups

- Each backup gets its own data key, wrapped by a per-customer key. Encryption is
  AES-256-GCM, applied to the stream as it is produced (see
  [backup-and-verification.md](backup-and-verification.md#backup-pipeline)).
- A wrapped data key is useless without the per-customer key, and neither is stored in
  plaintext alongside the backup object or its manifest.
- Downloads deliver the backup file to the authenticated owner; what the customer does with
  a decrypted dump after that is outside Sintry's control and should be said plainly in the
  product.

## Bring your own bucket

Customers can point Sintry at their own S3-compatible bucket with write-only credentials, so
dumps never sit in Sintry storage. This is the provider-independence differentiator in
[product.md](product.md#differentiators) applied to Sintry itself: the copy survives the
database provider, and it survives Sintry.

**Open question:** Sintry-managed storage in the MVP, or bring-your-own-bucket only? See
[build-plan.md](build-plan.md#open-questions).

## Isolated workers

- Each job runs in a fresh container with an ephemeral disk that is wiped afterwards.
- Workers never share tenants: one customer's dump, decrypted data, or credentials are never
  present in another customer's job.
- Verification destroys the scratch container and all decrypted data when it finishes,
  pass or fail.
- Workers connect out to customer databases from a fixed, published set of egress IPs so
  customers can allowlist exactly those addresses.

## Transport

- TLS only. Connections require `sslmode=require` at minimum, and `verify-full` where the
  provider supports it.
- Webhooks are signed, so receivers can verify that an alert really came from Sintry.

## Audit log

Every connect, backup, restore, and download is recorded in `audit_events` with actor,
action, target, timestamp, and IP (see [data-model.md](data-model.md#tables)). Audit log
export is a Team-tier hypothesis in [product.md](product.md#pricing-hypothesis); recording
the events is not optional at any tier.

## Verified mode vs zero-knowledge mode

A trade-off to decide early, stated honestly:

- **Verified mode (MVP).** Sintry can decrypt a backup inside an isolated worker to restore
  it. This is what makes automatic verification — the core differentiator — possible.
- **Zero-knowledge mode (later, paid).** Backups are encrypted to a customer-held public key
  (`age` is the planned tool; see [architecture.md](architecture.md#stack)), Sintry cannot
  read them, and verification must run in an agent the customer operates.

The MVP ships verified mode. Zero-knowledge mode can follow as a paid option. Marketing must
never imply zero-knowledge properties for verified mode.

## Failure safety

- No deletion before the next verified backup: retention pruning must never remove the last
  verified copy of a database (see [build-plan.md](build-plan.md#risks)).
- Checksums on every upload; a backup whose stored object does not match its manifest
  SHA-256 is treated as failed, not as a backup.
- Sintry backs up its own control-plane database with itself and keeps a second export
  elsewhere, so the two never depend on each other.

## Key rotation and revocation

- Rotating the master key must re-wrap per-customer keys and stored credentials without
  downtime and without decrypting backup objects.
- A customer revoking Sintry's database role or bucket credentials must stop new backups
  cleanly and raise a connection-broken alert, not fail silently.
- Deleting an org must delete its stored credentials and Sintry-managed backup objects, and
  say clearly what remains in a customer-owned bucket (theirs, untouched).
- Suspected credential exposure is treated as an incident: rotate first, investigate second,
  and tell affected customers what was exposed and what was not.
