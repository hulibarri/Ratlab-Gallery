# Round 5: GPT round 4 safety fixes (Dec 9, 2026)

Owner-only staging. No customer notifications, no production change, holdout untouched. Polling unchanged: accessories every 20 s; /store/, gallery putters and apparel rotate every 60 s. The detection engine was not redesigned.

**Unattended scheduling is paused.** `sc-orchestrator/SCHEDULE.txt` has said `disabled` since Dec 9, 01:06 UTC. Fly showed the machine `stopped` after the change, and it stays paused until Vincent re-enables it. Discord Drop Watch keeps running 24/7 on its own.

## GPT's seven regressions: 7 of 7 pass

`sc-orchestrator/test/gpt-round4.mjs` is GPT's file, byte-identical. The output is in `results/gpt-round4.txt`.

| # | GPT check | Fix |
|---|---|---|
| 1 | Manual start honors an exhausted cap | Every start goes through `start()`, which checks `gate()`: kill, breaker, pending stop, cap. `control start` checks it too. |
| 2 | Manual sweep honors an exhausted cap | Same gate. |
| 3 | A running manual session stops at the cap | Tick step 2: kill, breaker and cap stop a running machine before any manual, sweep or wake hold is considered. |
| 4 | Recovery never starts after a breaker or the cap | The hard gates now come before recovery. Recovery also restarts only after a crash exit that Fly recorded. |
| 5 | A failed shutdown does not claim the session ended | `stop()` confirms through Fly. Until Fly shows `stopped`, the session stays open, `pendingStop` is retried and the owner is warned. |
| 6 | Midnight widening gives valid times | `proposeWiden` clamps to 00:00–23:59, and owner inputs are validated. |
| 7 | A failed signal is not committed as baseline | Signals go through an outbox (see below). The baseline leaves out products with undelivered signals. |

## Vincent's eight priorities

1. **Spend cap on every path.**
   * Covered paths: manual start, sweep-now, scheduled windows, Discord wake, recovery, watchdog restart and the beat reply.
   * Billing counts elapsed time between observations, not one minute per tick. Any interval with the machine seen running at either end counts in full, capped at 6 h.
   * A Fly API outage keeps counting as running, so the error is overcounting, never undercounting. Month rollover resets the meter and the warnings.
   * The machine stops 2 minutes before the computed cap. The owner is warned at 80% and again at the cap.
   * The $4.50 is a gross estimate at Fly's list rate ($0.01834/h for shared-cpu-2x 2 GB, plus $0.30/month for the stopped rootfs), not an invoice guarantee.
2. **Stop after any access denial until Vincent approves.**
   * The breaker is checked before recovery and before every start.
   * The monitor exits with code 3 on a denial, and Fly records that code. If the blocked beat is lost, the orchestrator reads the exit code, opens the breaker and does not restart.
   * An unknown exit status also means no restart (fail closed).
   * If the denial warning can't be sent, it is retried every minute until Drop Watch accepts it. Restarts stay blocked throughout.
   * A reset needs `confirm: 'reset'` and is logged in `breakerLog`.
3. **Verified shutdown.**
   * After `fly.stop` the orchestrator reads the machine back. Unless Fly shows `stopped`, `pendingStop` is retried: every minute for 10 tries, then every 10 minutes.
   * The owner is warned after 3 failed tries. The session stays open the whole time, and no start can happen.
   * The monitor is told to stop in every beat reply, and it also stops itself at its own deadline.
   * Live: the kill returned `pending` while Fly showed `stopping`. The next minute it was confirmed `stopped` (exit 143, requested).
4. **Durable signal delivery.**
   * Each signal gets a stable `eventId`: a hash of session, path, level, ids and observedAt.
   * A send counts as delivered only on a 2xx with `ok !== false`.
   * Retries keep the same eventId and the original observedAt, and run at 5 s, 15 s, 30 s, 60 s, then every 2 min, for at most 15 min. After that the signal is reported as undelivered.
   * Products with undelivered signals stay out of the stored baseline, so after a crash the next session signals them again (`atStart`).
   * Drop Watch side (commit 89ad066, not deployed yet):
     - a repeat eventId within 24 h gets `{ok:true, duplicate:true}` and no second alert;
     - an observedAt older than 15 min is record-only (`stale`), with no push.
   * Tests cover 503, timeout, non-ack, the 15-minute limit, a crash, a late duplicate and the end-of-session flush.
