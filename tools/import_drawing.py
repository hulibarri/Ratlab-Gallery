#!/usr/bin/env python3
"""Weekly Gallery drawing importer for RatLab Gallery.

Reads the official Gallery Putters page on scottycameron.com (used with permission), finds putters that
are not in the archive yet, validates every record, downloads the official photos, and adds a new drop to
data/archive.json in the existing format. Nothing is ever guessed: a putter missing its name, price,
description or photos is held back and the owner is told.

Runs from .github/workflows/import-drawing.yml (Wednesdays and Thursdays, Pacific time).
  python tools/import_drawing.py               normal scheduled run (writes files; the workflow commits them)
  python tools/import_drawing.py --dry-run     fetch, parse and validate only; writes a report, changes nothing
  python tools/import_drawing.py --replay      dry run that pretends the current listing is new (end-to-end check)
  python tools/import_drawing.py --force       owner's manual retry: run now, even outside the drawing window

Exit codes: 0 = fine (imported, nothing new, or waiting), 2 = needs the owner (the workflow sends the alert).
"""
import argparse, datetime as dt, html, io, json, os, re, sys, time, urllib.request, urllib.error
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARCHIVE = os.path.join(ROOT, 'data', 'archive.json')
STATE = os.path.join(ROOT, 'data', 'import-state.json')
LOG = os.path.join(ROOT, 'data', 'import-log.json')
LISTING = 'https://www.scottycameron.com/store/gallery-putters/'
UA = 'RatLabGalleryImporter/1.0 (+https://gallery.ratlabgolf.com; weekly archive, used with permission)'
PT = ZoneInfo('America/Los_Angeles')
ALERT_AFTER_H = 3            # a problem must last this long (several runs) before the owner is alerted
MAX_PHOTOS = 8

# Site categories, same as the existing archive (checked against all 663 records by test_import.py)
FAMILIES = [('Tour Rat', r'tour rat|super rat'), ('GOLO', r'\bgolo\b'), ('Phantom', r'phantom|futura'),
            ('Studio Style', r'studio style'), ('Select', r'\bselect\b|\bconcept\b|teryllium|\btnp')]
def family(name):
    for f, rx in FAMILIES:
        if re.search(rx, name, re.I): return f
    return 'Tour / Circle T'


