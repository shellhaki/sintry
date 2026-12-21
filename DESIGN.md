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

## Corners and surfaces (v7)

Landing and non-dashboard pages follow Neon's design language with Haki's Matcha Mesh
gradient: light cream hero (`#F3F0DC`) with ink type over an animated gradient mesh
(`#D4E0A8`, `#C9D98F`, `#A9C46C`, `#7D9C47`; 12s seamless loop, transform-only,
paused offscreen, static under reduced motion), mono uppercase eyebrows, fine grid
lines, then the dark product window below. The dashboard follows Supabase Studio's
structure: flush shell, product-menu sidebar, breadcrumb header, surface/border ramp,
xs/sm density, 6–8px radius, lime only as the verified signal. Copy, mark and visuals
are Sintry's own. (Supersedes the v6 Raycast-gloss direction at Haki's request,
2026-12-21.)

## Motion

The mark's motion verb is **orbit and settle**: the rings rotate at slightly different speeds, gaps
passing each other, then settle into alignment around the center point — a backup completing and
verifying. A pulse from the center point means a verification just passed. Motion is a second life
for the mark; the static frame stands on its own at every size, down to 16 px.
