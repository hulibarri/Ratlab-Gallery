# sc-monitor-tests (test branch only)

Read-only probe of public Scotty Cameron catalog pages from a GitHub-hosted cloud runner, to measure whether direct
inventory monitoring works from the cloud. Authorized by Scotty Cameron per the RatLab project owner.

- Pages: /store/accessories/, /store/gallery-putters/, /store/apparel/ (public, no login).
- Methods: plain HTTP (identified User-Agent) and stock Playwright Chromium (no stealth, no UA spoofing, no proxies).
- Never requests cart, checkout, account, /ajax/ or drawing endpoints (the browser blocks them too).
- Polite: one pass per page, then one request every 30 s for 5 minutes. Stops a method at the first block signal.
- No secrets. Deploys nothing. Results are uploaded as the `sc-probe-results` workflow artifact.