# ---------------- fetching ----------------
def get(url, binary=False, tries=3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': '*/*' if binary else 'text/html'})
            with urllib.request.urlopen(req, timeout=40) as r:
                b = r.read()
                return b if binary else b.decode('utf-8', 'replace')
        except Exception as e:                          # network blip, 5xx, rate limit: wait and try again
            last = e; time.sleep(5 * (i + 1) ** 2)
    raise RuntimeError(f'could not load {url}: {last}')

def jsonld(page):
    out = []
    for m in re.finditer(r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', page, re.S | re.I):
        try: out.append(json.loads(m.group(1)))
        except Exception: pass
    return out

def clean(s):
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', s or ''))).strip()

def norm_url(u):
    return re.sub(r'(?<!:)//+', '/', u).replace('://scottycameron.com', '://www.scottycameron.com')

def parse_listing(page):
    for d in jsonld(page):
        if d.get('@type') == 'ItemList':
            return [{'url': norm_url(x['url']), 'name': clean(x.get('name', ''))} for x in d.get('itemListElement', []) if x.get('url')]
    raise RuntimeError('Gallery Putters page has no product list (page layout may have changed)')

def parse_product(page, url):
    prod = next((d for d in jsonld(page) if d.get('@type') == 'Product'), None)
    if not prod: raise RuntimeError(f'no product data on {url}')
    h1 = re.search(r'<h1[^>]*>(.*?)</h1>', page, re.S)
    name = clean(h1.group(1)) if h1 else clean(prod.get('name'))
    offers = prod.get('offers') or {}
    price = offers.get('price') or offers.get('lowprice')
    m = re.search(r'class="[^"]*product-description[^"]*"[^>]*>(.*?)</div>', page, re.S)
    desc = ''
    if m:
        p = re.search(r'<p[^>]*>(.*?)</p>', m.group(1), re.S)
        desc = clean(p.group(1) if p else m.group(1))
        desc = re.split(r'\s*THIS ITEM IS LIMITED', desc)[0].strip()      # drop the store's sale boilerplate
    car = re.search(r'class="owl-carousel[^"]*"(.*?)</div>\s*</div>', page, re.S)
    imgs = re.findall(r'<img[^>]+src="(https://api\.scottycameron\.com/Data/Media/Catalog/[^"]+)"', car.group(1) if car else '')
    if not imgs and prod.get('image'): imgs = [prod['image']]
    seen, photos = set(), []
    for u in imgs:
        u = re.sub(r'/Catalog/(\d+)/\d+/', r'/Catalog/\1/1000/', u)   # the 1000 px size the archive already uses
        if u not in seen: seen.add(u); photos.append(u)
    return {'url': url, 'sku': str(prod.get('sku') or '').strip(), 'name': name, 'priceNum': price,
            'desc': desc, 'photoUrls': photos[:MAX_PHOTOS]}

def money(v):
    try: n = float(str(v).replace(',', '').replace('$', ''))
    except Exception: return None
    if n < 100 or n > 1_000_000: return None
    return '${:,.0f}'.format(n) if n == int(n) else '${:,.2f}'.format(n)

def validate(p):
    errs = []
    if len(p['name']) < 3: errs.append('no name')
    if not p['sku'].isdigit(): errs.append('no product number')
    if not money(p['priceNum']): errs.append('no price')
    if len(p['desc']) < 30: errs.append('no description')
    if not p['photoUrls']: errs.append('no photos')
    return errs


# ---------------- files ----------------
def load(path, default):
    try:
        with open(path) as f: return json.load(f)
    except FileNotFoundError: return default

def save(path, data, indent=1, newline=True):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(data, f, indent=indent, ensure_ascii=False)
        if newline: f.write('\n')
    os.replace(tmp, path)

def log(entry, dry):
    entry = {'at': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), **entry}
    print(json.dumps(entry, ensure_ascii=False))
    if dry: return
    L = load(LOG, {'runs': []}); L['runs'] = ([entry] + L['runs'])[:80]; save(LOG, L)

def save_photo(raw, path):
    from PIL import Image
    im = Image.open(io.BytesIO(raw)); im.load()
    if im.width < 300 or im.height < 300: raise RuntimeError(f'photo too small ({im.width}x{im.height})')
    im = im.convert('RGB')
    if im.height > 1000: im = im.resize((round(im.width * 1000 / im.height), 1000), Image.LANCZOS)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im.save(path, 'JPEG', quality=85, optimize=True, progressive=True)
    return im.size


# ---------------- main ----------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true'); ap.add_argument('--replay', action='store_true')
    ap.add_argument('--force', action='store_true'); ap.add_argument('--report', default='')
    a = ap.parse_args()
    dry = a.dry_run or a.replay
    now = dt.datetime.now(PT)
    state = load(STATE, {'seen': {}, 'problem': None, 'lastOkListing': None, 'lastCheck': None})
    prev_ok = state.get('lastOkListing')
    archive = load(ARCHIVE, None)
    report = {'checkedAtPT': now.isoformat(), 'mode': 'replay' if a.replay else 'dry-run' if a.dry_run else 'scheduled', 'listing': [], 'products': []}

    def finish(code, entry):
        report['result'] = entry
        if a.report:
            os.makedirs(os.path.dirname(os.path.abspath(a.report)), exist_ok=True)
            with open(a.report, 'w') as f: json.dump(report, f, indent=1, ensure_ascii=False)
        if not dry: save(STATE, state)
        log(entry, dry)
        return code

    def problem(kind, msg):
        """Hold and keep retrying; alert the owner only once the problem has lasted ALERT_AFTER_H hours or on a manual retry."""
        p = state.get('problem') or {}
        if p.get('kind') != kind: p = {'kind': kind, 'since': now.isoformat(), 'alerted': False}
        p['message'] = msg
        age_h = (now - dt.datetime.fromisoformat(p['since'])).total_seconds() / 3600
        alert = (a.force or age_h >= ALERT_AFTER_H or last_window_run) and not p['alerted']
        if alert and not dry: p['alerted'] = True
        state['problem'] = p
        return finish(2 if alert else 0, {'status': 'needs-owner' if alert else 'waiting', 'kind': kind, 'message': msg})

    # Drawing window: Wednesday 8:30 AM PT through Thursday night (late or delayed posts).
    wd, hm = now.weekday(), now.hour * 60 + now.minute
    in_window = (wd == 2 and hm >= 8 * 60 + 30) or wd == 3 or (wd == 4 and hm < 60)
    last_window_run = (wd == 3 and hm >= 22 * 60) or wd == 4
    if not (in_window or a.force or dry):
        return finish(0, {'status': 'skipped', 'message': 'outside the Wednesday drawing window'})

    # 1. Listing
    try:
        items = parse_listing(get(LISTING))
    except Exception as e:
        return problem('source', f'Gallery Putters page unavailable: {e}')
    report['listing'] = items
    state['lastCheck'] = now.isoformat()
    if not items:
        state['lastOkListing'] = now.isoformat()
        return finish(0, {'status': 'nothing-listed', 'message': 'Gallery Putters page is empty'})

    # 2. Products
    seen = state['seen']
    prods, bad = [], []
    for it in items:
        try: p = parse_product(get(it['url']), it['url'])
        except Exception as e: bad.append(f"{it['name'] or it['url']}: {e}"); continue
        prods.append(p)
    report['products'] = prods
    if bad: return problem('source', 'could not read: ' + '; '.join(bad))
    state['lastOkListing'] = now.isoformat()

    # First run ever: the putters on the page now must be the archive's latest drop. Record them as known.
    if not seen and not a.replay:
        latest = archive['drops'][0] if archive and archive['drops'] else None
        names = {x['name'] for x in latest['putters']} if latest else set()
        if latest and all(p['name'] in names for p in prods):
            for p in prods: seen[p['sku']] = {'name': p['name'], 'date': latest['date']}
            return finish(0, {'status': 'started', 'message': f"importer started; {len(prods)} listed putter(s) already in the {latest['date']} drop"})
        return problem('setup', 'first run: the putters on the page are not the archive\'s latest drop, so the owner should check before importing')

    new = [p for p in prods if a.replay or p['sku'] not in seen]
    if not new:
        if state.get('problem'): state['problem'] = None
        msg = 'no new putters'
        if last_window_run and not dry:
            last = (archive['drops'][0]['date'] if archive and archive['drops'] else '')
            this_wed = (now - dt.timedelta(days=(wd - 2) % 7)).date().isoformat()
            if last < this_wed: msg = f'no drawing this week (week of {this_wed})'
        return finish(0, {'status': 'no-new', 'message': msg})

    # 3. Validate every new putter before anything is written
    errs = {p['name'] or p['url']: validate(p) for p in new}
    errs = {k: v for k, v in errs.items() if v}
    if errs: return problem('incomplete', 'held back, listing incomplete: ' + '; '.join(f'{k} ({", ".join(v)})' for k, v in errs.items()))

    # 4. Drawing date: the day the putters first appeared. If the page could not be read earlier in the window,
    #    the real posting day is unknown, so the import waits for the owner instead of guessing.
    date = now.date().isoformat()
    if not a.replay and now.weekday() != 2:
        wed = (now - dt.timedelta(days=(now.weekday() - 2) % 7)).replace(hour=8, minute=30)
        lok = prev_ok
        if not lok or dt.datetime.fromisoformat(lok) < wed:
            return problem('date', f'new putters found on {now:%a %b %d} but the page could not be checked earlier this week, so the drawing date is unknown')
    report['date'] = date

    # 5. Photos (official images, saved in the archive's photo format)
    drop_dir = f'photos/drops/{date}'
    existing = next((d for d in archive['drops'] if d['date'] == date), None) if archive else None
    start = len(existing['putters']) if existing else 0
    putters = []
    for i, p in enumerate(new, start + 1):
        paths = []
        for j, u in enumerate(p['photoUrls'], 1):
            rel = f'{drop_dir}/p{i}-{j}.jpg'
            try:
                raw = get(u, binary=True)
                if dry:
                    from PIL import Image
                    im = Image.open(io.BytesIO(raw)); im.load(); size = im.size
                else: size = save_photo(raw, os.path.join(ROOT, rel))
            except Exception as e:
                return problem('photos', f"photo {j} for {p['name']}: {e}")
            paths.append(rel); p.setdefault('photoSizes', []).append(list(size))
        putters.append({'name': p['name'], 'price': money(p['priceNum']), 'family': family(p['name']), 'desc': p['desc'],
                        'photos': paths, 'sku': p['sku'], 'source': p['url']})
    report['putters'] = putters
    if dry:
        return finish(0, {'status': 'dry-run-ok', 'message': f'{len(putters)} putter(s) would be added for {date}', 'date': date})

    # 6. Publish: add the drop (or extend today's), never touching older drops
    before = json.dumps(archive['drops'][1:] if existing else archive['drops'], sort_keys=True)
    if existing: existing['putters'].extend(putters)
    else: archive['drops'].insert(0, {'date': date, 'post': LISTING, 'putters': putters})
    archive['drops'].sort(key=lambda d: d['date'], reverse=True)
    after_hist = [d for d in archive['drops'] if d['date'] != date]
    assert json.dumps(after_hist, sort_keys=True) == before or existing, 'historical drops changed'
    save(ARCHIVE, archive, indent=1, newline=False)
    for p in new: seen[p['sku']] = {'name': p['name'], 'date': date}
    state['problem'] = None
    return finish(0, {'status': 'imported', 'message': f'added {len(putters)} putter(s) to the {date} drop', 'date': date,
                      'putters': [p['name'] for p in putters]})

if __name__ == '__main__':
    sys.exit(main())
