# RatLab Gallery

Unofficial fan tracker for what's at the Scotty Cameron Gallery right now and when to expect drops.

- `index.html` — the site (GitHub Pages)
- `data/drops.json` — the Wednesday drawing and shop releases
- `data/releases.json` — the Gallery release calendar (2025 / 2026)
- `data/spotted.json` — hand-added items with photos, plus "coming soon" banners
- `vault/check.mjs` — RatLab Vault checker: headless Chromium (Playwright) reads the Studio Store every 5 min via `.github/workflows/vault.yml`
- `data/vault.enc.json` — Vault results, AES-GCM encrypted with the Vault password (repo secret `VAULT_PASSWORD`); alerts go to ntfy topic `NTFY_TOPIC`
