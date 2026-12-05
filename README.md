# RatLab Gallery

Unofficial fan tracker for what's at the Scotty Cameron Gallery right now and when to expect drops.

- `index.html` — the site (GitHub Pages)
- `data/drops.json` — the Wednesday drawing and shop releases
- `data/releases.json` — the Gallery release calendar (2025 / 2026)
- `data/spotted.json` — hand-added items with photos, plus "coming soon" banners
- Vault access is by account (username + password). People sign up on the Vault page and the owner approves them; the owner signs in as `headrat`.
- `worker/` — the drop watcher (Cloudflare Worker at api.ratlabgolf.com) that reads the Discord channel and sends Vault alerts; deployed by `.github/workflows/deploy-worker.yml`
- `sw.js`, `manifest.webmanifest` — let the site be added to the Home Screen and receive alerts
