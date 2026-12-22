#!/usr/bin/env python3
"""Gallery drawing importer for RatLab Gallery.

Source: The Cameron Collector forum's "<year> Wednesday Lottery Release Catalog" thread (members only; used
with the forum's OK, signed in with the CC_USERNAME / CC_PASSWORD repository secrets). Each drop there is
posted as one reply per putter: a screenshot of the official Gallery listing (name, price, description) plus
the official Scotty Cameron product photos (photo use cleared with Scotty Cameron).

What it does each run:
  1. signs in, finds this year's catalog thread (or last year's in early January) and reads every reply
  2. skips replies already in data/archive.json (matched by forum message id) — history is never touched
  3. reads name, price and description from the listing screenshot (OCR) and checks every field
  4. the drop date is the date in the screenshot's file name ("Screenshot 2026-12-02 103154"), so drops on
     other weekdays and late posts get the real date; no date in the name -> held for the owner
  5. downloads the photos into photos/drops/<date>/ in the archive's photo format and adds the drop
Anything incomplete or unreadable is held back (never guessed) and the owner is alerted if it lasts.

  python tools/import_drawing.py                 scheduled run (writes files; the workflow commits them)
  python tools/import_drawing.py --verify 2026   re-import a whole year without writing anything and compare
                                                 it with the archive (the end-to-end test)
Exit codes: 0 fine · 2 needs the owner (the workflow sends the alert) · 1 crash
"""
import argparse, datetime as dt, html, io, json, os, re, subprocess, sys, tempfile, time
from zoneinfo import ZoneInfo
import requests
from PIL import Image, ImageOps, ImageChops

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARCHIVE, STATE, LOG = (os.path.join(ROOT, 'data', f) for f in ('archive.json', 'import-state.json', 'import-log.json'))
FORUM = 'https://www.cameroncollector.com/forum/'
BOARD = FORUM + 'index.php/board,298.{}.html'            # Scotty Cameron Gallery board
UA = 'RatLabGalleryImporter/1.0 (+https://gallery.ratlabgolf.com)'
PT = ZoneInfo('America/Los_Angeles')
ALERT_AFTER_H = 20         # a problem has to last into the next daily run before the owner hears about it
PRODUCT_PHOTO = re.compile(r'-\d{6}(?:-main\d+)?\.(?:jpe?g|png|webp)$', re.I)   # official photo names end in the 6-digit product number
SHOT_DATE = re.compile(r'Screenshot[ _-]?(\d{4})-(\d{2})-(\d{2})', re.I)

FAMILIES = [('Tour Rat', r'tour rat|super rat'), ('GOLO', r'\bgolo\b'), ('Phantom', r'phantom|futura'),
            ('Studio Style', r'studio style'), ('Select', r'\bselect\b|\bconcept\b|teryllium|\btnp')]
def family(name):
    for f, rx in FAMILIES:
        if re.search(rx, name, re.I): return f
    return 'Tour / Circle T'


