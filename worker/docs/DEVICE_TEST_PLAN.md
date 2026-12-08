# Drop Watch V4.3.2: iPhone device test plan (staging, owner only)

Staging alerts only the owner's devices. No member or customer receives anything. Write down for each test: iOS
version, phone model, network (Wi-Fi/5G), the time sent (health panel) and the time shown.

## Before you start
- iOS **16.4 or later**: Settings > General > About.
- Staging deployed with **sending = test-only** (IPHONE_START_HERE.md).
- RatLab STAGING installed from https://ratlab-gallery-staging.pages.dev, opened from the home screen, signed in,
  alerts on. Health panel shows: Running as **staging · delivery owner only**, 1 device (yours).

## Phase 1: scoped owner tests only (DISPATCH_ENABLED=0)
Only the "Send test" button can send in this phase. Each test is a separate alert with its own id.

| # | Test | How | Pass |
|---|---|---|---|
| 1 | App closed, phone locked | Send test, confirm "your phones only" | Lock-screen banner within **10 s**. The health panel counts a *test* receipt. |
| 2 | Phone unlocked, in another app | Send test | Banner within 10 s |
| 3 | RatLab STAGING open | Send test | It shows **once** |
| 4 | Duplicates | Send test 5 times, about 20 s apart | Exactly **5** banners, and test receipts go up by 5 |
| 5 | Expiry | Airplane mode on. Send test. Wait **2 minutes** (a test lives 60 s). Airplane mode off. | The old test is **not** shown |
| 6 | Sending switch is off | Look at the health panel | It shows sending stopped (DISPATCH_ENABLED=0), and every Send test asks "your phones only". Don't tap "Turn sending back on" in this phase: the switch is set by the workflow. The kill-switch test is test 12. |
| 7 | Isolation | After test 1, open the live Gallery app | The live app shows nothing new. All receipts appear only in the staging health panel. The workflow already checked that staging and production use different push keys. |
| 8 | Focus / Do Not Disturb (record only) | Focus on, Send test | Write down whether it is held or shown. This is iOS behaviour. |
| 9 | Low Power Mode (record only) | Low Power on, locked 10 min, Send test | Write down the delay |

**Phase 1 passes when** tests 1 to 7 pass and the median send-to-display (health panel receipts) is under 10 s.

## Phase 2: owner alerts from detected releases (DISPATCH_ENABLED=1)
Run the workflow again with **sending = owner-alerts**. The release source is still the **synthetic test source**:
the health panel's **Run test release** button posts four scripted confirmations from four different synthetic people.
They go through the real watcher (ingest, engine candidate A unchanged, outbox, delivery), with no Discord.
A new test release is allowed only after **21 quiet minutes**, so every run is a new, independent episode and cannot
be swallowed by deduplication.

| # | Test | How | Pass |
|---|---|---|---|
| 10 | Detected release | Phone locked. Tap Run test release. | The toast says "detected". A banner "SYNTHETIC TEST · …" arrives within about 15 s. The health panel's recent alerts show it. |
| 11 | Owner repeats and tap to stop | Don't tap the alert from test 10 | It repeats on the owner schedule. Tapping it stops the repeats. |
| 12 | Kill switch with a NEW episode | Tap Stop all alerts. Wait until 21 min after test 10. Tap Run test release. | The toast says "detected · sending is off". The alert appears in recent alerts. **No banner.** Then turn sending back on. |
| 13 | After kill off | 21 min later, Run test release | A banner arrives again |

**Phase 2 passes when** tests 10, 12 and 13 pass and no alert is ever shown twice.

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
