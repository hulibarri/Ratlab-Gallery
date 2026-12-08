# Phase 3 preparation: live Discord observation on staging (owner only, no alerts)

Status: **prepared, not started.** Starting observation needs Vincent's explicit approval (Dec 8 approval covered
preparation only). Owner alerts from real Discord need a further approval after observation looks right.

## What it does
- Staging watcher reads the real Discord channels as an **authorized, read-only bot** (View Channels + Read Message
  History; no posting, no personal token: `DISCORD_AUTH_MODE=bot`, `ALLOW_PERSONAL_TOKEN=0`).
- Runs detection engine A unchanged and records every decision, timing and health metric.
- Sends **nothing**: deployed with `DISPATCH_ENABLED=0` (health shows amber "test-only mode"). Only the owner's manual
  "Send test" button can send, to the owner's own devices. Members get nothing; production is untouched.
- Never posts or fabricates messages in the community. Synthetic test releases are switched off in this mode.

## How it is started (one push, after approval)
Push the reviewed commit to branch `staging-deploy-discord-observe`. The staging workflow then:
1. runs the full test suite;
2. refuses unless `STAGING_DISCORD_TOKEN` and `STAGING_DISCORD_CHANNEL_ID` exist;
3. deploys with `DISCORD_SOURCE=discord`, `DISPATCH_ENABLED=0` (a policy test fails if that branch could ever turn
   alerts on).
Going back to the synthetic source = push to `staging-deploy` again.
Owner alerts from real Discord (after observation looks right and with approval) = push to
`staging-deploy-discord-owner-alerts` (Discord source, `DISPATCH_ENABLED=1`, delivery mode still owner-only).

## Vincent's part (about 10 minutes, iPhone Safari works)
1. Create the bot and copy its token: worker/docs/DISCORD_SETUP.md steps 1-3.
2. A server admin opens the invite link once (permissions 66560 only).
3. Copy the main channel ID (Developer Mode > Copy Channel ID).
4. GitHub > Settings > Secrets and variables > Actions: add `STAGING_DISCORD_TOKEN` and `STAGING_DISCORD_CHANNEL_ID`.
5. Say "start observation". Claude pushes the branch and confirms the Discord check in the health panel.

## What observation reports (no alerts)
- Discord access check every 6 hours (bot identity, channel visibility, message content).
- Every detection decision with timestamps: message posted -> polled -> decided.
- Poll gaps in and out of drop windows; any stalls.
- Collected with the existing read-only results workflow (`staging-collect` branch).

## Gates that stay in force
- Holdout sealed; engine unchanged; candidate A.
- Shadow gate before any member pilot: 30 days and 5 real releases (GPT phase 2 review).
- Owner alerts from real Discord only after the reminder fix passes on the physical iPhone, and with approval.
- No production deploy, no members, no merge to main without approval.
- Silent-push risk (production service worker drops duplicates/expired without showing anything) must be resolved
  before any customer pilot.