5. **The 170-minute hard stop is replaced.**
   * The monitor arms a hard stop at the session deadline plus 10 min, and moves it when the orchestrator extends the session (a Discord wake running into a window). It is never more than 12 h away.
   * A full 550-minute weekday session runs in one process (test).
   * Exit codes:
     - 0 is a planned end, not a crash;
     - 1 is a crash or unhandled error (restart, at most 2);
     - 2 means no session was handed out (restart, at most 2);
     - 3 is a denial (breaker).
6. **Real private iPhone warnings.**
   * Agreed with the Drop Watch thread: the heartbeat carries `warning` = denial | start-failed | stop-failed | cap-80 | cap-reached | monitor-silent | monitor-crashing | fly-unreachable, plus `warningMsg`.
   * Drop Watch sends one private push per kind per 6 h. `test:true` sends a push marked TEST that never enters history.
   * Drop Watch also pushes on its own if the orchestrator's heartbeat is missing for 20 min.
   * `control test-warning` sends simulated warnings only.
   * **Run Dec 9, 01:43–01:46 UTC** (`round1/02-test-results/run12-48207232286/warn.log`), after the key switch, with v2 signatures both ways:
     - the test heartbeat got 200 `{ok:true, pushed:false}`;
     - all 8 simulated warnings got 200 and were accepted (`sent: true`);
     - Drop Watch replied `pushed: true` (TEST push).
   * Vincent confirms on his iPhone that the 8 pushes marked TEST arrived. Nothing was wrong, and no state or history changed.
   * The Drop Watch staging health check at 01:47 UTC confirmed all 8 were pushed. The push service accepted each one for the 1 owner device (journal `warn:test:denial` through `warn:test:cap-reached`).
   * Nothing from the run entered real state or history:
     - the warning log is empty;
     - the stored heartbeat is the real one (state disabled, warning null);
     - the permanent product history is at 0.
   * The test connection signal also queued a TEST email. It logged `NOT_CONFIGURED` because no owner address is saved yet.
7. **Discord stays independent.**
   * Drop Watch confirmed that Discord alerts go out in parallel with the wake call (4 s at most).
   * Its test shows the push going out while `/wake` hangs.
   * Nothing in Discord alerting depends on the orchestrator or the Fly machine.
8. **Christmas capacity.**
   * `cfg.reserves` holds back 10 h for Tue Dec 15. The window plus lead and grace is 9 h 10 min.
   * Before Dec 15, other December activity can't use it. On the day the full cap is available.
   * The live status shows `reservedHours: 10`, `availableHours: 219`.

## Orchestrator hardening (GPT finding 5)

* **Serialized state.** Cron ticks, beats and owner commands run one at a time through a per-object queue: load, work including Fly calls, save. A test without the queue loses the breaker to a racing tick; with the queue it holds.
* **Signature v2** = HMAC(key, `ts.METHOD.path.body`).
  - The monitor and the workflows use v2. Monitor paths refuse v1.
  - Owner paths accept v1 only while `ALLOW_V1_SIG=1`. That is a transition for Drop Watch, which now signs v2.
* **Nonces** are required on every POST and stored for 10 min in Durable Object storage, so they survive restarts.
* **Timestamps** must be 10–16 digits, finite, and within ±2 min.
* **Limits:** bodies are capped at 64 KB, and every reply read is capped.
* Live: unsigned → 401, path-swapped v2 signature → 401, missing nonce → 400.
* **Independent keys: done.**
  - With Vincent's OK, `STAGING_SIGNAL_KEY` and `STAGING_ORCH_KEY` were created on his PC on Dec 9 at 01:37 UTC, with random 32-byte values that were never printed.
  - The orchestrator (cedc201, log line `keys: independent secrets`) and Drop Watch staging (89ad066, 01:41 UTC) both redeployed with them.
  - Signatures are now v2 in both directions (`SIGNAL_SIG_V=2`, `ALLOW_V1_SIG=0`).
  - Keys are no longer derived from the Cloudflare token.

