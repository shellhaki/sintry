# Build Plan

Purpose: sequence the work — validation first, then the eight-week build order — and record
risks, open questions, and how the first users arrive.

## Validation before building

From the plan; still open as of the spec date. Do these before committing to the build order
below, because the answers can change the scope (especially storage and pricing).

- [ ] Talk to five developers on Neon or Supabase about how they back up today.
- [ ] Ask whether they would give a read-only role to a hosted tool, and what they would pay
      per database per month.
- [ ] Hand-run the pipeline once against a real Neon database, timing dump and restore.

The hand-run also validates the load guards and interval honesty rules in
[architecture.md](architecture.md#keeping-load-on-the-customer-database-low) with real
numbers instead of guesses.

## Build order

Rough solo estimates from the plan. They assume focused full-time effort; double them around
exams and other commitments.

| Week | Work |
|---|---|
| 1 | Schema, auth, API skeleton, job queue |
| 2 | Connect a database, connection test, encrypted credential storage |
| 3–4 | Backup worker, streaming encryption, upload, manifests |
| 5 | Scheduler, intervals, load guards, retention pruning |
| 6 | Verification worker with scratch restores |
| 7 | Dashboard, alerts, Neon and Supabase guides |
| 8 | Billing, hardening, private beta with five users |

Notes on sequencing:

- The job queue and schema come first because everything else is a job type
  (see [data-model.md](data-model.md#jobs)).
- Verification is week 6, not an afterthought, but it depends on manifests and upload from
  weeks 3–4; do not let the beta start without it, since verified backups are the product.
- The API and dashboard surface to build against is proposed in
  [api-and-dashboard.md](api-and-dashboard.md) and will change as it meets reality.
- Provider guides are part of the product, not documentation chores: the connection test and
  the Neon/Supabase gotcha handling are differentiators (see
  [backup-and-verification.md](backup-and-verification.md#provider-gotchas)).

## Roadmap after the MVP

For orientation; not commitments. Phase 3 uses logical replication, which Neon and Supabase
both offer, to deliver point-in-time recovery without filesystem access. Crash and disaster
recovery then reduce to restoring the latest base dump and replaying the change stream onto
a new host. Phase 4 adds MySQL binlogs and MongoDB oplogs on the same architecture.

## Risks

| Risk | Mitigation |
|---|---|
| Customers hesitate to share production credentials | Read-only role, bring-your-own bucket, clear security page, zero-knowledge option later |
| Frequent dumps load production | Interval floors, skip-if-running, replicas where available, visible cost per interval |
| Verification compute cost grows with database size | Sampled verification for large databases, plan limits |
| Providers change connection behaviour or limits | Provider-specific tests in CI and a documented support matrix |
| Providers ship better built-in backups | Position on independence and verification, not on raw backup features |
| A bug loses or corrupts backups | Checksums on every upload, restore verification, no deletion before the next verified backup |

The security controls behind the first row are specified in [security.md](security.md).

## Open questions

Decide these explicitly and update the spec; do not resolve them silently in code.

- Postgres only for launch, or a second engine soon after?
- Sintry-managed storage in the MVP, or bring-your-own-bucket only?
- Which region to run workers in first?

Related undecided items elsewhere in the spec: final pricing and plan limits
([product.md](product.md#pricing-hypothesis)), worker hosting (VPS vs Cloudflare Containers,
[architecture.md](architecture.md#why-the-workers-are-not-on-workers)), and the exact
row-count tolerance for verification checks
([backup-and-verification.md](backup-and-verification.md#verification)).

## First users

Pricing and go-to-market from the plan. The private beta target is five users in week 8;
pricing is a hypothesis to test with the first ten (see
[product.md](product.md#pricing-hypothesis)).

- Setup guides titled around real searches, such as backing up a Neon database outside Neon.
- Posts in the Neon and Supabase communities and developer circles on X.
- A public backup-health badge for READMEs and status pages.
- A launch post that shows a real restore test, not only a feature list.

## Definition of done for the beta

The private beta is ready when a new user can, without help: connect a Neon or Supabase
database with a read-only role in under five minutes, watch the first backup complete and
pass verification, receive an alert when a backup is deliberately broken, and restore a
backup into a new database. If any of those needs manual intervention, week 8 is not done,
whatever the calendar says.
