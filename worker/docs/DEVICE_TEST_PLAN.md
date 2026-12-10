# Drop Watch V4.3.2: iPhone device test plan (staging, owner only)

Staging alerts only the owner's devices. No member or customer receives anything. Write down for each test: iOS
version, phone model, network (Wi-Fi/5G), the time sent (health panel) and the time shown.

## Before you start
- iOS **16.4 or later**: Settings > General > About.
- Staging deployed in **test-only** mode (IPHONE_START_HERE.md).
- RatLab STAGING installed from https://ratlab-gallery-staging.pages.dev, opened from the home screen, signed in,
  alerts on. Health panel shows: Running as **staging · delivery owner only**, 1 device (yours).

## Phase 1: owner tests only (DISPATCH_ENABLED=0, synthetic source)
Only owner tests can send in this phase. **Test in 30 s** has the server send the test 30 s later, on its own clock,
so you can lock the phone, switch apps or go offline first. No second device is needed. Each test is a separate alert
with its own id. Tests last 60 s and never repeat.

| # | Test | How | Pass |
|---|---|---|---|
| 1 | Phone locked | Test in 30 s, then lock the phone and put it face down | A lock-screen banner arrives about 30 s later (within **10 s** of the scheduled time). The health panel counts a *test* receipt. |
| 2 | In another app | Test in 30 s, then open another app | A banner shows over the other app |
| 3 | RatLab STAGING open | Send test | It shows **once** |
| 4 | Duplicates | Send test 5 times, about 20 s apart | Exactly **5** banners, and *test* receipts go up by 5. Tests never repeat, so any extra banner is a duplicate. |
| 5 | Expiry while offline | Test in 30 s, then airplane mode on at once. Wait **3 min**, then airplane mode off. | The test fired while you were offline and lived 60 s, so it is **not** shown afterwards |
| 6 | Sending switch off | Look at the health panel | It shows sending stopped (DISPATCH_ENABLED=0), and every test asks "your phones only". Don't tap "Turn sending back on"; the workflow sets this switch. |
| 7 | Isolation | After test 1, open the live Gallery app | Nothing new appears there. Receipts appear only in the staging health panel. The deploy already checked that both push keys are valid and different. |
| 8 | Synthetic release, no alert | Run test release (detect only, no alert) | The toast says "detected · sending is off". **No banner.** The release appears under recent alerts. |
| 9 | Focus / Low Power (record only) | Focus or Low Power on, Test in 30 s, lock the phone | Write down whether it was held or shown, and the delay. This is iOS behaviour. |

**Phase 1 passes when** tests 1 to 8 pass and the median send-to-display (health panel receipts) is under 10 s.

## Phase 2: owner alerts from detected releases (DISPATCH_ENABLED=1)
After phase 1 passes and you approve, the same commit is deployed to `staging-deploy-owner-alerts`. That is the
same staging, with owner-only alerts on. The release source is still the **synthetic test source**:
the health panel's **Run test release** button posts four scripted confirmations from four different synthetic people.
They go through the real watcher (ingest, engine candidate A unchanged, outbox, delivery), with no Discord.
A new test release is allowed only after **21 quiet minutes**, so every run is a new, independent episode and cannot
be swallowed by deduplication.

| # | Test | How | Pass |
|---|---|---|---|
| 10 | Detected release | Phone locked. Tap Run test release. | The toast says "detected". A banner "SYNTHETIC TEST · …" arrives within about 15 s. The health panel's recent alerts show it. |
| 11 | Reminders vs duplicates | Don't tap the alert from test 10 | Owner **reminders** come about every 10 s. They are labelled "(2) … · Tap to stop", "(3) …" and replace the previous banner. Tapping one stops them. A reminder is intentional, not a duplicate. A duplicate would be a second unnumbered banner for the same release. |
| 12 | Kill switch with a NEW episode | Tap Stop all alerts. Wait until 21 min after test 10. Tap Run test release. | The toast says "detected · sending is off". The alert appears in recent alerts. **No banner.** Then turn sending back on. |
| 13 | After kill off | 21 min later, Run test release | A banner arrives again |

**Phase 2 passes when** tests 10, 12 and 13 pass and no alert is ever shown twice.

## Phase 2, automated (V4.3.2 test runner) - your part: one tap to start, one tap on R3
1. Open **RatLab STAGING** from the Home Screen once (loads the new service worker), sign in as owner.
2. Tap **Run automatic test (9 min)**, then lock the phone and leave it (Safari and the app closed).
3. About 6 minutes in, the R3 alert arrives: **tap it** (this tests the real tap path). If you miss it, the plan
   stops R3 itself at 8:35, just before it would expire and the check "R3 stopped by YOUR real tap" is reported as failed.
4. The server runs this by itself (offsets from start, 30 s after the tap):
   | Time | Step | What you should see |
   |---|---|---|
   | 0:00 | Release R1 (simulated, isolated engine state) | R1 alert; reminders replace it (one banner) |
   | 0:35 | Server acknowledges R1 (simulated tap) | R1 reminders stop |
   | 1:00 | Duplicate probe, first copy | "Staging test: duplicate check" once |
   | 1:04 | Same alert id again | Only "Staging test: duplicate blocked" notice |
   | 1:20 | Replay old messages | Nothing (0 new alerts expected) |
   | 1:40 | Kill switch on (by test plan) | Nothing |
   | 1:45 | Release R2 while killed | **No** R2 banner (detected, held) |
   | 5:00 | Kill switch off | Nothing |
   | 5:20 | Expired alert probe | Only "Staging test: expired alert blocked" notice |
   | 5:50 | Release R3 | R3 alert, one banner that updates every 10 s: **tap it** |
   | 8:35 | Fallback: plan stops R3 if not tapped | - |
   | 8:40 | Remove a stale owner registration (Apple accepted 3+ sends, never reported back, while another device did) | - |
   | 8:45 | End; kill restored only if the plan set it | - |
5. Results: `GET /admin/results` has `checks` (12 pass/fail outcome checks; "completed" alone is not a pass),
   every send per device and reminder number with its provider status, service worker receipts with the number of
   banners on screen, and timings split into first display and reminders (each from its own send).

## Phase 3 (optional): real Discord, only after the bot is authorized
- It needs the authorized bot (DISCORD_SETUP.md) and the secrets STAGING_DISCORD_TOKEN and STAGING_DISCORD_CHANNEL_ID.
  The workflow then switches the source to Discord automatically.
- Candidate A needs **several independent people** to confirm a release. One trusted account is not enough, and
  that rule must not be changed for testing. So do NOT post fake drop messages in the live community. Use either:
  - a **private test server/channel** with at least three consenting people posting fresh, release-specific
    confirmations within 3 minutes; or
  - simply wait for a **real drop** while staging watches.
- Email comparison: only a real Scotty Cameron drop produces a real email. Comparing push time with email time on a
  real drop is useful evidence, but it is **not** a staging gate.

## After all this (still needs Vincent's approval)
A members pilot needs: phases 1 and 2 passed, ideally on two iPhones; written approval in MEMBER_DELIVERY_APPROVED;
a production deploy that Vincent approves; and the shadow period agreed with GPT (30 days and 5 real releases).