# ---------------- forum ----------------
class Forum:
    def __init__(self, user, pw):
        self.s = requests.Session(); self.s.headers['User-Agent'] = UA
        self.user, self.pw = user, pw

    def get(self, url, binary=False, tries=3):
        last = None
        for i in range(tries):
            try:
                r = self.s.get(url, timeout=45)
                if r.status_code == 200: return r.content if binary else r.text
                last = f'HTTP {r.status_code}'
            except requests.RequestException as e: last = type(e).__name__
            time.sleep(6 * (i + 1) ** 2)
        raise RuntimeError(f'forum unavailable ({last})')

    def login(self):
        page = self.get(FORUM + 'index.php?action=login')
        form = re.search(r'<form[^>]+action="([^"]*action=login2[^"]*)"(.*?)</form>', page, re.S)
        if not form: raise RuntimeError('forum sign-in page changed')
        data = {m.group(1): html.unescape(m.group(2)) for m in re.finditer(r'<input type="hidden" name="([^"]+)" value="([^"]*)"', form.group(2))}
        data.update({'user': self.user, 'passwrd': self.pw, 'cookielength': '-1', 'hash_passwrd': ''})
        r = self.s.post(html.unescape(form.group(1)), data=data, timeout=45)
        if 'action=logout' not in r.text and 'action=logout' not in self.get(FORUM + 'index.php'):
            raise RuntimeError('forum sign-in failed (check the CC_USERNAME / CC_PASSWORD secrets)')

    def catalog_topic(self, year):
        for start in (0, 20, 40):
            page = self.get(BOARD.format(start))
            m = re.search(r'href="[^"]*topic,(\d+)\.0\.html"[^>]*>\s*' + str(year) + r' Wednesday Lottery Release Catalog\s*<', page)
            if m: return m.group(1)
        return None

    def posts(self, topic):
        first = self.get(f'{FORUM}index.php/topic,{topic}.0.html')
        if 'Only registered members' in first or 'off limits to you' in first: raise RuntimeError('signed out of the forum')
        starts = sorted({0} | {int(x) for x in re.findall(rf'topic,{topic}\.(\d+)\.html', first)})
        step = min([s for s in starts if s] or [65])
        last = max(starts)
        out, seen = [], set()
        for st in range(0, last + 1, step):
            page = first if st == 0 else self.get(f'{FORUM}index.php/topic,{topic}.{st}.html')
            for p in parse_posts(page, topic):
                if p['msg'] not in seen: seen.add(p['msg']); out.append(p)
        return out

def parse_posts(page, topic):
    out = []
    for block in page.split('<div class="post_wrapper">')[1:]:
        m = re.search(r'id="msg_(\d+)"', block)
        if not m: continue
        msg = m.group(1)
        when = re.search(r'on:</strong>\s*(.*?)\s*&#187;', block)
        body = re.search(r'<div class="inner" id="msg_\d+">(.*?)</div>', block, re.S)
        atts = []
        for a in re.finditer(r'<a href="([^"]*action=dlattach;topic=\d+\.0;attach=(\d+))"><img[^>]*/>&nbsp;([^<]+)</a>', block):
            atts.append({'id': a.group(2), 'url': html.unescape(a.group(1)), 'name': html.unescape(a.group(3)).strip()})
        out.append({'msg': msg, 'url': f'{FORUM}index.php/topic,{topic}.msg{msg}.html#msg{msg}', 'posted': when.group(1) if when else '',
                    'body': re.sub(r'<[^>]+>', ' ', body.group(1)).strip() if body else '', 'atts': atts})
    return out


# ---------------- listing screenshot -> name / price / description ----------------
def ocr(raw):
    rgb = Image.open(io.BytesIO(raw)).convert('RGB')
    r, g, b = rgb.split()
    im = ImageChops.lighter(ImageChops.lighter(r, g), b)    # brightest channel, so the red price stays as bright as the white text
    im = im.resize((im.width * 3, im.height * 3), Image.LANCZOS)
    if sum(im.getdata()) / (im.width * im.height) < 128: im = ImageOps.invert(im)     # light text on the store's black page
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, 'a.png'); im.save(p)
        tsv = subprocess.run(['tesseract', p, '-', '--psm', '4', 'tsv'], capture_output=True, text=True, check=True).stdout
    lines, confs = {}, []
    for row in tsv.splitlines()[1:]:
        c = row.split('\t')
        if len(c) < 12 or not c[11].strip(): continue
        key = (int(c[2]), int(c[3]), int(c[4]))
        lines.setdefault(key, []).append(c[11]); confs.append(float(c[10]))
    return [' '.join(w) for _, w in sorted(lines.items())], confs

