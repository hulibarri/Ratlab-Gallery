# RatLab Gallery

Unofficial fan tracker for what's at the Scotty Cameron Gallery right now and when to expect drops.

- `index.html` — the site (GitHub Pages)
- `data/drops.json` — the Wednesday drawing and shop releases
- `data/releases.json` — the Gallery release calendar (2025 / 2026)
- `data/spotted.json` — hand-added items with photos, plus "coming soon" banners
- `data/vault.enc.json` — encrypted with the Vault password; the Vault page unlocks by decrypting it
- `worker/` — the drop watcher (Cloudflare Worker at api.ratlabgolf.com) that reads the Discord channel and sends Vault alerts; deployed by `.github/workflows/deploy-worker.yml`
- `sw.js`, `manifest.webmanifest` — let the site be added to the Home Screen and receive alerts
