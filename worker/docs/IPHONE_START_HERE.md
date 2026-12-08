# Start here: staging on your iPhone (no computer)

Everything runs in Cloudflare. Your computer can stay off, now and later. Staging is a separate copy: it can only
alert **your own** devices, and it never touches the live Gallery, the live watcher or any member.

## 1. Deploy (done by Claude after your approval)
Staging is deployed by pushing the exact reviewed commit to the branch `staging-deploy`. That branch is not `main`,
so neither the live GitHub Pages site nor the production worker rebuilds. The workflow:
1. runs the full test suite;
2. deploys the staging watcher in **test-only** mode with the **synthetic** release source (no Discord);
3. publishes the staging site;
4. verifies everything over HTTPS.

You don't need to merge anything or tap any button in GitHub.

## 2. Install the staging app
1. In **Safari**, open **https://ratlab-gallery-staging.pages.dev**. A red **STAGING** pill shows at the top.
2. Tap Share > **Add to Home Screen**. The name is **RatLab STAGING**; keep it. It sits next to your real RatLab app.
3. Open **RatLab STAGING** from the Home Screen, sign in with your usual owner password, then go to Drop Watch >
   **Turn on alerts** > Allow.
4. In Settings > Notifications > RatLab STAGING, turn on Lock Screen, Banners and Sounds.

## 3. First test
Drop Watch > **Test in 30 s**, then lock your phone and put it down. A banner should appear about 30 s later.
Then follow DEVICE_TEST_PLAN.md, phase 1.

## Phase 2 (automatic)
Open RatLab STAGING, tap **Run automatic test (8 min)**, lock the phone. About 6 minutes in,
tap the R3 alert. After about 9 minutes tell Claude what you saw. Details: DEVICE_TEST_PLAN.md, "Phase 2, automated".

## Later (each needs your OK)
- **Phase 2:** Claude pushes the same commit to `staging-deploy-owner-alerts`. That turns on owner-only alerts from
  detected releases. The health panel's **Run test release** button then sends a scripted release through the real watcher.
- **Phase 3 (optional):** real Discord, once the authorized bot exists (DISCORD_SETUP.md).
- **Stop at any time:** health panel > **Stop all alerts**.
