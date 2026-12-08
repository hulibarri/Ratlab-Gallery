#!/usr/bin/env python3
"""One-off: give the 2023 - June 2025 archive putters their cavity (back) photo.

Those drops were posted on the forum as screenshots of the Gallery listing. The listing screenshot (the tall
first attachment of each putter's reply) starts with Scotty's main photo, the cavity shot, but only the other
screenshots were kept as photos. This crops that main photo out of the listing screenshot and makes it the
putter's first photo (photos/drops/<date>/p<n>-0.jpg). Nothing else is changed. Putters where the crop isn't
clear are left as they were and listed in data/cavity-report.json.
"""
import io, json, os, re, sys
from PIL import Image
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import import_drawing as I

def crop_main(raw):
    im = Image.open(io.BytesIO(raw)).convert('RGB'); W, H = im.size
    if H / W < 1.55: return None, 'not a listing screenshot'
    g = im.convert('L'); sw = 160; sh = round(H * sw / W); s = g.resize((sw, sh))
    px = s.load(); x0 = int(sw * .30)
    rows = [sum(1 for x in range(x0, sw) if px[x, y] > 45) for y in range(sh)]
    lim = int(sh * .62)
    # first run of rows with bright pixels (the putter), allowing small dark gaps inside it
    y = 0
    while y < lim and rows[y] < 2: y += 1
    if y >= lim: return None, 'no photo found'
    start, end, gap = y, y, 0
    while y < lim:
        if rows[y] >= 2: end = y; gap = 0
        else:
            gap += 1
            if gap > sh * .02 + 3: break
        y += 1
    if (end - start) < sw * .25: return None, 'photo too small'
    top = max(0, start - 6); bot = min(sh, end + 8)
    box = (0, round(top * H / sh), W, round(bot * H / sh))
    out = im.crop(box)
    if out.height < 300: return None, 'photo too small'
    b = io.BytesIO(); out.save(b, 'PNG'); return b.getvalue(), None

def main():
    f = I.Forum(os.environ['CC_USERNAME'], os.environ['CC_PASSWORD']); f.login()
    arc = I.load(I.ARCHIVE, None); topic_pages = {}; report = []
    want = [(d, i, p) for d in arc['drops'] if d['date'] < '2025-07-01' for i, p in enumerate(d['putters'])]
    for d, i, p in want:
        m = re.search(r'topic,(\d+)\.msg(\d+)', p.get('post', ''))
        if not m: report.append([d['date'], p['name'], 'no forum post']); continue
        topic, msg = m.groups()
        page = f.get(f'{I.FORUM}index.php/topic,{topic}.msg{msg}.html')
        post = next((x for x in I.parse_posts(page, topic) if x['msg'] == msg), None)
        if not post: report.append([d['date'], p['name'], 'post not found']); continue
        done = False
        for a in [a for a in post['atts'] if I.IMAGE.search(a['name'])][:2]:
            raw = f.get(f"{I.FORUM}index.php?action=dlattach;topic={topic}.0;attach={a['id']};image", binary=True)
            png, why = crop_main(raw)
            if not png: continue
            pre = re.match(r'(.*/p\d+)-\d+\.jpg$', p['photos'][0])
            if not pre: break
            path = pre.group(1) + '-0.jpg'
            I.save_photo(png, os.path.join(I.ROOT, path))
            p['photos'] = [path] + [x for x in p['photos'] if x != path]
            done = True; break
        if not done: report.append([d['date'], p['name'], 'no clear cavity photo in the listing screenshot'])
        print(('ok  ' if done else 'skip') , d['date'], p['name'], flush=True)
    I.save(I.ARCHIVE, arc)
    I.save(os.path.join(I.ROOT, 'data', 'cavity-report.json'), report)
    print('skipped', len(report), 'of', len(want))

if __name__ == '__main__': main()
