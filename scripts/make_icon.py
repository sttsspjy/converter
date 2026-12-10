"""Draws assets/icon.ico: the press. A long slab of raw material above the same slab pressed short in yellow,
with the space it gave up hatched and closed by an end stop, on a warm graphite tile.

Each size is drawn on its own grid (not downscaled from one big image), so 16 and 24 px stay crisp: small sizes
drop the hatching and widen the bars.

    .venv\\Scripts\\python scripts\\make_icon.py [--preview out.png]
"""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / 'assets' / 'icon.ico'
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]

TILE = (30, 29, 27)          # --bed, dark
TILE_EDGE = (58, 56, 52)
RAW = (110, 106, 99)         # unpressed material, lifted for contrast on the tile
RAW_HI = (138, 134, 126)
SIGNAL = (255, 194, 26)      # --signal
SIGNAL_EDGE = (185, 134, 0)
HATCH = (255, 246, 230, 70)
STOP = (255, 246, 230, 150)


def draw(n: int) -> Image.Image:
    """One icon at n×n, drawn at 4× and reduced with a box filter for clean edges."""
    k = 4
    s = n * k
    img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    small = n <= 24
    u = s / 32   # design grid: 32 units

    # Tile
    inset = 0 if small else 1 * u
    radius = (6 if small else 7) * u
    d.rounded_rectangle((inset, inset, s - inset, s - inset), radius=radius, fill=TILE)
    if not small:
        d.rounded_rectangle((inset, inset, s - inset, s - inset), radius=radius, outline=TILE_EDGE, width=max(1, int(u * 0.5)))

    left = (5 if small else 5.5) * u
    right = s - left
    bar = (7 if small else 5.5) * u
    gap = (4 if small else 3.5) * u
    top1 = s / 2 - gap / 2 - bar
    top2 = s / 2 + gap / 2
    r = (1.6 if small else 1.4) * u

    # The original: a long raw slab with a highlight along its top edge.
    d.rounded_rectangle((left, top1, right, top1 + bar), radius=r, fill=RAW)
    if not small:
        d.rounded_rectangle((left + r, top1, right - r, top1 + max(k, u * 0.6)), radius=0, fill=RAW_HI)

    # The result: the same slab pressed to about a third, in yellow, sitting on its edge.
    pressed = left + (right - left) * 0.42
    if not small:
        d.rounded_rectangle((left, top2 + u * 0.7, pressed, top2 + bar + u * 0.7), radius=r, fill=SIGNAL_EDGE)
    d.rounded_rectangle((left, top2, pressed, top2 + bar), radius=r, fill=SIGNAL)

    # The hollow: hatched where the material was, closed by an end stop lined up with the original's end.
    if not small:
        hatch = Image.new('RGBA', (s, s), (0, 0, 0, 0))
        hd = ImageDraw.Draw(hatch)
        step = 2.4 * u
        x0 = pressed + u * 1.2
        x = x0 - bar
        while x < right:
            hd.line((x, top2 + bar, x + bar * 0.8, top2), fill=HATCH, width=max(1, int(u * 0.55)))
            x += step
        mask = Image.new('L', (s, s), 0)
        ImageDraw.Draw(mask).rectangle((x0, top2 + u * 0.6, right - u * 0.4, top2 + bar - u * 0.6), fill=255)
        img.alpha_composite(Image.composite(hatch, Image.new('RGBA', (s, s)), mask))
    stop_w = max(k, (1.4 if small else 1.1) * u)
    d.rounded_rectangle((right - stop_w, top2 - u * 0.8, right, top2 + bar + u * 0.8), radius=stop_w / 2, fill=STOP)

    return img.resize((n, n), Image.Resampling.BOX)


def main():
    frames = [draw(n) for n in SIZES]
    OUT.parent.mkdir(exist_ok=True)
    big = frames[-1]
    big.save(OUT, format='ICO', sizes=[(n, n) for n in SIZES], append_images=frames[:-1])
    print(OUT)
    if '--preview' in sys.argv:
        dest = Path(sys.argv[sys.argv.index('--preview') + 1])
        sheet = Image.new('RGBA', (sum(SIZES) + 12 * len(SIZES), 256 + 24), (232, 231, 227, 255))
        x = 6
        for f in frames:
            sheet.paste(f, (x, 12 + (256 - f.height) // 2), f)
            x += f.width + 12
        dark = Image.new('RGBA', sheet.size, (20, 20, 20, 255))
        x = 6
        for f in frames:
            dark.paste(f, (x, 12 + (256 - f.height) // 2), f)
            x += f.width + 12
        both = Image.new('RGBA', (sheet.width, sheet.height * 2))
        both.paste(sheet, (0, 0))
        both.paste(dark, (0, sheet.height))
        both.save(dest)
        print(dest)


if __name__ == '__main__':
    main()
