# Start here: staging from your iPhone (about 10 minutes, no computer)

Everything runs in Cloudflare. Your computer can stay off the whole time, now and later.
Staging is a separate copy. It can only alert **your own** devices, and it never touches the live Gallery, the live
watcher or any member.

## 1. Approve the staging workflow (one tap, once)
Open the pull request "Add the manual staging workflow" in the GitHub app and tap **Merge**.
- It adds one file, `.github/workflows/staging.yml`, which only runs when you start it.
- Merging deploys nothing. GitHub just needs the file on main before it shows a "Run workflow" button.

## 2. Start staging (this is your deploy approval)
In the GitHub app: **Ratlab-Gallery > Actions > "Staging - deploy Drop Watch (owner only)" > Run workflow**.
(If the app doesn't show the button, use github.com in Safari: same place.)
- **Use workflow from:** `dropwatch-v4.3.2`
- **sending:** `test-only`. Leave it here for the first run.
- Leave **commit** empty.

It takes about 10 minutes, because the full test suite runs first. When it is green, the run's summary says
"Staging is up". It uses the Cloudflare access and owner password you already have, so there are no new secrets.
Discord is not needed for staging.

## 3. Install the staging app
1. In **Safari**, open **https://ratlab-gallery-staging.pages.dev**. A red **STAGING** pill shows at the top.
2. Tap Share > **Add to Home Screen**. The name is **RatLab STAGING**. Keep it; it sits next to your real RatLab app.
3. Open **RatLab STAGING** from the home screen and sign in with your usual owner password.
4. Drop Watch > **Turn on alerts** > Allow.
5. In Settings > Notifications > RatLab STAGING, turn on Lock Screen, Banners and Sounds.

## 4. First test
Drop Watch > owner health panel > **Send test**. Confirm "your phones only". A banner should appear within seconds.
Then follow DEVICE_TEST_PLAN.md, phase 1.

## Later
- **Phase 2:** run the workflow again with **sending = owner-alerts**. Then the health panel's **Run test release**
  button sends a scripted test release through the real watcher, and the alert arrives as "SYNTHETIC TEST · …".
- **Phase 3 (optional):** real Discord. Needs the authorized bot (DISCORD_SETUP.md) and two secrets. It is not
  needed for the iPhone tests.
- **Stop at any time:** in the health panel, tap **Stop all alerts**.
