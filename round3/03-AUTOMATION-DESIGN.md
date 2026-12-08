# 03. Fully automated start, check, monitor, shut down

Nothing here is deployed or purchased. Code: `round3/schedule/schedule.mjs` (scheduler, 9 tests in `test.mjs`) and `orchestrator.sketch.mjs` (how a Cloudflare cron would drive it).

## Pieces

| Piece | Runs where | Always on? | Job |
|---|---|---|---|
| Discord Drop Watch | Cloudflare (existing) | **yes, 24/7, unchanged** | independent drop signal, member alerts, the shared outbox |
| Orchestrator | Cloudflare Worker cron: every minute 14:00 to 18:59 UTC on weekdays, every 5 minutes otherwise | yes (free cron) | decide start or stop on the Pacific clock; watchdog; spend cap; breaker |
| Monitor machine | Fly.io Machine (fallback: AWS t4g.small) | **no**, about 27 h a month | one unmodified headed Chromium (xvfb) reads the catalog every 20 s and posts signed events |
| Alert merger | inside the Drop Watch Durable Object | yes | `round2/poc/alert-merge.mjs` v4: one release, one alert, whoever is first |

## One morning (Tuesday, winter)

1. **16:10 UTC (8:10 PT):** the cron sees `decide() = start` and calls the Fly API `start`. The Machine boots in under a second, launches Chromium and loads `/store/accessories/`.
2. **Connectivity check:** after the first good read, the monitor posts `heartbeat` with a catalog snapshot.
   * No heartbeat within 3 minutes: one automatic restart.
   * Still nothing at 6 minutes: one owner-only notice: "Direct monitor did not come up this morning. Discord Drop Watch is still covering." Nobody else hears about it.
3. **8:15 to 9:45:**
   * accessories every 20 s; gallery putters and apparel alternately every 60 s;
   * `available` events go to the merger;
   * `listed` and `unavailable` are recorded only.
4. **Denial or challenge at any point:** the monitor stops itself and posts `health: stopped`. The orchestrator sets the breaker, stops the Machine, and tells Vincent once. It does not start again, today or on later days, until Vincent resets it in the owner tools. No retries, no changes to the browser.
5. **9:50 PT:** `decide() = stop`, and the Fly API `stop` is called. Compute billing ends, and only the root filesystem is billed.
6. **Two fuses against a runaway bill:**
   * The Machine also shuts itself down at window end + 15 min, even if the orchestrator is down.
   * The orchestrator refuses to start once the month's running hours reach the cap (default 40 h, about $1.70 on a 4 GB Fly Machine).

## Pacific time, DST, holidays, changes

* All decisions use `America/Los_Angeles` wall time through `Intl`, so 8:10 PT is 16:10 UTC in winter and 15:10 UTC in summer with no code change. Tests cover both, plus the Mondays after the March and November changes.
* The cron runs every minute through a band of UTC hours that covers the window in both seasons. Each minute is one cheap Worker invocation, which is free on the existing plan.
* **`skip`:** PT dates with no monitoring. Empty by default; releases have landed in holiday weeks.
* **`extra`:** PT dates with their own window. Can be filled from the Gallery calendar (`data/releases.json`) for announced releases, including weekends.
* **Schedule drift:** a confirmed drop outside the window produces a widening proposal. Vincent applies it with one tap, so nothing widens silently. A monthly owner summary lists every drop time Discord saw against the window, so slow drift is visible before anything is missed.

## Starting from a stored baseline

A monitor that starts cold reads its first page as the baseline. If a drop is already live at that moment, the items look as if they were always there, and no alert fires. To avoid that:

* each heartbeat stores the latest catalog snapshot in the orchestrator;
* the next session, scheduled or Discord-woken, starts from the stored snapshot instead of an empty one;
* changes found on the first read of a session go to the owner only, marked "found at start". They may be hours old, so members are not alerted from them.

## Can Discord "incoming" start the browser?

Measured on the Drop Watch v3 backtest year:

* **Drop incoming:** caught 12 of 17 drops, about 40 s before live. About 60% of incoming alerts were real drops.
* **Drop LIVE:** caught 17 of 17, a median of about 1 minute after live.

| Host | Time from incoming to first catalog read | Useful? |
|---|---|---|
| Fly.io (stopped Machine) | under 1 s start, plus about 5 to 10 s browser launch and load, plus the stored-baseline compare | **yes**: online about 25 to 30 s before a typical Discord LIVE |
| AWS / GCP (stopped instance) | 30 to 60 s boot, plus browser | marginal: online about when Discord LIVE fires |
| Hetzner / DigitalOcean (recreate) | 60 to 120 s | no: after Discord LIVE |

So a Discord wake is worth having on Fly, as a supplement for drops outside the window, not as a replacement for the window:

* Inside the window the browser is already running, so a wake adds nothing there.
* A wake runs 20 minutes, at most 2 a day.
* At about 40% false incoming alerts, that adds a few cents a month.
* It cannot cover the 5 of 17 drops where incoming did not fire. Discord LIVE still covers those, about a minute late.

Using Discord alone as the trigger, with no window, was considered and rejected. It would miss the 5 of 17 drops with no incoming signal, and on those days the direct monitor would never be faster than Discord.

## What Vincent maintains

Normally nothing. The only manual steps are:

* resetting the breaker after a denial;
* tapping approve on a widening proposal;
* optionally adding `skip` dates.

Chromium updates ship as a new image, which is rebuilt monthly by a workflow that needs his OK to deploy.
