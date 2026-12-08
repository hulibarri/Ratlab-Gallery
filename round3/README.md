# Round 3: a cost-minimizing, window-scheduled direct monitor

Prepared Dec 8, 2026. Nothing was purchased or deployed. No request in this round went to scottycameron.com except the approved calibration and soak runs (round 2, doc 12).

| Doc | What |
|---|---|
| `01-RELEASE-HISTORY-AND-WINDOWS.md` | weekday, month, category and time of day over 12+ months; the 90/95/99/100% windows; scheduled releases vs surprise drops; holidays, DST and schedule drift |
| `02-HOSTING-AND-BILLING.md` | hourly hosts; whether stopping ends billing or the machine must be destroyed; cost per schedule; measured resources |
| `03-AUTOMATION-DESIGN.md` | automatic start, connectivity check, monitor, shutdown; fuses and breaker; stored baseline; Discord-incoming wake |
| `04-COMPARISON-AND-RECOMMENDATION.md` | speed, coverage, reliability and cost for each configuration; recommendation; approval steps |
| `schedule/schedule.mjs` | Pacific-clock scheduler: windows, skip and extra dates, lead and grace, Discord wake, widen proposals, monthly cap |
| `schedule/test.mjs` | 9 tests (DST in both seasons and change weeks, holidays, cap, breaker, wake bounds); run `node round3/schedule/test.mjs` |
| `schedule/cost.mjs` | monthly hours and cost per schedule and host; run `node round3/schedule/cost.mjs` |
| `schedule/orchestrator.sketch.mjs` | how a Cloudflare cron Worker would drive a Fly Machine (sketch, not deployed, no secrets) |

**Short answer:**
* Run the direct monitor Mon to Thu 8:15 to 9:45 PT on a Fly.io Machine that is stopped the rest of the time, at about $1.25 a month.
* Let a Discord "incoming" wake it outside that window.
* Keep Discord Drop Watch on 24/7.
* In the last year that window covered every observed drop, and the direct path alerts in about 12 s instead of about 60 s.

**Limits of the data:** per-drop times were not available, only Drop Watch v3's aggregate (17 drops, all 8:32 to 9:34 PT). With 17 drops, the 95%, 99% and 100% windows cannot be told apart.
