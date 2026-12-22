"""Produce GitHub Pages documents for direct entry, sharing and discovery.

Run this after editing index.html or correcting an archive entry. The importer
runs build_records for new drawings. Its existing publish step tracks photos/.
The staging mirror still serves index.html directly, without a Jekyll build.
"""
from datetime import date
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = 'https://gallery.ratlabgolf.com'
SHARE = '/brand/share-1200x630.jpg'
OUTPUT = ROOT / 'photos' / 'records'


def write(file, body):
    file.parent.mkdir(parents=True, exist_ok=True)
    if not file.exists() or file.read_text(encoding='utf8') != body:
        file.write_text(body, encoding='utf8')


def page(screen, path, title, description, image=SHARE, **fields):
    attrs = dict(layout='gallery', screen=screen, permalink=path, headline=title,
                 summary=description, picture=ORIGIN+image, **fields)
    return '---\n' + ''.join(k+': '+json.dumps(v, ensure_ascii=False)+'\n'
                               for k, v in attrs.items()) + '---\n'


def build_records(archive):
    entries, titles, descriptions = {}, set(), set()
    for drop in archive['drops']:
        iso = drop['date']
        dt = date.fromisoformat(iso)
        when = f"{dt.strftime('%b')} {dt.day}, {dt.year}"
        for p in drop['putters']:
            photo = p['photos'][0]
            m = re.fullmatch(r'photos/drops/([0-9-]+)/p([0-9]+)-[0-9]+\.jpg', photo)
            if not m or m[1] != iso:
                raise ValueError(f"Unexpected archive photo {photo!r}")
            number = m[2]
            key = f"{iso}-p{number}"
            path = f"/putters/{iso}/p{number}/"
            name = p['name']
            if sum(item['name'] == name for item in drop['putters']) > 1:
                name += f" · No. {number}"
            price = p.get('price') or ''
            title = f"{name} | {when} | RatLab Gallery"
            desc = f"Scotty Cameron {name} from the {when} Gallery drawing. "
            if price:
                desc += f"Original retail price {price}. "
            desc += "See photos and the other putters from this drop."
            if key in entries or title in titles or desc in descriptions:
                raise ValueError(f"Duplicate public entry for {key}")
            titles.add(title)
            descriptions.add(desc)
            entries[key] = page('putter', path, title, desc, '/'+photo,
                                model=name, drawing=when, price=price, photo='/'+photo)
    for key, body in entries.items():
        write(OUTPUT / f'{key}.html', body)
    return len(entries)


# Dynamic fields are output only through escaped Liquid variables. Avoid
# treating names and descriptions from the importer as executable Liquid.
PUTTER = """
<a class="back" href="/putters/">‹ Drop archive</a>
<div class="pd">
  <div class="pd-head"><div class="kick">Archived drawing · {{ page.drawing | escape }}</div>
    <h1 class="pd-title">{{ page.model | escape }}</h1>
    {% if page.price != '' %}<div class="pd-price">{{ page.price | escape }}<small>Gallery retail at drop</small></div>{% endif %}
  </div>
  <div class="pd-media"><img style="display:block;width:100%;height:auto;border-radius:16px" src="{{ page.photo | escape }}" alt="{{ page.model | escape }}"></div>
  <p class="pd-body pd-desc">This putter appeared in the {{ page.drawing | escape }} Scotty Cameron Gallery drawing. Archived retail prices reflect the original release. No sale is offered here.</p>
</div>"""
DIRECTORY = """
{% if page.screen == 'archive' %}
<details class="archive-links"><summary>All drawings by date</summary>
{% assign records = site.pages | where: "screen", "putter" | sort: "permalink" | reverse %}
{% for entry in records %}<a href="{{ entry.permalink | escape }}">{{ entry.drawing | escape }} · {{ entry.model | escape }}</a>
{% endfor %}</details>
{% endif %}"""


def layout(source):
    def liquid(tag):
        return '{% endraw %}'+tag+'{% raw %}'

    def field(key):
        return liquid('{{ page.'+key+' | escape }}')

    if '{% endraw %}' in source:
        raise ValueError('Unexpected Liquid delimiter')
    doc = source.replace('<title>'+re.search(r'<title>([^<]+)</title>',source)[1]+'</title>',
                         '<title>'+field('headline')+'</title>',1)
    for kind, name in [('name="description"','summary'),('property="og:title"','headline'),
                       ('property="og:description"','summary'),('property="og:image"','picture')]:
        doc, n = re.subn(f'(<meta {kind} content=")[^"]+(">)',
                         lambda m: m[1]+field(name)+m[2],doc,count=1)
        assert n
    for prefix in ['<link rel="canonical" href="','<meta property="og:url" content="']:
        doc = doc.replace(prefix+ORIGIN+'/"',prefix+ORIGIN+field('permalink')+'"',1)

    def activate(m):
        active = liquid("{% if page.screen == '"+m[1]+"' %} active{% endif %}")
        return '<section class="screen'+active+'" id="'+m[1]+'">'
    doc = re.sub(r'<section class="screen(?: active)?" id="([a-z0-9]+)">',activate,doc)
    doc = doc.replace('<div id="putterBox"></div>', '<div id="putterBox">'+liquid(
        "{% if page.screen == 'putter' %}"+PUTTER+"{% endif %}")+'</div>')
    doc = doc.replace('<div id="arcDirectory"></div>',
                      '<div id="arcDirectory">'+liquid(DIRECTORY)+'</div>')
    return '---\n---\n{% raw %}'+doc+'{% endraw %}\n'


def main():
    source = (ROOT/'index.html').read_text(encoding='utf8')
    pages = json.loads(re.search(r'id="galleryPages">(.*?)</script>',source,re.S)[1])
    write(ROOT / '_layouts/gallery.html', layout(source))
    for screen, args in pages.items():
        if screen != 'now':
            write(OUTPUT / f'{screen}.html', page(screen, *args))
    count = build_records(json.loads((ROOT/'data/archive.json').read_text(encoding='utf8')))
    print(f"{count} putters, {len(pages)} public screens including home")


if __name__ == '__main__':
    main()
