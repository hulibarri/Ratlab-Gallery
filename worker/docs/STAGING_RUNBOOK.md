# Drop Watch V4.3.2 staging runbook

The simplest path is IPHONE_START_HERE.md (everything from an iPhone). This page is the reference.

## What staging is
| | Production (unchanged, still v3) | Staging |
|---|---|---|
| Site | gallery.ratlabgolf.com | **https://ratlab-gallery-staging.pages.dev** (custom domain staging.ratlabgolf.com optional) |
| Watcher | api.ratlabgolf.com, worker `ratlab-drop-watch` | staging-api.ratlabgolf.com, worker `ratlab-drop-watch-staging` (custom domain and TLS are created by the deploy) |
| Storage, accounts, push keys, devices | its own | its own (starts empty) |
| Who can be alerted | v3 today | owner devices only, enforced by config |
| Release source | Discord | **synthetic test releases** until the authorized bot's secrets exist, then Discord |
| Home-screen app | RatLab Gallery | **RatLab STAGING**, with a red STAGING pill |

Never use ratlab-gallery-preview.pages.dev for this: its /api goes to production.

## One workflow does everything
`.github/workflows/staging.yml` is manual only and runs in the `staging` environment. It:
1. runs the full test suite (dependencies, the real workerd runtime and the load test) on the exact commit;
2. deploys the staging watcher. The **sending** choice sets DISPATCH_ENABLED: test-only = "0" (only the scoped owner
   test sends), owner-alerts = "1". The release source is set automatically: Discord when STAGING_DISCORD_TOKEN and
   STAGING_DISCORD_CHANNEL_ID exist, synthetic otherwise;
3. stores the secrets through Cloudflare. The owner password is STAGING_OWNER_PASSWORD if set, else the existing
   OWNER_PASSWORD. The production/personal DISCORD_TOKEN is never used;
4. assembles the site, including `manifest-staging.webmanifest`, and fails the build if it is missing or wrong;
5. publishes the site to the Pages project `ratlab-gallery-staging`;
6. verifies over HTTPS:
   - the manifest returns 200 and its name and id parse;
   - the site serves the staging pages;
   - the staging API answers on its custom domain with TLS;
   - CORS allows the staging site;
   - the staging push key differs from production's.

   It also reports whether the optional custom domain answers;
7. writes a summary with the link to open on the iPhone.

## Optional: custom domain staging.ratlabgolf.com
Cloudflare dashboard (works in Safari) > Workers & Pages > ratlab-gallery-staging > Custom domains > Set up a domain >
`staging.ratlabgolf.com`. Cloudflare adds the DNS record and certificate. Both origins are already allowed. Install the
app from just one of the two, because each origin is a separate app on the phone.

## Stop or remove
- Stop sending: health panel > **Stop all alerts**.
- Back to owner-test-only: run the workflow with sending = test-only.
- Remove staging completely: Cloudflare dashboard > Workers & Pages > delete `ratlab-drop-watch-staging` and
  `ratlab-gallery-staging`. Production is unaffected.

## Restore drill (staging only; needs STAGING_BACKUP_KEY)
1. `GET /admin/backup` returns an encrypted file bound to staging.
2. `POST /admin/restore`. The kill switch comes back ON. The outbox, owner repeats and cursors go to quarantine, and
   current accounts and devices win.
3. Check `GET /admin/quarantine`, then `POST /admin/quarantine {"discard":true}`.
4. Resume with `POST /admin/kill {"on":false}`.
