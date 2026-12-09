# Drop Watch production readiness (Dec 9, 2026) — for GPT's final review and Vincent's "push"

Nothing here is deployed to production. Production today: site Version 6.6 (GitHub Pages, main 9038462) and drop watcher
V3 (commit 8d642e6, deployed Dec 8 16:44 UTC by the old auto-deploy workflow), reading Discord with Vincent's own account.

## What the upgrade is
Branch `dropwatch-v4.3.2` (fast-forward of main; merges cleanly). One production worker (`ratlab-drop-watch`, same
Durable Object storage as V3):
- Discord engine candidate A (unchanged detector), transactional outbox, kill switch, receipts, owner reminders.
- Combined notifier: Discord + the direct Scotty Cameron store monitor (signed /signal v2, eventId dedupe, merger:
  a release seen by both alerts once; separate releases and restocks still alert).
- Unexpected product discovery (owner push + owner email), monitor warnings (owner only).
- Site: upgraded alerts panel and service worker (sw-4.3.2c: one banner at a time, reminders, receipts).

## Routing (Vincent, Dec 9) — tested in worker/test/routing.test.mjs
| Alert | Who |
|---|---|
| Genuine release (Discord LIVE, direct available, restock) | All Vault subscribers (3), plus ntfy if kept |
| Approved account without Vault | Nothing |
| Test signals, drills, simulated drops, owner test button | Vincent only; test signals never enter the real merger |
| Browser failures, access denial, spending, Fly/orchestrator, silence | Vincent only |
| New product link not yet buyable; monitor-start find of unknown age | Vincent only |
| Monitor-start find that is a verified transition (sold out/listed before, available now) | All Vault members |
| Kill switch on | Nobody (held, then expired) |

## Subscribers (Vincent, Dec 9 06:27 UTC)
Read-only check: 3 approved accounts + 1 pending, 1 Vault-flagged, 1 push device (Vincent's), ntfy topic configured.
Vincent has granted Vault to at least one other person; missing push subscriptions are **not** a blocker.
- Existing Vault flags, accounts and devices are kept exactly (same storage; nothing migrates them).
- **Nobody is granted Vault or subscribed automatically.** Vault stays Vincent's own decision in the owner panel.
- Members enable alerts themselves on their phone: open gallery.ratlabgolf.com, Share > Add to Home Screen, open RatLab
  from the Home Screen, sign in, Drop Watch > Enable alerts (iOS web push needs the Home Screen app; the panel says so).
- A genuine release reaches every Vault member who has enabled alerts. Approved accounts without Vault get nothing.
- **ntfy:** recommended `off`. Who follows the old topic is unknown; a topic never proves who receives. If kept, it gets
  genuine releases only (never tests, drills, warnings or owner tests) and only while members mode is actually in force.
- After deploy, re-run the read-only check (branch `prod-inspect`, counts only) to see member devices appear.

## Deploy inputs (workflow "Deploy drop watcher (production)", manual, from main, production approval)
`delivery` owner|members (+ written approval), `discord` personal|followed|none (Vincent chose personal), `ntfy` keep|off,
`sending` held|on, `rollback` (earlier V4 commit). Secrets: OWNER_PASSWORD, BACKUP_KEY, PROD_SIGNAL_KEY, PROD_ORCH_KEY
(and DISCORD_BOT_TOKEN/DISCORD_CHANNEL_ID only for followed). Personal mode keeps the token already in the worker.
Config fails closed; members without approval text holds at owner-only; capacity overflow holds at owner-only and
switches ntfy off with it.

## Staged cutover (GPT final review gate 4)
1. Production keys created once (PROD_SIGNAL_KEY / PROD_ORCH_KEY, random, never printed).
2. Merge to main; deploy with `sending: held`, `delivery: owner`, `discord: personal`, `ntfy: off`.
   Held = nothing sends except Vincent's owner test button.
3. Verify: health target/config, signed production heartbeat from the store monitor (after its cutover), owner test on
   Vincent's phone, Stop all alerts on/off, rollback dry run (previous V4 commit).
4. Redeploy with `sending: on`, `delivery: members` + written approval. No production tests to members (test signals and
   the owner test are owner-only by code).
5. No claim that a genuine drop was verified until a real release happens.

## Policy decisions in this build (GPT final review)
- Monitor-start finds: unknown age stays owner-only; a verified transition (the product's own history shows it sold out
  or listed, now available) is a genuine release and goes to all members.
- Owner reminders (repeat until tapped) are OFF in production (`OWNER_REPEATS = "off"`) until the iPhone banner/tap check;
  one alert is still sent immediately. Staging keeps them on for that check.
- No intentional stale or duplicate real pushes: TTL, eventId dedupe and the outbox stay as before; exactly-once on the
  device cannot be guaranteed by the platform.
- Owner discovery email is optional, not a launch gate; it has not been sent for real.
- V4 with `discord: personal` has not run on staging (the personal token is never copied there); first live V4 Discord
  read happens in production step 3, with health showing it.

## Kill switch and rollback
- **Stop all alerts** (owner panel, iPhone): holds every send in seconds; ingestion keeps running.
- **Default rollback: an earlier V4 build** (production workflow with `rollback: true` and an earlier main commit). Keeps
  the kill switch (stored, survives redeploys: tested), Vault routing and owner-only tests. Refuses anything not on main
  or not V4.
- **Last resort only: V3** (workflow "LAST RESORT - drop watcher back to V3"). V3 ignores the V4 kill switch, delivery mode
  and Vault routing; use only if V4 cannot run. Subscriptions are shared storage, so nobody re-registers either way.

## Known open items
- iOS banner count during reminder runs (3-4 seen; Vincent's visual check pending) and a real (not plan) tap.
- Silent-push contract awaits GPT's ruling (conflicts with GPT's own round-4/phase-2 tests).
- Owner email needs the ratlabgolf.com sender domain onboarded in Cloudflare Email Service; not sent for real yet.
- Personal-token Discord mode is not Discord-supported (documented; Vincent's choice).
- Holdout set stays sealed; no detector tuning in this cycle.
