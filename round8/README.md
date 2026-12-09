# Round 8: GPT round 7 findings, cost correction, production readiness (Dec 9, 2026)

The direct monitor is the inventory part of the combined production readiness package. Drop Watch builds the combined ZIP.

Current state:
* **Still owner-only staging.** Nothing has been deployed to production.
* The production cutover is prepared on a branch. It needs Vincent's "push" and one key-creation step on his PC.
* No customer notifications. The detector, holdout, polling rate, region (lax), $4.50 cap and 10 h Dec 15 reserve are unchanged.

## GPT round 7: 2 of 2 pass

`sc-orchestrator/test/gpt-round7.mjs` is GPT's file, unchanged (`results/gpt-round7.txt`). Commit 8fb046b.

### 1. Duplicate Discord wakes

**Finding:** a duplicate logical Discord wake used both daily slots.

**Fix:**
* `/wake` is now idempotent per logical event. The key is `eventId`, or `eid`, which Drop Watch already sends, for example `Cmxfnklmt:heads`.
* A repeat within 24 h, whatever its nonce or timestamp, gets `{ok:true, duplicate:true}` and changes nothing.
* A different event that arrives while a wake is open (for example LIVE after a heads-up) **extends** the open wake and does not use a second slot. The extension never goes past 40 min (2 × 20) after first acceptance, and the open session's end moves with it.
* Two slots per day remain. A third distinct release is refused ("daily wake limit reached"). The breaker, kill switch, cap and disabled state still block every wake.
* **Accepted, started and monitoring are reported separately:**
  * the `/wake` reply carries `accepted`, `extended`, `machineStarted` and `firstBeatAt`;
  * `/status` shows `wakeState` with `acceptedAt`, `startedAt` and `firstBeatAt` (the browser's first check).

### 2. Ledger gaps

**Finding:** a 30 min observation gap counted only 10 window minutes.

**Fix:**
* Every scheduled minute counts in `windowMin`, however long the gap (up to 14 days).
* Only the last 2 minutes are classified from the current state.
* Older gap minutes are recorded as `unknownMin`. They are never counted as covered and never backfilled from the current heartbeat or switches.
* The daily record now shows `unknownMin`.

New tests: `sc-orchestrator/test/wake-ledger.test.mjs` (7).

## Cost correction (Vincent's Dec 9 choice; live on staging, 6f6842c)

GPT's snapshot predates this change, which is already deployed.

* **Meter at the Fly list price for lax:** iad $0.000005167/s × lax markup 1.1995 = **$0.02232/h**. The old rate was $0.01834/h, which is iad over 730 h and 18% low.
* **Stopped disk:** $0.15/month (about 0.9 GB at $0.15/GB-month, rounded up to 1 GB). It was $0.30.
* **Cap:** (4.50 − 0.15) / 0.02232 = 194.9 h. 10 h is held for Dec 15, so 184.9 h is available before then.
* **Schedule:** cfg version 4, which uses date-effective `weeklyFrom`.
  * Through Dec 31: Mon–Fri 06:00–15:00 PT (9 AM–6 PM ET).
  * **From Jan 1, 2027:** Mon–Fri 06:00–13:00 PT (9 AM–4 PM ET).
  * Lead/grace of 5 min, 2-hourly sweeps, the Discord wake and owner skip/extra dates are kept. Dates are decided on the Pacific clock, so midnight and DST need no special handling.
* **Status separates accrued from conservative cost:**
  * `costAccruedUsd`: run time plus disk for the days so far.
  * `costMonthUsd`: run time plus the whole month's disk, used for the cap.
  * `costBasis` says both are estimates, not an invoice.
* **Live after deploy:** cost $0.173, 62.3 run minutes, 184.89 h available, 10 h reserved, schedule `weeklyFrom` 2027-01-01 shown (`results/live-status.txt`).
* **Projection at lax list price:**
  * December: about $3.75.
  * January: about $3.70.
  * A 23-weekday month: about $4.01.
* **Invoice:** not readable with the app token. Vincent can compare with Billing in the Fly dashboard. Reconciling automatically would need a narrow read-only billing token, which is Vincent's choice.
* Tests: `sc-orchestrator/test/cost-schedule.test.mjs` (7). The rate and idle values are read from the deployed `wrangler.toml`.

## Production cutover (prepared, not deployed)

There is one orchestrator and one Fly machine (the budget allows one). Cutover moves them from staging to production. Routing to people is decided by Drop Watch production:
* genuine releases go to all eligible Vault subscribers;
* test:true signals, drills, discovery-only finds and every warning go to Vincent only.

| Item | Staging (now) | Production (after "push") |
|---|---|---|
| Orchestrator host | sc-orch-staging.ratlabgolf.com | sc-orch.ratlabgolf.com |
| Signals / warnings | staging-api.ratlabgolf.com/signal, /signal/heartbeat | api.ratlabgolf.com/signal, /signal/heartbeat |
| Keys (repo secrets) | STAGING_SIGNAL_KEY, STAGING_ORCH_KEY | PROD_SIGNAL_KEY, PROD_ORCH_KEY (random, independent) |
| Switch | `sc-orchestrator/TARGET.txt` = staging | = production |

**Fail-closed checks.** The production deploy stops before deploying if:
* a production key is missing;
* either production key equals a staging key;
* the two production keys are equal.

The monitor's `ORCH_URL` and every owner tool follow `TARGET.txt`. The e2e workflow refuses to run unless the target is staging. `sc-orchestrator/test/target.test.mjs` (6) checks that TARGET, wrangler URLs, routes, keys and the Fly `ORCH_URL` agree. It passes for both targets.

**Cutover branch:** `sc-monitor-production-cutover` (d2494e5). The diff is 2 files: TARGET.txt, plus wrangler routes and URLs. Merging it into `sc-monitor-tests` deploys production.

**Cutover steps (after Vincent's push):**
1. Vincent's PC (Remote Control, his OK): create PROD_SIGNAL_KEY and PROD_ORCH_KEY as random 32-byte values. They are set directly as repo secrets and never printed.
2. Drop Watch production deploys with the matching keys and ORCH_URL https://sc-orch.ratlabgolf.com (branch dropwatch-v4.3.2 @ 3162793).
3. Merge the cutover branch. The workflow tests, deploys the orchestrator on the production host, re-points the Fly monitor and keeps the schedule state.
4. Verify:
   * signed /status on production;
   * one test:true warning reaches only Vincent;
   * one test:true signal is record-only;
   * one owner drill.

**Rollback:**
* Revert the cutover commit. The redeploy points everything back to staging; the Durable Object state, schedule and ledger are kept.
* Immediate stop: control `kill` (signed). The machine stops and nothing starts until `unkill`.
* Drop Watch production can also ignore direct signals on its side.

## Tests

180 offline tests, all passing (`results/`):
* the 164 from round 7;
* cost and schedule (7);
* wake and ledger (7);
* GPT round 7 (2).

Target routing (6) also passes on both targets. Every deploy runs all of them first.
