# Drop Watch V4.3.1: iPhone device test plan (staging)

Goal: prove on a real iPhone that a Vault alert shows up within seconds and only once. It must expire if it is late,
obey the kill switch, and that it is far faster than email. Every test here runs against staging only (see
STAGING_RUNBOOK.md). No member receives anything: staging is owner-only by configuration.

## Phone setup
| Check | Expected |
|---|---|
| iOS version: Settings > General > About | **16.4 or later** (web push needs it). Record the exact version. |
| Open https://staging.ratlabgolf.com in **Safari** | A red **STAGING** pill shows in the header. |
| Share > **Add to Home Screen** | The suggested name is **RatLab STAGING**. Keep it. It is a separate app from the real RatLab Gallery icon. |
| Open from the home-screen icon (not Safari) | Web push works only from the home-screen app. |
| Sign in with the staging owner password | Owner tools appear. |
| Drop Watch > Turn on alerts > Allow | The health panel shows 1 owner device. |
| Settings > Notifications > RatLab STAGING | Allow, Lock Screen, Banners, Sounds on. **Time Sensitive** on if offered. |

## Tests (write down time sent, time shown and result for each)
| # | Test | How | Pass |
|---|---|---|---|
| 1 | Scoped owner test, app closed, phone locked | Health panel > Send test (owner) from a computer | Banner on the lock screen within **10 s**. Receipt counted as a *test*. |
| 2 | Same, phone unlocked in another app | | Banner within 10 s |
| 3 | Same, RatLab STAGING open | | It shows once (no in-app duplicate) |
| 4 | **Duplicate check**: send test 1 five times, 20 s apart | | Exactly 5 banners, never 10. Receipts = 5. |
| 5 | **Real alert path**: post a drop-like message in a channel the bot watches, using an authorized author | Use a test message the owner writes | Banner within **~15 s** of posting (10 s poll + send). Receipt counted as an *alert*. |
| 6 | **Owner repeat + ack**: let alert 5 sit without tapping | | It repeats per the repeat schedule. Tapping it stops the repeats. |
| 7 | **Expiry**: airplane mode on, send a test, wait 2 min, airplane off | | A test past its 60 s life is NOT shown (or is dropped by the phone). No stale alert appears. |
| 8 | **Kill switch**: turn the kill switch on, repeat test 5 | | No banner. The health panel shows the kill as on. An unscoped test is refused; a scoped owner test still arrives. |
| 9 | Kill off again, repeat test 1 | | Arrives |
| 10 | **Focus / Do Not Disturb** on | Send test | Record it: held or delivered (Time Sensitive). This is iOS behaviour, not a bug. |
| 11 | **Low Power Mode** on, phone locked 10 min | Send test | Record the delay |
| 12 | **Phone off overnight / no signal for 1 h** | Send test, then reconnect | Old test not shown once its life has passed |
| 13 | **Email comparison** | For test 5, note when the matching email arrives | Push should beat email by minutes. Record both. |
| 14 | Remove the home-screen app, reinstall, sign in again | | The old device is gone from health after the first failed send. The new device works. |

## Record
For each row: iOS version, phone model, network (Wi-Fi/5G), time sent (from the health panel), time shown, and
duplicates. The health panel's "receipts" row shows the median time from send to display for alerts and for tests,
separately.

## Pass bar to move on to a members pilot (still needs Vincent's approval)
- Tests 1, 2, 4, 5, 7 and 8 pass on at least one iPhone. Two iPhones are better, on different carriers.
- Median send-to-display under 10 s, no duplicates, and no expired alert ever shown.
