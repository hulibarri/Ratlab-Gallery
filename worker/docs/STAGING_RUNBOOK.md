# Drop Watch V4.3.1 staging runbook (iPhone notification test)

Staging is a separate copy of everything. It shares nothing with production except read-only access to the same
Discord channels.

| | Production (unchanged, still v3) | Staging |
|---|---|---|
| Site | gallery.ratlabgolf.com | staging.ratlabgolf.com (Pages project `ratlab-gallery-staging`) |
| Watcher | api.ratlabgolf.com, worker `ratlab-drop-watch` | staging-api.ratlabgolf.com, worker `ratlab-drop-watch-staging` |
| Storage, accounts, VAPID keys, devices | its own | its own (empty at first) |
| Who gets alerts | (v3 today) | owner devices only: `DELIVERY_MODE="owner"`, enforced by config |
| Home-screen app name | RatLab Gallery | **RatLab STAGING**, with a red STAGING pill in the header |

What keeps staging from touching production (all tested):
- The config refuses to start sending unless `PUBLIC_API_ORIGIN` is exactly `https://staging-api.ratlabgolf.com` and
  `SITE_ORIGINS` contains only the staging sites (R5-4).
- Staging is always owner-only, even if someone sets members.
- Backups are locked to their environment, so a staging backup cannot be restored into production (R5-3).
- The staging site picks the staging API by hostname. It never falls back to production.
- The `ratlab-gallery-preview.pages.dev` site is NOT staging: its /api proxy goes to production. Do not use it for this test.

Nothing in this runbook changes production. **Every step that deploys needs Vincent's go-ahead first.**

## Once: what Vincent sets up (about 20 minutes)

1. **Discord bot**: follow `DISCORD_SETUP.md` and run `tools/discord-check.mjs` until everything says OK. You can
   use the same bot for staging and production, or a second bot for staging (safer: revoking one doesn't stop the other).
2. **Secrets.** In GitHub, go to Settings > Environments > New environment `staging`. Add yourself as a required reviewer
   (the repository is public, so this is available on the free plan). Then add these environment secrets. Values go
   only into GitHub; never into a file, a ZIP or a chat.
   - `STAGING_DISCORD_TOKEN`: the bot token.
   - `STAGING_DISCORD_CHANNEL_ID`: the main channel ID.
   - `STAGING_OWNER_PASSWORD`: a NEW password used only for staging.
   - `STAGING_BACKUP_KEY`: 32 random bytes, base64url. Generate it with
     `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
   - `CLOUDFLARE_API_TOKEN`: create it from the "Edit Cloudflare Workers" template, then add Pages:Edit. Its scope is your account.
   - `CLOUDFLARE_ACCOUNT_ID`.
3. **The workflows must be on `main` before GitHub can run them.** GitHub only offers "Run workflow" for workflow files
   on the default branch. Two ways:
   - **A (recommended):** approve merging ONLY the four workflow files to main. They are manual-only (`workflow_dispatch`)
     and need your approval in the environment. They do not deploy anything when they land.
   - **B:** deploy staging once from a computer with `npx wrangler deploy --env staging` (steps below). After that the
     watcher runs in Cloudflare around the clock. Your computer can be off.

## Deploy staging (after Vincent says go)

Option A: GitHub > Actions > "Deploy Drop Watch (staging)" > Run workflow. Enter the exact commit of `dropwatch-v4.3.1`.
Approve the run. Then do the same with "Deploy site (staging)", using the commit of `dropwatch-v4.3.1-site`.

Option B, from a computer (one time):
```
cd worker && npm ci && node test/run-all.mjs        # must say all suites OK
npx wrangler login
npx wrangler secret put DISCORD_TOKEN --env staging      # paste when asked; never on the command line
npx wrangler secret put DISCORD_CHANNEL_ID --env staging
npx wrangler secret put OWNER_PASSWORD --env staging
npx wrangler secret put BACKUP_KEY --env staging
npx wrangler deploy --env staging --var BUILD_COMMIT:$(git rev-parse HEAD)
```

## Check it is staging and healthy (before touching a phone)

Sign in as owner at https://staging.ratlabgolf.com. Then open the owner Drop Watch health panel. It must show:
- Running as **staging · delivery owner only · <commit>**.
- Config OK, with no red errors. `/admin/config` shows `dispatch: "on"`, `memberCap: 100` and the staging API origin.
- Discord check: the bot name, each channel readable, message text visible.
- Checks running about every 10 s. The poll gap median should be near 10 s.

## Then run DEVICE_TEST_PLAN.md on the iPhone.

## Stop or roll back staging
- Stop sending at once: in the health panel, use the kill switch (`POST /admin/kill {"on":true}`). Polling and health keep running.
- Stop everything: `npx wrangler delete --env staging`, or set `DISPATCH_ENABLED = "0"` and redeploy.
- Staging can never affect production devices. Its devices are registered only in staging storage.

## Restore drill (staging only)
1. `GET /admin/backup` (owner) downloads an encrypted file bound to staging.
2. `POST /admin/restore` with that file. The kill switch comes back ON. Old alerts, owner repeats and Discord cursors
   go to quarantine, and current accounts and devices win.
3. Check `GET /admin/quarantine`, then `POST /admin/quarantine {"discard":true}`.
4. Resume only with `POST /admin/kill {"on":false}`.