def read_listing(raws):
    lines, confs = [], []
    for raw in raws:
        l, c = ocr(raw); lines += l; confs += c
    text = [l.strip() for l in lines if l.strip()]
    prices = re.findall(r'\$\s?[\d,]+\.\d{2}', ' '.join(text))
    pi = next((i for i, l in enumerate(text) if re.fullmatch(r'\$\s?[\d,]+\.\d{2}', l.replace(' ', ''))), None)
    out = {'name': '', 'price': None, 'desc': '', 'conf': round(min(confs), 1) if confs else 0, 'meanConf': round(sum(confs) / len(confs), 1) if confs else 0, 'lines': text[:14]}
    out['prices'] = len(prices)
    if pi is None or len(prices) > 1: return out
    out['name'] = fix_name(' '.join(text[:pi]))
    out['price'] = '$' + '{:,.0f}'.format(float(re.sub(r'[^\d.]', '', text[pi])))
    desc, started = [], False
    for l in text[pi + 1:]:
        if not started:
            if len(re.findall(r'[A-Za-z]{2,}', l)) < 5: continue
            started = True
        if re.search(r'THIS ITEM IS LIMITED|FINAL SALE|The Gallery may', l, re.I): break
        if re.fullmatch(r'(\d+\s*)?(ENTER TO BUY|ADD TO CART|SOLD OUT|NOTIFY ME|DRAWING ENDED|DRAWING CLOSED)?', l, re.I) or re.fullmatch(r'[\d\W]{1,4}', l): continue
        desc.append(l)
    out['desc'] = fix_desc(' '.join(desc))
    return out

def fix(s):
    s = re.sub(r'\s+', ' ', s).strip()
    s = s.replace('‘', "'").replace('’', "'").replace('“', '"').replace('”', '"').replace(' ,', ',').replace(' .', '.')
    return s

def fix_name(s):
    # capital I and lowercase l look the same in the store's font: model numerals are always capitals
    s = fix(s)
    s = re.sub(r'(?<=\s)(?:\||l)(?=\s|$)', 'I', s)
    s = re.sub(r'(?<=\s)(?:Il|lI|ll|\|\||1l|l1)(?=\s|$)', 'II', s)
    s = re.sub(r'(?<=\s)(?:Ill|lll|Il1)(?=\s|$)', 'III', s)
    return s

VOCAB = {}
def vocab():
    if not VOCAB:
        a = load(ARCHIVE, {'drops': []})
        for d in a['drops']:
            for x in d['putters']:
                for w in re.findall(r"[A-Za-z][A-Za-z']+", x['name'] + ' ' + x.get('desc', '')):
                    VOCAB[w] = VOCAB.get(w, 0) + 1
    return VOCAB

def near(w):
    """An unknown word one letter away from a word the archive uses at least 5 times (OCR: 'Scoity's', 'painffill')."""
    V = vocab()
    if w in V or len(w) < 5: return w
    cand = {}
    for k, n in V.items():
        if n >= 5 and abs(len(k) - len(w)) <= 1 and editdist(k.lower(), w.lower()) == 1: cand[k.lower()] = cand.get(k.lower(), 0) + n
    ranked = sorted(cand.items(), key=lambda kv: -kv[1])
    if not ranked or (len(ranked) > 1 and ranked[0][1] < 3 * ranked[1][1]): return w     # no clear single answer: leave it
    k = ranked[0][0]
    return k[0].upper() + k[1:] if w[0].isupper() else k

def editdist(a, b):
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1): cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]

def fix_desc(s):
    s = fix(s)
    s = re.sub(r'(?<=\s)(?:Il|lI|ll)(?=[\s,.]|$)', 'II', s)           # "Tour Rat Il" -> "Tour Rat II"
    s = re.sub(r'(?<=\s)l(?=\s)', 'I', s)
    s = re.sub(r'\b[0O]{2}9M\b', '009M', s)
    s = re.sub(r'(\d)- inch\b', r'\1-inch', s)
    return re.sub(r"[A-Za-z][A-Za-z']+", lambda m: near(m.group(0)), s)

ODD = re.compile(r'[|\\{}\[\]<>«»~@^=*#$]')

def vocab_names():
    a = load(ARCHIVE, {'drops': []})
    return {t for d in a['drops'] for x in d['putters'] for t in x['name'].split()}

def problems(r):
    e = []
    if ODD.search(r['name']): e.append(f"name has unreadable characters ({r['name']})")
    names = vocab_names()
    for t in re.findall(r'\S*/\S*', r['name']):          # a slash only where the archive already has it (T5/S)
        if t not in names: e.append(f"name has an unfamiliar code ({t})")
    if ODD.search(r['desc']): e.append('description has unreadable characters')
    if len(r['name']) < 3: e.append('name unreadable')
    if not r['price'] or not (100 <= float(re.sub(r'[^\d.]', '', r['price'])) <= 500000): e.append('price unreadable')
    if len(r['desc']) < 30 or not r['desc'].endswith('.'): e.append('description unreadable')
    if r['meanConf'] < 80: e.append(f"low reading confidence ({r['meanConf']})")
    if not r.get('photos'): e.append('no product photos')
    return e


