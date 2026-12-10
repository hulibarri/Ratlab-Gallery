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
| Genuine release (Discord LIVE, direct available, restock) | Every Vault member with web push enabled (web push only; ntfy retired) |
| Approved account without Vault | Nothing |
| Test signals, drills, simulated drops, owner test button | Vincent only; test signals never enter the real merger |
| Member "Send a test alert" (onboarding) | That member's own device only (Vincent's approved exception, Dec 9); 3/h; refused under the kill switch or before member delivery is live |
| Browser failures, access denial, spending, Fly/orchestrator, silence | Vincent only |
| New product link not yet buyable; monitor-start find of unknown age | Vincent only |
| Monitor-start find that is a verified transition (sold out/listed before, available now) | All Vault members |
| Kill switch on | Nobody (held, then expired) |

## Subscribers (Vincent, Dec 9 06:27 UTC)
Read-only check: 3 approved accounts + 1 pending, 1 Vault-flagged, 1 push device (Vincent's), ntfy topic configured.
Vincent has granted Vault to at least one other person; missing push subscriptions are **not** a blocker.
- Existing Vault flags, accounts and devices are kept exactly (same storage; nothing migrates them).
- **Nobody is granted Vault or subscribed automatically.** Vault stays Vincent's own decision in the owner panel.
- Members enable alerts themselves through the Vault onboarding (opens automatically in Drop Watch; per-device steps;
  see VAULT_ONBOARDING.md). Vincent approved it for this production deployment (Dec 9 06:59 UTC).
- A genuine release reaches every Vault member who has enabled alerts. Approved accounts without Vault get nothing.
- **ntfy retired (Vincent, Dec 9 06:59 UTC).** Web push is the only delivery method. No ntfy code path, setting,
  deploy option, feed field, setup instructions or dashboard control remains. The production deploy deletes the
  NTFY_TOPIC worker secret, so no version (V4, an earlier V4, or the V3 last resort) can publish to it again. Anyone who
  relied on the ntfy topic stops getting alerts until they finish onboarding on their phone. Not a deployment blocker.
- After deploy, re-run the read-only check (branch `prod-inspect`, counts only) to see member devices appear.

## Deploy inputs (workflow "Deploy drop watcher (production)", manual, from main, production approval)
`delivery` owner|members (+ written approval), `discord` personal|followed|none (Vincent chose personal),
`sending` held|on, `rollback` (earlier V4 commit). Secrets: OWNER_PASSWORD, BACKUP_KEY, PROD_SIGNAL_KEY, PROD_ORCH_KEY
(and DISCORD_BOT_TOKEN/DISCORD_CHANNEL_ID only for followed). Personal mode keeps the token already in the worker.
Config fails closed; members without approval text holds at owner-only; capacity overflow holds at owner-only.
After the secrets step the deploy deletes the retired NTFY_TOPIC secret (already gone is fine).

## Staged cutover (GPT final review gate 4)
1. Production keys created once (PROD_SIGNAL_KEY / PROD_ORCH_KEY, random, never printed).
2. Merge to main; deploy with `sending: held`, `delivery: owner`, `discord: personal`.
   Held = nothing sends except Vincent's owner test button.
3. Verify: health target/config, signed production heartbeat from the store monitor (after its cutover), owner test on
   Vincent's phone, Stop all alerts on/off, rollback dry run (previous V4 commit).
4. Redeploy with `sending: on`, `delivery: members` + written approval. No production tests to members (test signals and
   the owner test are owner-only by code).
5. No claim that a genuine drop was verified until a real release happens.

## GPT rev 3 corrections (Dec 9)
1. **Held-phase owner test.** A TEST warning is an owner test: it passes the hold (DISPATCH_ENABLED=0) and Stop all
   alerts to Vincent's own devices only. Real warnings stay held and answer `pushed:false, held:true` (never a false
   "pushed"). Step 3 verifies device receipt, by Vincent seeing the alert, not by the response. Before member delivery: owner panel
   **Clear pending tests** (`POST /admin/clear-tests`) removes every pending synthetic item. Tests: held-phase.test.mjs,
   GPT's gpt-rev3-held-warning.mjs (unchanged).
2. **ntfy secret.** The deploy lists secrets as JSON and stops if the list fails or can't be parsed. It deletes
   NTFY_TOPIC, lists again and stops unless it's gone ("VERIFIED: NTFY_TOPIC is not stored"). The GitHub secret
   NTFY_TOPIC is deleted on Vincent's PC in the same session as the key creation (with his OK).
   **V4 rollback target:** the production merge commit itself, dry-run in step 3 (`rollback: true`, same commit;
   ancestry and V4 checks pass). Later releases roll back to it. Exact V3 stays the last resort only.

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
