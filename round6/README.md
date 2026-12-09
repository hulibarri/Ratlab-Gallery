# Round 6: GPT round 5 fixes and the bounded live trial (Dec 9, 2026)

Owner-only staging. No customer notifications. No production change. The holdout, the detector and the polling rate are unchanged: accessories every 20 s, the other three pages rotating every 60 s. The independent keys, the $4.50 cap, the Mon–Fri 6:00–15:00 PT schedule (9 AM–6 PM ET), the 2-hourly sweeps and the 10 h Dec 15 reserve are all unchanged.

The automatic schedule was paused at 03:00 UTC when GPT's round 5 review arrived. It was **re-enabled at about 03:55 UTC** under Vincent's conditional approval ("re-enabling automatic monitoring once all four Round 5 regression fixes have passed"): all four pass and so did the live trial.

## GPT round 5 regressions: 4 of 4 pass

`sc-orchestrator/test/gpt-round5.mjs` is GPT's file, unchanged. Output is in `results/gpt-round5.txt`.

| # | Finding | Fix |
|---|---|---|
| 1 | The cap branch closed the session before a denial exit was latched | New step 0 in every tick: any Fly exit with code 3, not a requested stop, latches the breaker. It runs before the pending stop, kill, cap and session end are handled. Each exit is processed once (key: code, time, requested), and an owner reset marks the current exit as processed, so an old exit can't undo the reset. A new denial exit latches again. |
| 2 | A stale heartbeat could replace the baseline | The baseline, telemetry and lastBeat change only on a beat from the current, open session. Any other beat is told to stop. A denial reported from any authenticated sender still opens the breaker (fail safe) but never touches the baseline. |
| 3 | `isAck({})` was true | Only an explicit `{ok:true}` counts as delivery. That includes Drop Watch's `duplicate:true` and `stale:true` replies. Empty, invalid or error replies count as not delivered. Log-only mode answers `{ok:true, logOnly:true}` inside the monitor. |
| 4 | A Fly outage at the cap only logged an error | If the machine must not run (kill, breaker or cap) and may be running, a blind pending stop is recorded and a stop is sent: every tick for 10 tries, then every 10 min. The owner is warned after 3 tries, and the stop is confirmed once Fly answers again. The monitor also gets an independent **budget deadline**: its session end is never later than the point where the remaining budget (cap minus reserve minus margin) would run out, and its own hard stop never goes past that, even with the orchestrator and Fly API unreachable. One unobserved gap is now billed for up to 12 h, the monitor's longest possible lifetime (was 6 h). |

The meter is still an estimate, not an invoice guarantee. Its error leans toward overcounting.

## New: automatic daily record (Vincent, Dec 9)

This is stored for each Pacific date in the orchestrator, kept for 120 days, shown in `/status` as `daily` for the last 14 days, and sent with every heartbeat. Each day records:

* uptime: window minutes covered by a fresh beat, out of scheduled window minutes;
* catalog accuracy: tiles parsed vs the page's own "Showing N results" count, per page;
* reads and successful reads;
* response time: p50, p95 and max;
* runtime and cost;
* sessions and sweeps;
* signals delivered, retried and undelivered;
* errors, warnings, denials and restarts.

The trial day's record: catalog accuracy 100% (23 of 23 comparisons), 26 of 26 reads OK, p50 2.0 s, p95 4.4 s, 17.1 runtime minutes, $0.005. Test drills are included, so the error and restart counts are drill counts.

## Bounded owner-only live trial (Dec 9, 03:13–03:32 UTC; log `round1/02-test-results/run13-48219209630/trial.log`)

This was a real Fly machine, the real orchestrator and real Drop Watch staging. Drills reach real failure paths through the signed orchestrator; the monitor is told what to do with its session. No drill touches the website's access controls. The denial drill exits with code 3 **without reading any page**. Warnings raised during a drill go out as TEST pushes, so they can't use up Drop Watch's 6-hour real-warning dedupe.

| Step | What happened | Result |
|---|---|---|
| 1. Signal delivery and automatic shutdown | 3-min manual session: 11 page reads, no denial. One test:true drill signal went through the real outbox: Drop Watch answered `ok:true, recordOnly`. The same eventId sent again got `ok:true, duplicate:true`. The session ended by itself at its deadline and Fly showed the machine stopped. | Pass |
| 2. Crash drill | The monitor exited with code 1 three times. Fly recorded exit 1 each time; the orchestrator restarted twice, then gave up and left the machine stopped. A `monitor-crashing` TEST push was sent. | Pass; push seen on Vincent's iPhone |
| 3. Silent drill | The watchdog saw no beats for 3 min and stopped the machine. Fly first reported "stopping". **The planned restart was dropped** because the stop was confirmed a tick later, and the session was closed instead. | **Bug found → fixed** (6568951, new test). Re-run below. |
| 4. Denial-exit drill | The monitor exited with code 3 and no page read. The breaker latched from Fly's exit code and a `denial` TEST push was sent. `start` while blocked was refused, and a reset without confirm was refused. The owner reset (with confirm) was logged in `breakerLog`. | Pass; push seen on Vincent's iPhone |
| 5. Cap drill | During a running session (15 reads, p50 1.9 s), the cap was made to count as reached. The orchestrator stopped the machine: Fly showed "stopping", then a confirmed stop (exit 130, requested). The session was closed as "monthly cap reached" and a `cap-reached` TEST push was sent. The real month's warning flag was untouched. | Pass |