# ---------------- build drops from the thread ----------------
IMAGE = re.compile(r'\.(png|jpe?g|webp)$', re.I)
SHOT = re.compile(r'^screen ?shot', re.I)                  # the poster's listing screenshots
STATED = re.compile(r'(?<![\d/-])(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?![\d/-])')
RELATIVE = re.compile(r"yesterday", re.I)   # "yesterday's post 10-30-26": the written date may be the posting day, not the drawing

def putters_from(posts, known):
    """A drop on the forum = an overview reply stating the drawing date ("7-8-26") with the whole-drop screenshot,
    then one reply per putter ("#1", "#2"...) with its listing screenshot(s) and the official photos.
    The drawing date is the date the poster states, so drops on other weekdays and late posts get the right day.
    Replies already in the archive are skipped."""
    found, overview = [], None
    for p in posts:
        imgs = [a for a in p['atts'] if IMAGE.search(a['name'])]
        shots = [a for a in imgs if SHOT.search(a['name'])]
        photos = [a for a in imgs if not SHOT.search(a['name'])]
        if not photos:                                   # an overview (or a "no drawing this week" note)
            m = STATED.search(p['body'])
            if m or shots:
                date = None
                if m:
                    mo, d, y = int(m.group(1)), int(m.group(2)), int(m.group(3)); y += 2000 if y < 100 else 0
                    try: date = dt.date(y, mo, d).isoformat()
                    except ValueError: date = None
                overview = {'msg': p['msg'], 'date': date, 'relative': bool(RELATIVE.search(p['body'])), 'text': p['body'][:120], 'shots': shots}
            continue
        if p['msg'] in known: continue
        uniq, seenn = [], set()
        for a in photos:
            if a['name'] not in seenn: seenn.add(a['name']); uniq.append(a)
        if not shots and overview and len(overview['shots']) == 1 and overview.get('lent') is None:
            shots = overview['shots']; overview['lent'] = p['msg']           # first putter's listing posted with the overview
        why = None
        if not overview or not overview['date']: why = 'no drawing date stated on the forum'
        elif overview['relative']: why = f"drawing date unclear ('{overview['text']}')"
        sku = next((m.group(1) for a in uniq for m in [re.search(r'-(\d{6})(?:-main\d+[a-z]?)?\.', a['name'])] if m), '')
        found.append({'msg': p['msg'], 'url': p['url'], 'posted': p['posted'], 'shotList': shots, 'shots': len(shots),
                      'shotNames': [x['name'] for x in shots], 'photos': uniq, 'date': None if why else overview['date'],
                      'dateProblem': why, 'sku': sku})
    return found


# ---------------- files ----------------
def load(path, default):
    try:
        with open(path) as f: return json.load(f)
    except FileNotFoundError: return default

def save(path, data, newline=True):
    with open(path + '.tmp', 'w') as f:
        json.dump(data, f, indent=1, ensure_ascii=False)
        if newline: f.write('\n')
    os.replace(path + '.tmp', path)

def save_photo(raw, path):
    im = Image.open(io.BytesIO(raw)); im.load()
    if im.width < 300 or im.height < 300: raise RuntimeError(f'photo too small ({im.width}x{im.height})')
    im = im.convert('RGB')
    if im.height > 1000: im = im.resize((round(im.width * 1000 / im.height), 1000), Image.LANCZOS)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    im.save(path, 'JPEG', quality=85, optimize=True, progressive=True)


