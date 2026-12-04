# RatLab Gallery

Unofficial fan tracker for what's at the Scotty Cameron Gallery right now and when to expect drops.

- `index.html` — the site (GitHub Pages)
- `data/gallery.json` — what the watcher found; updated automatically
- `data/drops.json` — the Wednesday drawing and yearly drop windows
- `data/spotted.json` — hand-added items with photos, plus "coming soon" banners
- `scripts/check.py` + `.github/workflows/check.yml` — checks the store every 10 minutes

Phone alerts: add a repo secret named `NTFY_TOPIC` and subscribe to that topic in the ntfy app.
