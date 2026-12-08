# Christmas Drop, Tue Dec 15, 2026 (~8:32 AM PT): owner-only readiness

Production is unchanged (live site Version 6.6, Drop Watch v3). Everything below is staging, owner devices only.

| Piece | Status | Needs |
|---|---|---|
| Reminder fixes (GPT phase 2 items 1-3) | built, 16 suites pass, deployed to staging c6710fe | Vincent's one-tap verification run (R3 real tap) |
| Combined notifier (Discord + direct, one alert, gap logged) | built and tested (combined 9, merger 18 + 3) | deploy to staging after the verification run |
| Owner dashboard (both monitors, windows, controls, cost, releases, errors, kill) | built, phone-width check passes | same deploy |
| Discord 24/7 on staging with the authorized bot | prepared (branches discord-observe / discord-owner-alerts) | Vincent: bot + admin invite + 2 secrets; approval to start observation; approval for owner alerts |
| Browser monitor + orchestrator on Fly.io | Scotty Cameron thread | its own deploy; keys derived the same way, nothing for Vincent to set |
| Monitoring window on Dec 15 | Tue 8:10-10:20 AM PT (5 min margins) | - |

## Order of steps (each one a single push after its approval)
1. Verification run passes -> deploy combined notifier to `staging-deploy-owner-alerts` (synthetic Discord source).
2. Bot ready + "start observation" -> push to `staging-deploy-discord-observe` (real Discord, no alerts).
3. Observation looks right + approval -> push to `staging-deploy-discord-owner-alerts` (real Discord, owner alerts).
4. Orchestrator up -> the browser monitor reports into the same notifier; dashboard shows both.
Latest sensible time for step 3: Mon Dec 14, so Discord owner alerts are live before the Tuesday window.

## Fallbacks
- Production Drop Watch v3 keeps running unchanged throughout.
- If the browser monitor is down or blocked, Discord still alerts (dashboard shows it red; no member impact).
- "Stop all alerts" (kill switch) stops alerts from both sources at once.

## Unexpected product discovery (added Dec 8)
Pages watched by the browser monitor (public catalog pages only): `/store/`, `/store/accessories/`, `/store/gallery-putters/`, `/store/apparel/`. Never product pages, cart, ajax or account.
Polling: in the window (Mon-Fri 6:00-15:00 PT) accessories every 20 s, the other three about every 3 min; outside it a 4-page sweep every 2 h, plus a 20 min wake on any Discord incoming signal.
Event types: new-product (id never seen), newly-available (seen, never available before), restock (available again after unavailable/listed). Price and name changes are recorded, never alerted. Each product keeps first-seen time and its change history (up to 40 changes, 5000 products).
Limitations: only products linked on those 4 pages; outside the window a find can be up to 2 h late (sooner if Discord wakes it); the monitor's very first read of a page sets the baseline silently; an Akamai denial stops the monitor (breaker, dashboard red); owner only.
Email: Cloudflare Email Service `send_email` binding `EMAIL`, from `alerts@ratlabgolf.com`. Needs the ratlabgolf.com sender domain onboarded in Cloudflare Email Service and Vincent's address saved in the dashboard (on the Workers Free plan the address must be a verified destination). Retries after 1, 5, 15 min; every attempt logged; health warns on failure.

### Final deployment tests for discovery (run on staging before Dec 15)
1. Dashboard > Drop monitors > Owner email: save address, tap Test -> email arrives, status shows "last sent".
2. Signed test signal `discovered` with a new product id -> one push "New product" + one email, both with a working direct link; product appears in "Products found".
3. Same signal again -> no second push or email (dedupe); history keeps one entry.
4. Same product `state: available` after `listed` -> "Newly available" push + email.
5. Product `unavailable` then `available` -> "Restock" push + email.
6. `sweep: true` signal outside the window -> alert says "Found in a 2-hourly sweep".
7. Break email (unverified address) -> health warning "Owner email failed: <code>", entry in log, retries shown.
8. Stop heartbeats for 10 min -> dashboard warns heartbeat stale.
Automated equivalents: `test/discovery.test.mjs` (9 tests).
