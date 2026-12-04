#!/usr/bin/env python3
"""RatLab Gallery checker.

Reads the Gallery Putters page and the Studio Store new releases, checks each
item's status, and updates data/gallery.json. Sends an ntfy alert for new items
or restocks when the NTFY_TOPIC secret is set. It only watches; it never buys.
"""
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "gallery.json"
BASE = "https://www.scottycameron.com"
SECTIONS = {
    "gallery": {"label": "Gallery Putters", "url": BASE + "/store/gallery-putters/", "priority": "urgent"},
    "store": {"label": "Studio Store New Releases", "url": BASE + "/store/", "priority": "high"},
}
UA = "Mozilla/5.0 (compatible; RatLabGallery/1.0; personal hobby tracker, checks every 10 min)"
HEARTBEAT_MIN = 60      # save "last checked" at least this often even with no changes
HISTORY_MAX = 100
NOT_PRODUCTS = {"user", "cart", "gallery-putters", "accessories", "apparel", "the-gallery", "content", "checkout", "search"}


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", "replace")


def text_of(fragment):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", fragment))).strip()


def slug_of(href):
    m = re.search(r"/store/([A-Za-z0-9\-]+)/?(?:[?#].*)?$", href)
    if not m:
        return None
    slug = m.group(1).lower()
    return None if slug in NOT_PRODUCTS else slug


def parse_listing(page):
    """Return product dicts from a store listing page."""
    items, seen = [], set()
    # Product titles sit in <h4><a href=... title=...>Name</a></h4>, followed by a price.
    for m in re.finditer(r"<h4[^>]*>\s*<a\s+([^>]*)>(.*?)</a>", page, re.S | re.I):
        attrs, inner = m.group(1), m.group(2)
        href = re.search(r'href="([^"]+)"', attrs)
        if not href:
            continue
        slug = slug_of(href.group(1))
        if not slug or slug in seen:
            continue
        title = re.search(r'title="([^"]+)"', attrs)
        name = html.unescape(title.group(1)).strip() if title else text_of(inner)
        price = re.search(r"\$\s?[\d,]+(?:\.\d{2})?", page[m.end():m.end() + 1500])
        seen.add(slug)
        items.append({
            "slug": slug,
            "name": name or slug.replace("-", " ").title(),
            "price": price.group(0).replace(" ", "") if price else "",
            "url": BASE + "/store/" + slug,
        })
    return items


def listed_count(page):
    m = re.search(r"Showing\s+(\d+)\s+results?", page, re.I)
    return int(m.group(1)) if m else None


def product_status(page):
    t = text_of(page).lower()
    if re.search(r">\s*sold\s*out\s*<", page, re.I) or " sold out " in f" {t} ":
        return "soldout"
    if re.search(r"enter to buy|enter (?:the )?drawing|drawing (?:is )?open|submit (?:your )?entry", t):
        return "drawing"
    if re.search(r"add to cart|add to bag|select size", t):
        return "available"
    return "unknown"


def notify(title, body, url, priority):
    topic = os.environ.get("NTFY_TOPIC", "").strip()
    if not topic:
        return
    req = urllib.request.Request(
        "https://ntfy.sh/" + topic,
        data=body.encode("utf-8"),
        headers={"Title": title.encode("ascii", "ignore").decode(), "Click": url,
                 "Priority": priority, "Tags": "rat,golf"},
        method="POST",
    )
    try:
        urllib.request.urlopen(req, timeout=15).read()
    except Exception as e:  # alerts are best-effort
        print("ntfy failed:", e, file=sys.stderr)


def comparable(d):
    out = {}
    for k, s in d.get("sections", {}).items():
        out[k] = [(i["slug"], i.get("status"), i.get("price")) for i in s.get("items", [])], s.get("ok")
    return json.dumps([out, [h["slug"] + h["goneAt"] for h in d.get("history", [])]], sort_keys=True)


def main():
    old = json.loads(DATA.read_text()) if DATA.exists() else {"sections": {}, "history": []}
    before = comparable(old)
    stamp = now_iso()
    new = {"lastChecked": stamp, "lastChange": old.get("lastChange"), "sections": {}, "history": list(old.get("history", []))}
    alerts = []

    for key, cfg in SECTIONS.items():
        prev = old.get("sections", {}).get(key, {})
        prev_items = {i["slug"]: i for i in prev.get("items", [])}
        sec = {"label": cfg["label"], "ok": True, "error": None, "items": []}
        try:
            page = fetch(cfg["url"])
            found = parse_listing(page)
            n = listed_count(page)
            if not found and n != 0 and not re.search(r"no (?:products|results)", page, re.I):
                raise ValueError("page layout changed")
        except Exception as e:
            sec.update(ok=False, error=(f"HTTP {e.code}" if isinstance(e, urllib.error.HTTPError) else str(e))[:80],
                       items=prev.get("items", []))
            new["sections"][key] = sec
            print(f"[{key}] error: {sec['error']}")
            continue

        for it in found:
            time.sleep(1.5)  # be polite
            try:
                status = product_status(fetch(it["url"]))
            except Exception:
                status = prev_items.get(it["slug"], {}).get("status", "unknown")
            old_it = prev_items.get(it["slug"])
            it["status"] = status
            it["firstSeen"] = old_it["firstSeen"] if old_it else stamp
            changed = not old_it or old_it.get("status") != status
            it["statusChanged"] = stamp if changed else old_it.get("statusChanged", stamp)
            sec["items"].append(it)

            if not old_it:
                alerts.append((f"New: {it['name']}", f"{cfg['label']} · {it['price']} · {status}", it["url"], cfg["priority"]))
            elif old_it.get("status") == "soldout" and status in ("available", "drawing"):
                alerts.append((f"Back: {it['name']}", f"{cfg['label']} · {it['price']} · {status}", it["url"], cfg["priority"]))

        found_slugs = {i["slug"] for i in found}
        for slug, gone in prev_items.items():
            if slug not in found_slugs:
                new["history"].insert(0, {**gone, "section": key, "sectionLabel": cfg["label"], "goneAt": stamp,
                                          "lastStatus": gone.get("status")})
        new["sections"][key] = sec
        print(f"[{key}] {len(found)} items")

    new["history"] = new["history"][:HISTORY_MAX]
    changed = comparable(new) != before
    if changed:
        new["lastChange"] = stamp

    last = old.get("lastChecked")
    stale = not last or (time.time() - datetime.strptime(last, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()) > HEARTBEAT_MIN * 60
    if changed or stale:
        DATA.write_text(json.dumps(new, indent=1) + "\n")
        print("saved", "(changed)" if changed else "(heartbeat)")
    else:
        print("no change")

    for a in alerts:
        notify(*a)


if __name__ == "__main__":
    main()
