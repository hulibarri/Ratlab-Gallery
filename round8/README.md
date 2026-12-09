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

**Cutover branch:** `sc-monitor-production-cutover` (167f7f3, on top of d53907f). The diff is 3 files:
* `TARGET.txt`;
* wrangler routes and URLs;
* `SCHEDULE.txt` = disabled.

Merging it into `sc-monitor-tests` deploys production in a **held** state. The orchestrator is reachable, but nothing starts on a schedule.

**Known-good rollback point:** branch `sc-monitor-known-good-2026-12-09` (no workflow runs on it) = b4e3856. It is the last staging build that passed tests and deployed (target staging, staging keys, schedule enabled).

**Order** (agreed with Drop Watch; production keys come first because both production deploys fail closed without them):
1. **Keys.** On Vincent's PC (Remote Control, with his OK), create PROD_SIGNAL_KEY and PROD_ORCH_KEY as random 32-byte values. They are set directly as repo secrets and never printed. Both sides use them.
2. **Drop Watch production deploys held.** Sending is held, so only the owner test can send.
3. **Cutover (held).** Merge the cutover branch. The workflow runs all tests, then:
   * deploys the orchestrator on sc-orch.ratlabgolf.com with the production keys;
   * re-points the Fly monitor's ORCH_URL;
   * leaves the schedule **disabled**.

   The Durable Object (ledger, cap meter, breaker) carries over.
4. **Held-phase checks**, with Drop Watch still held:
   * signed `/status` on the production host shows `target production` and `enabled:false`;
   * one `test-warning` reaches only Vincent (echo `warning`, `pushed:true`). A real warning while Drop Watch is held is answered `pushed:false, held:true`; it still counts as acknowledged and `held` is recorded per alert;
   * one test:true signal is answered record-only, or owner-only;
   * one 3-min manual session: real page reads, signals use eventId, and an automatic stop is confirmed by Fly;
   * one owner drill (crash).

   Each check is a signed control call from the existing workflows. They follow TARGET.txt.
5. **Schedule on.** Set `SCHEDULE.txt` to enabled (a one-line commit).
6. **Sending on.** Drop Watch lifts its hold for members. Genuine releases go to all eligible Vault members. Tests, drills, warnings and unverified atStart finds stay owner-only.

**Signals for Drop Watch's verified-transition rule.** Every signal carries:
* `productIds`;
* `products[]` with `id`, `state` and `prevState`;
* `atStart`;
* `observedAt`;
* `eventId`.

`prevState` is the last stored state, for example `sold-out`. It is null for a product never seen before. Drop Watch verifies a transition against its own production product history. That history starts empty, so the first production sighting of a product stays owner-only.

**Rollback (store monitor side), fastest first:**
1. **Stop now:** signed control `kill`. The machine stops and nothing starts until `unkill`. It works on either host.
2. **Hold without stopping the orchestrator:** set `SCHEDULE.txt` to disabled (one-line commit).
3. **Back to staging:** `git revert` the cutover commit on `sc-monitor-tests` (or reset it to the known-good branch) and push. The workflow redeploys target staging with staging keys and points the monitor back at sc-orch-staging.ratlabgolf.com. Production keys stay unused.
4. Drop Watch production can also ignore direct signals on its side.

## Tests

180 offline tests, all passing (`results/`):
* the 164 from round 7;
* cost and schedule (7);
* wake and ledger (7);
* GPT round 7 (2).

Target routing (6) also passes on both targets. The runner test now also checks atStart `prevState`. Every deploy runs all of them first.
