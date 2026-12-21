# Spec — Index and Conventions

Purpose: explain how this specification is organised and how to tell a decision from a guess.

## Documents

| Document | Purpose |
|---|---|
| [product.md](product.md) | What Sintry is, who it is for, what the MVP includes and excludes |
| [architecture.md](architecture.md) | System shape: control plane, workers, queue, scheduler, storage |
| [data-model.md](data-model.md) | Tables, relationships, lifecycle states, manifest format |
| [backup-and-verification.md](backup-and-verification.md) | How backups are taken, proven, restored, and alerted on |
| [security.md](security.md) | Trust model and the controls that back it |
| [api-and-dashboard.md](api-and-dashboard.md) | Proposed API and dashboard surface for the MVP |
| [build-plan.md](build-plan.md) | Build order, validation, risks, open questions |

The root [SPEC.md](../../SPEC.md) is the entry point; this folder is the detail.

## Source and status

The source is the Sintry product and build plan dated 20 December 2026. Sintry is pre-build:
no part of this spec describes shipped behaviour. When implementation diverges from the spec,
update the spec in the same change, or the spec stops being trustworthy.

## Requirement language

- **Must** — required for the MVP to be correct or safe. Changing it needs a deliberate decision.
- **Should** — the intended behaviour; deviate only with a recorded reason.
- **May** — allowed, not required.
- Plain descriptive text states a fact about the design or a constraint from outside
  (for example, that Cloudflare Workers cannot run `pg_dump`).

## Decisions, hypotheses, open questions

Three kinds of statement appear in this spec, and they are labelled differently:

- **Decisions** are stated plainly. Example: "Backups use `pg_dump --format=custom`, streamed."
- **Hypotheses** are labelled **Hypothesis** and must be tested before they harden into
  commitments. Pricing is the main one; see [product.md](product.md#pricing-hypothesis).
  No price, limit, or tier boundary in this spec is a promise to a customer.
- **Open questions** are labelled **Open question** and collected in
  [build-plan.md](build-plan.md#open-questions). Do not silently resolve one in code; decide it,
  then update the spec.

Provider behaviour (Neon and Supabase connection details, plan limits) changes over time.
Statements about providers in this spec come from the plan and are marked for re-checking
against current provider documentation before launch. See
[backup-and-verification.md](backup-and-verification.md#provider-gotchas).

## Derived material

[api-and-dashboard.md](api-and-dashboard.md) is derived from the user flow in the plan; the
plan itself does not define endpoints or screens. It is marked as proposed throughout and is
the first thing to revise when implementation starts. The same applies to small elaborations
elsewhere (for example, state names in [data-model.md](data-model.md)): they make the plan
buildable without changing its intent.

## Conventions

- Cross-references use relative links between documents in this folder.
- "Database" means a customer's Postgres database being backed up, unless it clearly means
  Sintry's own control-plane database.
- "Watch" is the product verb for enabling scheduled backups on a database.
- Times and intervals are in minutes unless stated otherwise; sizes are bytes in storage and
  human units in the dashboard.
