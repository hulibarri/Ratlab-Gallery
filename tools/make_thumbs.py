#!/usr/bin/env python3
"""Make small WebP copies of every photo for lists and grids.

photos/<path>.jpg -> thumbs/s/<path>.webp  (160 px wide: search rows, Gallery-now rows)
                  -> thumbs/m/<path>.webp  (480 px wide: archive and drop grids)
Only missing or out-of-date thumbnails are written, so it is safe to run on every push.
The site falls back to the original photo if a thumbnail is missing.
"""
import os, sys
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SIZES = {'s': 160, 'm': 480}

def main():
    made = 0
    for dp, _, files in os.walk(os.path.join(ROOT, 'photos')):
        for fn in files:
            if not fn.lower().endswith(('.jpg', '.jpeg')):
                continue
            src = os.path.join(dp, fn)
            rel = os.path.relpath(src, os.path.join(ROOT, 'photos'))
            for key, w in SIZES.items():
                out = os.path.join(ROOT, 'thumbs', key, os.path.splitext(rel)[0] + '.webp')
                if os.path.exists(out) and os.path.getmtime(out) >= os.path.getmtime(src):
                    continue
                os.makedirs(os.path.dirname(out), exist_ok=True)
                im = Image.open(src).convert('RGB')
                if im.width > w:
                    im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
                im.save(out, 'webp', quality=74, method=6)
                made += 1
    print(f'{made} thumbnails written')

if __name__ == '__main__':
    sys.exit(main())
