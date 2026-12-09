# Round 7: GPT round 6 findings, Discord early wake, automated tests (Dec 9, 2026)

Owner-only staging. No customer notifications. No production change. Detection engine, holdout and polling rate are unchanged (accessories every 20 s, other pages rotating every 60 s). The Mon–Fri 6:00–15:00 PT schedule (9 AM–6 PM ET), 2-hourly sweeps, $4.50 cap, 10 h Dec 15 reserve, independent keys and stop-on-denial breaker are unchanged. Automatic monitoring stays enabled (Vincent approved continuing it, Dec 9 04:38 UTC).

## GPT round 6 findings: 3 of 3 pass

`sc-orchestrator/test/gpt-round6.mjs` is GPT's file, unchanged (`results/gpt-round6.txt`). Commit aa7c513.

| # | Finding | Fix |
|---|---|---|
| 1 | An empty HTTP 200 `{}` counted as a delivered warning | A warning counts as delivered only if the reply is 2xx, JSON `ok:true`, and echoes `warning` equal to the kind sent. Drop Watch's `pushed` and `duplicate` flags are recorded with each alert and shown in `/status`. Unacknowledged alerts are retried (up to 60 tries). |
| 2 | A clean exit (code 0, not requested) in the middle of scheduled monitoring sent no warning | Any exit that is not a crash and not a planned end (clean exit, external stop, unknown) now sends a new `monitor-exited` owner warning, does not restart (fail closed) and pauses until the window ends. Drop Watch staging accepts the new kind. |
| 3 | Daily uptime left paused minutes out of the denominator | `windowMin` counts every scheduled minute, including paused and disabled ones; `enabledMin`, `pausedMin` and `coveredMin` are recorded separately. Gaps between ticks are walked minute by minute, so a gap across midnight lands on the right days. p50/p95 come from a daily histogram of every page load. |

## Discord early wake: bug found and fixed

The first automated wake test (04:44:57 UTC) sent `discord-heads` and the orchestrator refused it: it only accepted `discord-incoming`, and candidate A (the default Drop Watch engine) only ever sends heads-up and LIVE, never incoming. So a real Discord heads-up would not have woken the browser.

Fix 582bb65: `discord-heads`, `discord-incoming` and `discord-live` all wake the browser (LIVE also records a widening proposal for owner approval). Unknown reasons get HTTP 400. Each wake call is logged with its outcome and reason (`wakeLog` in `/status`). The 2-per-day and 20-minute limits are unchanged. New tests in `safety2.test.mjs`.

## Live automated wake test: pass (no tap needed)

Log: `round1/02-test-results/run15-48231854318/watch-wake.log` (workflow `sc-watch.yml`).

* 04:53:41.870Z: Drop Watch staging's CI wake test sent a signed (v2) `/wake`, reason `discord-heads`, event id `Cmxfnklmt:heads`.
* The orchestrator answered `woke:true` (enabled, outside the weekday window) and opened a "discord wake" session ending 05:13.
* The Fly machine started; first heartbeat 04:54:21 (about 40 s after the wake).
* 79 page checks, page-load p50 about 1.8 s, no denial or challenge.
* The session ended at its deadline; by 05:15:40 the orchestrator was idle and Fly showed the machine stopped.

This proves the path Discord signal → orchestrator → Fly browser → automatic shutdown, using the synthetic staging source.

## Real Discord bot: not connected yet

The staging Discord source is still synthetic. Connecting Vincent's authorized bot is being done in the Drop Watch production-prep work, which needs Vincent's own steps (bot token is set by him, never by us). The wake contract above is what that bot will call; no orchestrator change is needed when it connects. Production Drop Watch v3 keeps watching Discord independently meanwhile.

## Warning delivery, live

The `monitor-exited` test warning (04:51 UTC) got `{ok:true, warning:"monitor-exited", warningId, pushed:true}` from Drop Watch staging, so the new echo check works end to end.

## Daily record (automatic)

Kept per Pacific date for 120 days; last 14 days in `/status` as `daily`. Dec 8 PT (includes drills and the wake test):

| Field | Value |
|---|---|
| Catalog accuracy | 100% (98 comparisons) |
| Page reads | 109 of 109 OK |
| Page load p50 / p95 / max | 2.0 s / 4.0 s (histogram bucket) / 4.4 s |
| Runtime / cost | 52.5 min / $0.016 |
| Sessions / sweeps | 7 / 1 |
| Signals | 1 delivered, 0 retries, 0 undelivered |
| Errors / warnings / denials / restarts | 9 / 0 / 0 / 4 (errors and restarts are from drills) |

Uptime shows "null" for Dec 8 PT because no scheduled window fell on that date after the record started (the windows are Mon–Fri daytime).

## Usage and cost

Orchestrator meter for December after the wake test: 60.3 runtime minutes, $0.318 including Fly's $0.30 rootfs allowance. Cap $4.50; 10 h stay reserved for Dec 15. The Fly invoice itself can't be read with the app-scoped token; a read-only org token (Vincent's choice) would allow that.

## Automated testing

| Workflow | Trigger file | What it does |
|---|---|---|
| `sc-orchestrator.yml` | code push | all offline tests, then deploys staging orchestrator |
| `sc-e2e.yml` | `E2E.txt` | end-to-end session |
| `sc-warn.yml` | `WARN.txt` | simulated warnings by kind, checks echo/pushed |
| `sc-trial.yml` | `TRIAL.txt` | failure-path drills (crash, silent, denial-exit, signal, cap) |
| `sc-watch.yml` | `WATCH.txt` | watches a wake from start to automatic stop |

Offline: 164 tests, all passing (`results/`).

## Still needs Vincent

* Connecting his authorized Discord bot (Drop Watch production prep).
* Anything for customers or production (not authorized).
