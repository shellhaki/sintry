# Sintry design

One page of visual identity. The full logo system and usage rules live in
[`brand/`](brand/README.md) and [`brand/USAGE.md`](brand/USAGE.md).

## The mark

The Sintry eye: broken concentric rings around a single solid point. The rings are retention layers —
24 hours, 7 days, 4 weeks, 6 months — each one watched in turn; the gaps are the moments between
backups; the center point is the verified copy, the one thing Sintry exists to prove. It reads as
radar, as an eye, and as a target, which is the whole product in one shape: watch, verify, know.

It is deliberately not a database cylinder, a shield, or a cloud. Those are the category clichés,
and Sintry's promise is not storage — it is proof.

## Color

| Token | Hex | RGB | Use |
|---|---|---|---|
| Sintry Lime | `#A3E635` | 163, 230, 53 | The mark on dark, primary accent, verified/healthy states |
| Deep Lime | `#4D7C0F` | 77, 124, 15 | The mark and accent text on light backgrounds |
| Ink | `#0B0F0A` | 11, 15, 10 | Dark background, text on light |
| Paper | `#F7F8F2` | 247, 248, 242 | Light background, text on dark |
| Grey | `#6B7280` | 107, 114, 128 | Greyscale mark, secondary text |

Lime is a signal color, not a decoration: it means *watched and verified*. Reserve it for the mark,
primary actions, and healthy states. Failure and warning states need their own colors and must never
borrow the lime.

Dark is the primary presentation. Light versions exist for documents, light UIs and print, and use
Deep Lime so the mark keeps its contrast.

## Type

The wordmark is lowercase `sintry` in a bold grotesque sans, letters outlined as paths in every
asset — never live text. Product UI type is **Inter** (variable, self-hosted, cv11/ss01 alternates)
for interface text with **JetBrains Mono** for anything machine-shaped: connection strings,
checksums, timestamps, sizes, job IDs. Numbers in Sintry are evidence; set them like it —
tabular figures in every table.

## Which version where

| Situation | Asset |
|---|---|
| Website header, dark | `brand/logo/lockup-horizontal-transparent-dark.svg` |
| Website header, light | `brand/logo/lockup-horizontal.svg` |
| README, docs hero | `brand/logo/readme-hero.svg` |
| Favicon | `public/favicon.svg` (small-size cut on a dark tile) |
| App icon | `brand/logo/app-icon.svg` |
| Avatar / profile picture | `brand/logo/avatar.svg` |
| Social / OG image | `brand/logo/og-image.svg` |
| One-color print, stamps, engraving | `brand/logo/symbol-mono-black.svg` or `-white.svg` |
| Inline in UI at small sizes | `brand/logo/symbol-small.svg` |

## Surfaces (v9)

v8's Neon color scheme and hero stay; below the hero every landing section is
a living product visual, never a plain text block: animated verification
pipeline (dump → encrypt → scratch restore → proof) with tabbed proof card and
Passed stamps, interactive direct-vs-pooler connection toggle, encryption
envelope + bucket objects, retention rings that highlight per tier, signed
webhook/email alert mocks, syntax-colored code steps, and a comparison table.
Motion is CSS/SVG/JS only, pauses offscreen, and is static under
prefers-reduced-motion.

## Surfaces (v8)

At Haki's direction (2026-12-21) the landing and non-dashboard pages replicate
Neon's design system element by element, with Sintry's own name, mark, copy and
product visuals in each equivalent slot: near-black green canvas (`#020604`),
surfaces `#111315`/`#151617`/`#18191b`, hairline `#303236`, text ramp
white/`#c9cbcf`/`#afb1b6`/`#797d86`, green accent `#00e599`/`#34d59a`, pale mint
`#e4f1eb` reset section for verification, Inter display at weight ~450 with
-0.04em tracking, mono uppercase eyebrows with triangle markers, numbered ghost
sections, pill CTAs, sharp-cornered mono fragments, 4-6px radius, no shadows.
The dashboard replicates Supabase Studio element by element: flush shell, 256px
sidebar, 30px nav rows, 48px breadcrumb header, h-8 controls, 6px radius,
surface/border/foreground ramp, brand green `#3ecf8e` for primary actions and
the verified signal. No Neon or Supabase text, logos or images are used.
(Supersedes v7 Matcha Mesh and v6 Raycast directions.)

## Motion

The mark's motion verb is **orbit and settle**: the rings rotate at slightly different speeds, gaps
passing each other, then settle into alignment around the center point — a backup completing and
verifying. A pulse from the center point means a verification just passed. Motion is a second life
for the mark; the static frame stands on its own at every size, down to 16 px.

## Surfaces (v12)

Landing replicates supabase.com's structure/style slot-for-slot (measured
2026-12-21): light `#fdfdfd` canvas, white hairline cards (r16), bright
green `#3ecf8e` primary with dark text, `#0e7e4e` green text on light,
Inter 450/15px, 1280 container, 56px sticky nav, 46px two-tone hero,
7-card bento, logo band, tabbed dashboard showcase, provider code window,
examples, honest use-case accordion (no fabricated testimonials),
principles wall, open-source dot-matrix eye, final CTA, rich footer with
security strip. Generated hero/vault imagery removed; mark recolored
`#3ecf8e`. Dashboard stays dark Studio but restructures: Overview metrics
is the first view (`#/`), Databases moves to `#/databases`, secondary
sidebar groups (Watch / Respond / Workspace / Your databases) collapse
with persisted state. (Supersedes v10 landing / v11 nav order.)
Forms never change page (v12): a sheet system — right slide-in drawer for
long forms (connect database, add bucket, edit policy), centered modal
for short forms (webhook, rename, restore, delete) — backdrop blur/fade,
`cubic-bezier(.22,1,.36,1)` spring, focus trap, Esc/backdrop close,
focus return, reduced-motion safe. `#/connect` remains a fallback route
rendering the same form.
