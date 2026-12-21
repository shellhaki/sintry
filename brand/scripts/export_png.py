#!/usr/bin/env python3
"""Export PNG (and favicon.ico) rasters from the Sintry SVG logo set.

The SVGs in brand/logo/ are the canonical assets. This script renders the
sizes products usually ask for, into brand/png/ (gitignored: rasters are
build output, not source).

Renderer, in order: cairosvg (pip install cairosvg), rsvg-convert
(brew install librsvg / apt install librsvg2-bin), Inkscape.

Usage:
    python3 brand/scripts/export_png.py            # everything
    python3 brand/scripts/export_png.py --which    # show available renderer
"""

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOGO = ROOT / "brand" / "logo"
OUT = ROOT / "brand" / "png"

# (source svg, [(output name, width px), ...])
EXPORTS = [
    ("symbol.svg", [("symbol-1024.png", 1024), ("symbol-512.png", 512), ("symbol-256.png", 256)]),
    ("symbol-on-light.svg", [("symbol-on-light-512.png", 512)]),
    ("symbol-dark.svg", [("symbol-dark-512.png", 512)]),
    ("symbol-light.svg", [("symbol-light-512.png", 512)]),
    ("symbol-mono-black.svg", [("symbol-mono-black-512.png", 512)]),
    ("symbol-mono-white.svg", [("symbol-mono-white-512.png", 512)]),
    ("app-icon.svg", [("app-icon-1024.png", 1024), ("app-icon-512.png", 512),
                      ("app-icon-192.png", 192), ("apple-touch-icon-180.png", 180)]),
    ("avatar.svg", [("avatar-512.png", 512), ("avatar-256.png", 256)]),
    ("favicon.svg", [("favicon-64.png", 64), ("favicon-32.png", 32), ("favicon-16.png", 16)]),
    ("lockup-horizontal.svg", [("lockup-horizontal-1200.png", 1200)]),
    ("lockup-horizontal-dark.svg", [("lockup-horizontal-dark-1200.png", 1200)]),
    ("lockup-stacked.svg", [("lockup-stacked-1024.png", 1024)]),
    ("lockup-stacked-dark.svg", [("lockup-stacked-dark-1024.png", 1024)]),
    ("og-image.svg", [("og-image-1200.png", 1200)]),
    ("social-preview.svg", [("social-preview-1280.png", 1280)]),
]


def renderer():
    try:
        import cairosvg  # noqa: F401
        return "cairosvg"
    except ImportError:
        pass
    if shutil.which("rsvg-convert"):
        return "rsvg-convert"
    if shutil.which("inkscape"):
        return "inkscape"
    return None


def render(kind, src: Path, dst: Path, width: int):
    if kind == "cairosvg":
        import cairosvg
        cairosvg.svg2png(url=str(src), write_to=str(dst), output_width=width)
    elif kind == "rsvg-convert":
        subprocess.run(["rsvg-convert", "-w", str(width), str(src), "-o", str(dst)], check=True)
    elif kind == "inkscape":
        subprocess.run(["inkscape", str(src), f"--export-width={width}",
                        f"--export-filename={dst}"], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    kind = renderer()
    if "--which" in sys.argv:
        print(kind or "none found: pip install cairosvg, or install librsvg / Inkscape")
        return 0 if kind else 1
    if not kind:
        print("No SVG renderer found. Install one: pip install cairosvg "
              "(or brew install librsvg / apt install librsvg2-bin).", file=sys.stderr)
        return 1
    OUT.mkdir(parents=True, exist_ok=True)
    for svg_name, outputs in EXPORTS:
        src = LOGO / svg_name
        for out_name, width in outputs:
            render(kind, src, OUT / out_name, width)
            print(f"{out_name}  ({width}px, from {svg_name})")
    # favicon.ico from the rendered PNGs, if Pillow is around
    try:
        from PIL import Image
        imgs = [Image.open(OUT / n) for n in ("favicon-16.png", "favicon-32.png", "favicon-64.png")]
        imgs[-1].save(OUT / "favicon.ico", sizes=[(16, 16), (32, 32), (64, 64)])
        print("favicon.ico  (16/32/64)")
    except ImportError:
        print("Pillow not installed; skipping favicon.ico (pip install pillow).")
    print(f"\nDone. Rasters in {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
