# Sintry brand assets

The complete logo system, as vector SVG. Every file here is final geometry — clean arcs on a
256-unit grid, wordmark letters outlined as paths, no live text, no embedded images, no filters.
Scale them to any size; generate PNGs with [`scripts/export_png.py`](scripts/export_png.py) when a
raster is required.

The mark: broken concentric rings (retention layers) around a verified center point. See
[`../DESIGN.md`](../DESIGN.md) for the idea and colors, and [`USAGE.md`](USAGE.md) for the rules.

## Symbol

| File | Use |
|---|---|
| `logo/symbol.svg` | Primary mark, Sintry Lime, transparent. For dark backgrounds. |
| `logo/symbol-on-light.svg` | Deep Lime version for light backgrounds. |
| `logo/symbol-dark.svg` | Ink mark for light backgrounds where lime is too much. |
| `logo/symbol-light.svg` | Paper mark for dark backgrounds. |
| `logo/symbol-mono-black.svg` | One-color black: print, stamps, fax-grade situations. |
| `logo/symbol-mono-white.svg` | One-color white. |
| `logo/symbol-greyscale.svg` | Greyscale, for documents that forbid color. |
| `logo/symbol-small.svg` | Small-size cut: two thicker rings, bigger center. Below ~32 px, use this. |
| `logo/symbol-small-dark.svg` | Small-size cut, ink. |
| `logo/symbol-small-light.svg` | Small-size cut, paper. |

## Lockups and wordmark

| File | Use |
|---|---|
| `logo/lockup-horizontal.svg` | Primary lockup for light backgrounds. |
| `logo/lockup-horizontal-dark.svg` | Primary lockup on the Ink background, baked in. |
| `logo/lockup-horizontal-transparent-dark.svg` | Lockup for dark backgrounds, transparent. |
| `logo/lockup-horizontal-mono-black.svg` | One-color black lockup. |
| `logo/lockup-horizontal-mono-white.svg` | One-color white lockup. |
| `logo/lockup-stacked.svg` | Stacked lockup, light backgrounds. Square-ish placements. |
| `logo/lockup-stacked-dark.svg` | Stacked lockup on Ink. |
| `logo/wordmark.svg` | Wordmark alone, ink. |
| `logo/wordmark-light.svg` | Wordmark alone, paper. |
| `logo/wordmark-lime.svg` | Wordmark alone, lime. Sparingly. |

## Icons and social

| File | Use |
|---|---|
| `logo/app-icon.svg` | App icon: lime mark on a rounded Ink tile. |
| `logo/app-icon-light.svg` | App icon, light tile. |
| `logo/avatar.svg` | Square avatar / profile picture, full-bleed Ink. |
| `logo/favicon.svg` | Favicon: small-size cut on a dark tile, readable at 16 px. |
| `logo/readme-hero.svg` | README and docs hero banner, 1280×420. |
| `logo/og-image.svg` | Open Graph image, 1200×630. |
| `logo/social-preview.svg` | GitHub social preview, 1280×640. |

Copies the app serves directly live in [`../public/`](../public/): `favicon.svg` and
`public/brand/` (symbol, small cut, app icon, both lockups, OG image). The canonical set is this
folder; if the mark ever changes, change it here and re-copy.

## Working files

The logo's brief, the concept directions that were explored, and a copy of the final set live in
[`../.hstack/ui/logo/`](../.hstack/ui/logo/), following the hstack logo skill's layout:
`BRIEF.md`, `concepts/`, `final/`, `USAGE.md`.