## Live evidence (owner-only staging; test evidence, not a genuine release)

* Raw log: `round1/02-test-results/run11-48204523055/e2e.log`, Dec 9, 01:24–01:29 UTC, on the new image g239bc5b.
* **Discovery sweep:** 4 pages in 30 s, 0 signals, no denial. Exit 0, not a requested stop: the planned end, as designed.
* **Manual session:** 7 checks, p50 2.15 s, outbox 0 pending.
* **Kill:** stop verified (above). `start` and `sweep-now` while killed were both refused with `kill switch is on`.
* **Drop Watch staging:** heartbeat 200 `{ok:true}`, and the record-only listed signal was accepted.
* **Fly event log** (fields the orchestrator now reads): `exit_code`, `oom_killed`, `requested_stop`. Values seen: 0/false/false (planned end) and 143/false/true (killed).
* No real inventory release has happened during any test. Every signal so far is a test signal.

## Actual hosting usage (December, to Dec 9 01:30 UTC)

* **Machine running time, from session history:**
  - Dec 8 sessions: 17.6 + 1.2 + 3.6 min, plus the connectivity tests (a few minutes);
  - Dec 9: 0.5 + 1.6 min;
  - total about 25–30 min, which at $0.01834/h is about **$0.01**.
* **Stopped rootfs:** about 0.9 GB at $0.15/GB-month, which is about $0.04 for Dec 8–31.
* **Expected December total:** well under $0.10 so far. With the schedule paused, nothing more accrues except the rootfs.
* The orchestrator's own meter shows 7.8 min and $0.302. It includes the $0.30 conservative idle allowance. It undercounted the Dec 8 sessions because it counted ticks, which is the defect GPT found.
* Fly's billing page (Free plan, $5 of usage included) is the authoritative figure.
* **Projection** with the schedule re-enabled (Mon–Fri 6:00–15:00 PT plus sweeps): about 220 h and $4.34 for a 23-weekday month (March 2027 simulation, elapsed-time billing). December from Dec 9 is lower.

## Tests (Node 22)

| Suite | Count |
|---|---|
| `sc-orchestrator/test/core.test.mjs` (existing behaviour; recovery tests now give a crash exit) | 25 |
| `sc-orchestrator/test/safety.test.mjs` (new: cap, reserve, breaker, stop, warnings, inputs) | 21 |
| `sc-orchestrator/test/index.test.mjs` (new: serialization, nonces, v2, limits, Fly exit events) | 9 |
| `sc-orchestrator/test/gpt-round4.mjs` (GPT, unchanged) | 7 |
| `fly-monitor/test/runner.test.mjs` | 13 |
| `fly-monitor/test/monitor-lifetime.test.mjs` (new: delivery and lifetime) | 12 |
| `round2/poc/test.mjs` + `gpt-regression.mjs`, `round3/schedule/test.mjs` | 35 + 3 + 9 |

The `fly-monitor` package.json `test` script now runs real files. All outputs are in `results/`.

## Combined readiness for the Dec 15 owner-only pilot

| Item | State |
|---|---|
| Direct monitor safety fixes | Done, deployed to staging, schedule paused |
| Independent keys | Done, both sides redeployed |
| Drop Watch dedupe, stale handling, v2, extra warning kinds | Deployed to staging (89ad066) |
| Real iPhone warning run (simulated failures) | Sent and accepted, 8 of 8; Vincent confirms on his phone |
| Re-enable the schedule | After the warning run passes; Vincent's call (edit SCHEDULE.txt) |
| Dec 15 window | Reserved (10 h); 6:00–15:00 PT covers the ~8:32 AM drop |
| Discord Drop Watch | Independent, 24/7 |

## Still open

* Vincent's confirmation of the 8 TEST pushes on his phone.
* GPT's acceptance asks for a sustained live schedule run. That restarts only when Vincent re-enables the schedule.
* A real release has not been observed by the direct monitor yet. Dec 15 is the first planned one.
