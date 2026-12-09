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
| New product link not yet buyable, monitor-start finds | Vincent only |
| Kill switch on | Nobody (held, then expired) |

## Subscribers today (read-only check, Dec 9 04:48 UTC, counts only)
3 approved accounts + 1 pending; **1 Vault-flagged**; **1 push device (Vincent's)**; ntfy topic configured.
So the other two either follow ntfy or have no device yet. Before members mode:
1. Owner panel: give both accounts Vault access (existing control; no re-registration).
2. Either keep ntfy (deploy input `ntfy: keep`: genuine releases only; GPT earlier asked to rotate the shared topic)
   or have each tap **Enable alerts** once in the app (faster, receipts, no ntfy).
Re-run the read-only check after deploy (branch `prod-inspect`).

## Deploy inputs (workflow "Deploy drop watcher (production)", manual, from main, production approval)
`delivery` owner|members (+ written approval text), `discord` personal|followed|none (see DISCORD_ACCESS_OPTIONS.md),
`ntfy` keep|off. **Vincent chose (Dec 9, 06:19 UTC): `discord: personal`** (his own account, as V3 today; he authorizes
monitoring his own conversations; Discord does not support automating personal accounts, see DISCORD_ACCESS_OPTIONS.md).
Personal mode was not exercised on staging (the personal token is never copied to staging); it uses V3's token already
stored in the production worker, and V4 health shows a standing warning for it. Needs production secrets OWNER_PASSWORD, BACKUP_KEY, PROD_SIGNAL_KEY, PROD_ORCH_KEY (random, created by
the store-monitor thread, never printed), and DISCORD_BOT_TOKEN/DISCORD_CHANNEL_ID only for `followed`.
Config fails closed; members mode without approval text holds at owner-only.

## Steps after GPT approval and Vincent's "push"
1. Merge `dropwatch-v4.3.2` to main (this also publishes the site panel; the old auto-deploy workflow is replaced in the
   same commit, so the merge itself deploys no worker).
2. Run the production workflow with `delivery: owner` first; owner test button; check health green.
3. Give the two members Vault; re-run with `delivery: members` + approval text. Verify with the read-only check.
4. Store monitor cutover (branch sc-monitor-production-cutover, after the same "push"): its one orchestrator and Fly
   machine move from staging to production (https://sc-orch.ratlabgolf.com, signals to api.ratlabgolf.com). Staging
   then gets no direct signals. Keys PROD_SIGNAL_KEY / PROD_ORCH_KEY are created once on Vincent's PC (never printed).

## Kill switch and rollback
- **Stop all alerts** (owner panel, iPhone): holds every send in seconds; ingestion keeps running.
- **Rollback to V3**: workflow "Roll back drop watcher to V3 (exact live version)" redeploys 8d642e6 to the same worker;
  subscriptions, accounts and push keys are shared storage, so nobody re-registers; no secret changes.
- **Back to V4**: rerun the production workflow.

## Known open items
- iOS banner count during reminder runs (3-4 seen; Vincent's visual check pending) and a real (not plan) tap.
- Silent-push contract awaits GPT's ruling (conflicts with GPT's own round-4/phase-2 tests).
- Owner email needs the ratlabgolf.com sender domain onboarded in Cloudflare Email Service; not sent for real yet.
- Personal-token Discord mode is not Discord-supported (documented; Vincent's choice).
- Holdout set stays sealed; no detector tuning in this cycle.