# ---------------- main ----------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--verify', metavar='YEAR'); ap.add_argument('--report', default='')
    a = ap.parse_args()
    now = dt.datetime.now(PT)
    archive = load(ARCHIVE, None)
    state = load(STATE, {'problem': None})
    known = {re.search(r'msg(\d+)', p['post']).group(1) for d in archive['drops'] for p in d['putters'] if re.search(r'msg(\d+)', p.get('post', ''))}
    report = {'at': now.isoformat(), 'mode': 'verify' if a.verify else 'scheduled'}

    def write_report():
        if a.report:
            os.makedirs(os.path.dirname(os.path.abspath(a.report)), exist_ok=True)
            with open(a.report, 'w') as f: json.dump(report, f, indent=1, ensure_ascii=False)

    def done(code, entry):
        entry = {'at': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), **entry}
        report['result'] = entry; write_report(); print(json.dumps(entry, ensure_ascii=False))
        if a.verify: return code
        save(STATE, state)
        L = load(LOG, {'runs': []})
        prev = L['runs'][0] if L['runs'] else {}
        if (prev.get('status'), prev.get('message')) != (entry['status'], entry['message']):   # log changes, not every quiet check
            L['runs'] = ([entry] + L['runs'])[:80]; save(LOG, L)
        return code

    def problem(kind, msg):
        p = state.get('problem') or {}
        if p.get('kind') != kind: p = {'kind': kind, 'since': now.isoformat(), 'alerted': False}
        p['message'] = msg
        age = (now - dt.datetime.fromisoformat(p['since'])).total_seconds() / 3600
        alert = (age >= ALERT_AFTER_H or os.environ.get('MANUAL_RUN') == '1') and not p['alerted']
        if alert: p['alerted'] = True
        state['problem'] = p
        return done(2 if alert else 0, {'status': 'needs-owner' if alert else 'waiting', 'kind': kind, 'message': msg})

    user, pw = os.environ.get('CC_USERNAME', ''), os.environ.get('CC_PASSWORD', '')
    if not user or not pw: return problem('setup', 'CC_USERNAME / CC_PASSWORD secrets are not set')
    f = Forum(user, pw)
    try:
        f.login()
        years = [int(a.verify)] if a.verify else ([now.year, now.year - 1] if now.month == 1 else [now.year])
        topics = [(y, f.catalog_topic(y)) for y in years]
        topics = [(y, t) for y, t in topics if t]
        if not topics: return done(0, {'status': 'no-thread', 'message': f'no {years[0]} catalog thread yet'})
        posts = []
        for y, t in topics: posts += f.posts(t)
    except Exception as e:
        return problem('source', str(e))

    new = putters_from(posts, set() if a.verify else known)
    report['candidates'] = len(new)
    if not new:
        last = max(d['date'] for d in archive['drops'])
        if not a.verify and (now.date() - dt.date.fromisoformat(last)).days > 21:
            return problem('stale', f'no new drawing putters since {last}; check the forum thread is still being updated')
        state['problem'] = None
        return done(0, {'status': 'no-new', 'message': 'no new putters on the forum'})

    # Owner's manual retry can give the drawing date when the forum post doesn't state one clearly
    od = os.environ.get('DRAWING_DATE', '').strip()
    if od and not a.verify:
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', od): return problem('setup', f'drawing date "{od}" is not YYYY-MM-DD')
        for p in new:
            if p['dateProblem']: p['date'], p['dateProblem'] = od, None

    # read every listing screenshot and check it
    for p in new:
        p['photos_n'] = len(p['photos'])
        if not p['shotList']: p['read'] = {'name': '', 'price': None, 'desc': '', 'conf': 0, 'meanConf': 0}; p['errs'] = ['no listing screenshot']; continue
        try: p['read'] = read_listing([f.get(x['url'], binary=True) for x in p['shotList']])
        except Exception as e: p['read'] = {'name': '', 'price': None, 'desc': '', 'conf': 0, 'meanConf': 0}; p['errs'] = [f'screenshot unreadable ({e})']; continue
        p['read']['photos'] = p['photos']
        if p['read'].get('prices', 0) > 1: p['skip'] = 'whole-drop screenshot'; p['errs'] = []; continue
        p['errs'] = problems(p['read']) + ([p['dateProblem']] if p['dateProblem'] else [])
    new = [p for p in new if not p.get('skip')]
    if not new:
        state['problem'] = None
        return done(0, {'status': 'no-new', 'message': 'no new putters on the forum'})

    if a.verify:   # compare with what is already in the archive, putter by putter (by forum message id)
        by_msg = {re.search(r'msg(\d+)', x['post']).group(1): (d['date'], x) for d in archive['drops'] for x in d['putters']}
        rows, agree = [], {'date': 0, 'name': 0, 'price': 0, 'desc': 0, 'photos': 0, 'valid': 0}
        norm = lambda s: re.sub(r'[^a-z0-9$.,]+', ' ', (s or '').lower()).strip()
        for p in new:
            d, x = by_msg.get(p['msg'], (None, {}))
            r = {'msg': p['msg'], 'archiveDate': d, 'date': p['date'], 'archiveName': x.get('name'), 'name': p['read']['name'],
                 'archivePrice': x.get('price'), 'price': p['read']['price'], 'photos': p['photos_n'], 'archivePhotos': len(x.get('photos', [])),
                 'errs': p['errs'], 'meanConf': p['read']['meanConf'], 'lines': p['read'].get('lines'), 'posted': p['posted'], 'shotNames': p['shotNames']}
            r['ok'] = {'date': d == p['date'], 'name': norm(x.get('name')) == norm(p['read']['name']), 'price': x.get('price') == p['read']['price'],
                       'desc': norm(x.get('desc')) == norm(p['read']['desc']), 'photos': len(x.get('photos', [])) == p['photos_n'], 'valid': not p['errs']}
            if not r['ok']['desc']: r['archiveDesc'], r['desc'] = x.get('desc'), p['read']['desc']
            for k in agree: agree[k] += r['ok'][k]
            rows.append(r)
        # the dangerous case: a record that passes validation but disagrees with the archive
        silent = [r for r in rows if r['ok']['valid'] and not all(r['ok'][k] for k in ('date', 'name', 'price', 'desc'))]
        report.update({'compared': len(rows), 'agree': agree, 'passedButWrong': silent, 'rows': rows})
        return done(0, {'status': 'verified', 'message': f"{len(rows)} putters: " + ', '.join(f'{k} {v}/{len(rows)}' for k, v in agree.items()) + f"; passed-but-wrong {len(silent)}"})

    held = [p for p in new if p['errs']]
    if held:
        return problem('incomplete', 'held back: ' + '; '.join(f"reply {p['msg']} ({', '.join(p['errs'])})" for p in held))

    # publish: one drop per screenshot date; older drops are never changed
    hist_before = json.dumps(archive['drops'], sort_keys=True)
    added = []
    for p in sorted(new, key=lambda p: (p['date'], int(p['msg']))):
        drop = next((d for d in archive['drops'] if d['date'] == p['date']), None)
        if drop is None:
            drop = {'date': p['date'], 'post': p['url'], 'putters': []}; archive['drops'].append(drop)
        if any(x['name'] == p['read']['name'] and x['price'] == p['read']['price'] for x in drop['putters']): continue   # same putter posted twice
        i = len(drop['putters']) + 1
        paths = []
        for j, ph in enumerate(p['photos'], 1):
            rel = f"photos/drops/{p['date']}/p{i}-{j}.jpg"
            try: save_photo(f.get(ph['url'], binary=True), os.path.join(ROOT, rel))
            except Exception as e: return problem('photos', f"photo {j} of reply {p['msg']}: {e}")
            paths.append(rel)
        drop['putters'].append({'name': p['read']['name'], 'price': p['read']['price'], 'family': family(p['read']['name']),
                                'desc': p['read']['desc'], 'photos': paths, 'post': p['url']})
        added.append(f"{p['date']}: {p['read']['name']}")
    archive['drops'].sort(key=lambda d: d['date'], reverse=True)
    before = {d['date']: d for d in json.loads(hist_before)}
    for d in archive['drops']:                      # every earlier putter must still be there, unchanged
        old = before.get(d['date'])
        if old and d['putters'][:len(old['putters'])] != old['putters']: raise SystemExit('refusing to publish: history would change')
    if not added:
        state['problem'] = None
        return done(0, {'status': 'no-new', 'message': 'nothing new after duplicate check'})
    from build_pages import build_records
    build_records(archive)
    save(ARCHIVE, archive, newline=False)
    state['problem'] = None
    return done(0, {'status': 'imported', 'message': f'added {len(added)} putter(s)', 'putters': added})

if __name__ == '__main__':
    sys.exit(main())
