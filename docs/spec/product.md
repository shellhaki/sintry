# Product

Purpose: define the problem, the positioning, who Sintry serves, and exactly what the MVP is.

## Overview

Sintry is a hosted service that backs up Postgres databases on a schedule, stores encrypted
copies the customer controls, and proves each backup works by restoring it. Users connect a
database from Neon, Supabase, or any Postgres host, switch on watch, and get independent,
verified backups with alerts when something goes wrong.

## Goals

- Connect a database in under five minutes with a connection string.
- Back up every *x* minutes on small databases, with safe defaults for large ones, without
  noticeably loading production.
- Verify every backup by restoring it into a scratch database.
- Keep copies independent of the database provider.

## Problem

Backups that live inside the database provider do not protect against the provider itself
failing, an account lockout, a billing suspension, or the project being deleted. Sintry keeps
a second, verified copy in storage the customer controls.

| Option today | Weakness Sintry targets |
|---|---|
| Provider built-in backups and branching | Same account and vendor as the database; retention and PITR depend on plan |
| Cron plus `pg_dump` scripts | Silent failures, no restore testing, nobody watches them |
| General hosted backup tools | Broad scope, backups rarely verified, not built around Neon and Supabase quirks |

Provider plan details change often. Check current Neon and Supabase backup limits before
writing marketing copy that compares against them.

## Differentiators

1. Every backup is restored automatically and the result is reported.
2. Provider independence: copies can sit in the customer's own bucket.
3. Honest frequency limits: the interval adapts to database size instead of promising what a
   dump cannot deliver.
4. First-class handling of Neon and Supabase connection gotchas (see
   [backup-and-verification.md](backup-and-verification.md#provider-gotchas)).

## Target users

The first customers are developers and small teams who run production Postgres on Neon or
Supabase and have no tested backup routine.

| User | Need |
|---|---|
| Indie developer or solo founder | A cheap safety net that works without setup effort |
| Small startup team | Proof of backups for customers or investors, alerts when backups fail |
| Agency managing client databases | Many databases in one dashboard, per-client storage buckets |
| Team leaving a provider | A portable, restorable copy to move to another host |

## User flow

1. Sign up and create a project.
2. Paste a connection string or pick a provider and follow its guide.
3. Sintry tests the connection and reports the Postgres version and size.
4. Choose an interval and retention, and choose where backups are stored.
5. Turn on watch. The first backup and its verification run immediately.
6. The dashboard shows backup history, verification status, and alerts.

The proposed API and screens behind this flow are in
[api-and-dashboard.md](api-and-dashboard.md).

## MVP scope

The MVP delivers scheduled, encrypted, verified Postgres backups with alerts, and nothing else.

| Area | In the MVP | Later |
|---|---|---|
| Databases | Postgres 14–17 on Neon, Supabase, generic hosts | MySQL, MongoDB |
| Backup method | Scheduled `pg_dump`, interval from 15 minutes | Logical-replication change stream, PITR |
| Storage | Sintry-managed bucket or customer's S3-compatible bucket | Multi-region copies |
| Verification | Scratch restore and basic checks | Custom SQL checks per database |
| Alerts | Email and webhook | Slack, PagerDuty |
| Restore | Download, or restore into a new database | One-click restore to a new provider project |
| Billing | Free tier and one paid plan | Usage-based plans |

## Non-goals

- General monitoring and metrics. Only backup health is tracked.
- MySQL and MongoDB. Postgres only.
- Point-in-time recovery. It arrives in phase 3 through logical replication.

Later phases, for orientation only: phase 3 uses logical replication — which Neon and
Supabase both offer — to deliver point-in-time recovery without filesystem access, so crash
and disaster recovery reduce to restoring the latest base dump and replaying the change
stream onto a new host. Phase 4 adds MySQL binlogs and MongoDB oplogs on the same
architecture. Neither phase is part of the MVP commitment.

## Pricing hypothesis

**Hypothesis — to test with the first ten users, not a commitment.** Compute for dumps and
verification will cost more than storage, so plans should limit frequency and verification,
not only gigabytes. No prices are set yet.

| Plan | Hypothesis |
|---|---|
| Free | One database, daily backups, 7-day retention, weekly verification |
| Pro | Up to five databases, backups from every 15 minutes, 30-day retention, daily verification, bring-your-own bucket |
| Team | More databases, longer retention, audit log export, zero-knowledge mode |

Zero-knowledge mode is defined in [security.md](security.md#verified-mode-vs-zero-knowledge-mode);
it is a later, paid option, not an MVP feature.

## Validation checklist

Before building, per the plan (tracked in [build-plan.md](build-plan.md#validation-before-building)):

- [ ] Talk to five developers on Neon or Supabase about how they back up today.
- [ ] Ask whether they would give a read-only role to a hosted tool, and what they would pay
      per database per month.
- [ ] Hand-run the pipeline once against a real Neon database, timing dump and restore.