Drop Watch's own push journal (staging, 03:33 UTC) shows these, each accepted for 1 owner device:

* 03:14:08: the drill signal, record-only, with one TEST discovery push. The repeated eventId was answered `duplicate:true` before logging, so there was no second push.
* 03:20:25: monitor-crashing.
* 03:26:25: denial.
* 03:30:25: cap-reached.

Nothing reached Drop Watch's real warning log or the permanent product history (0); the drill product went to the throwaway test history. The silent re-run's `monitor-silent` push (03:49:25) was confirmed the same way at 03:51 UTC, and the warning log was still empty.

**Push text bug.** Vincent's screenshot of the crash-drill push showed "· [object Object]" at the end. Drop Watch appended `String(b.session)`, and `session` is an object in the heartbeat. It was fixed in Drop Watch staging f966cd5 at 03:25 UTC: the push body is now only `warningMsg`, every text field goes through a strings-only filter, and a test uses the exact heartbeat shape. The denial-drill push at 03:26 arrived without it, and Vincent sent a screenshot of it.

**Silent drill re-run after the fix** (03:37–03:51 UTC; log `round1/02-test-results/run14-48222304908/trial-silent.log`):

1. The monitor stayed silent. After 3 min the watchdog stopped it, and Fly reported "stopping" (`pendingStop.restart: true`).
2. The stop was confirmed at 03:42 and **the restart happened** (Fly: start 03:42:26).
3. The restarted monitor was silent too. After 6 more minutes the watchdog gave up and sent a `monitor-silent` TEST push.
4. The machine was stopped and verified (Fly: stopping 03:49:25, exit 143 requested at 03:49:32).

Result: **Pass.**

Fly's event log for the restarted run shows 7.10 running minutes (03:42:26–03:49:32). The orchestrator meter billed 8 minutes for the same span: a conservative overcount of under 1 minute.

## Actual hosting usage

* **Orchestrator meter, December** (elapsed-time billing, conservative): 24.9 machine-minutes after the trial, $0.308. That figure includes the flat $0.30 allowance for the stopped root filesystem, so running time is about $0.008.
* **Fly's own record**: the machine's event log in the Machines API keeps only the most recent events. Its 5 events cover the final 4 minutes of the trial, which match the meter for that span; it can't cover the whole trial.
* **The invoice itself** is on Fly's billing page. The app-scoped token can't read billing. Reading it automatically would need a read-only organization token, which is Vincent's choice to create. Until then, the Fly Usage page is the authoritative number. The Free plan includes $5 a month, and everything so far is well under $0.10.
* **Projection with the schedule re-enabled:** about 220 h and $4.34 for a 23-weekday month. December from today is lower. 10 h is held for Dec 15.

## Discord (stated accurately)

* Vincent's **live** Discord monitoring is the production Drop Watch (v3). It runs 24/7, independently of everything here.
* The **staging** combined system uses a **scripted (synthetic) Discord source**, not the real bot. Connecting the real bot in staging needs Vincent to create and invite it, plus his "start observation" approval. That is not done.
* The early-wake path (Discord release → merger → signed v2 `/wake` → orchestrator) can be proven with the synthetic source: one "Run test release" tap by Vincent on the staging dashboard. The orchestrator now logs every wake call (`wakeLog` in status). Result: pending Vincent's tap (requested Dec 9, 03:55 UTC).

## Tests

| Suite | Count |
|---|---|
| sc-orchestrator core | 25 |
| sc-orchestrator safety (round 4) | 21 |
| sc-orchestrator safety2 (round 5 fixes, daily record, drills, watchdog finding) | 16 |
| sc-orchestrator index (serialization, nonces, v2) | 9 |
| GPT round 4 / round 5 | 7 / 4 |
| fly-monitor runner / delivery and lifetime (incl. drill signal) | 13 / 13 |
| round2 detector and merger, GPT regression, round3 schedule | 35, 3, 9 |

Outputs are in `results/`. CI runs all of them before every deploy.

## Automated testing

Every live check runs from a GitHub workflow on this branch. Nothing needs a PC or a person, except looking at the phone and the one dashboard tap.

| Workflow | Trigger | What it runs |
|---|---|---|
| `sc-orchestrator.yml` | code change | All suites, then deploy |
| `sc-e2e.yml` | `E2E.txt` | Sweep, session, kill with verified stop, security checks |
| `sc-warn.yml` | `WARN.txt` | Simulated warning of each kind |
| `sc-trial.yml` | `TRIAL.txt`, optionally `steps:` | The drill trial |

## Readiness for Dec 15 (owner-only pilot)

| Item | State |
|---|---|
| GPT round 4 (7) and round 5 (4) regressions | Pass |
| Live trial (delivery, shutdown, crash, denial, cap) | Pass; one bug found and fixed (silent re-run above) |
| Real-path warnings on the iPhone | All 4 drill kinds pushed (Drop Watch journal); crash and denial pushes also confirmed by Vincent's screenshots |
| Daily record | Live |
| Schedule | Re-enabled Dec 9 ~03:55 UTC (Mon–Fri 6:00–15:00 PT, sweeps every 2 h, $4.50 cap, 10 h Dec 15 reserve) |
| Real Discord bot in staging | Not connected (production Drop Watch v3 covers Discord) |
| Fly invoice read automatically | Not possible with the app token |
