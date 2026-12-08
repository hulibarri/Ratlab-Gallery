# Round 4: direct monitor on Fly.io, orchestrator, product discovery (deployment readiness)

Prepared Dec 8, 2026 for GPT's independent review. **Staging only, owner-only alerts.** No customer notifications, and no production change. Everything here follows Vincent's consolidated plan of Dec 8 (22:09 UTC) and his later instructions in the same thread:
* Fly.io setup and the connectivity test;
* a spend cap of $4.50;
* "max it out";
* unexpected product discovery.

## What runs where

| Part | Where | Code | Tests |
|---|---|---|---|
| Browser monitor | Fly.io Machine `825deeb0975498`, app `ratlab-sc-monitor`, region lax, shared-cpu-2x, 2 GB, restart "no" | `fly-monitor/` (Dockerfile, `src/monitor.mjs`, `src/runner.mjs`) | `node fly-monitor/test/runner.test.mjs` (13) |
| Orchestrator | Cloudflare Worker `ratlab-sc-orchestrator` with a Durable Object, cron every minute, at `sc-orch-staging.ratlabgolf.com` | `sc-orchestrator/` (`src/core.js` logic, `src/index.js` Worker, `src/schedule.mjs`) | `node sc-orchestrator/test/core.test.mjs` (25) |
| Detector | inside the monitor image | `round1/probe/parse.mjs` (`parseTilesV2`), `round2/poc/inventory-watch.mjs` | `node round2/poc/test.mjs` (35) |
| Combined notifier, history, push/email, dashboard | Drop Watch staging Durable Object (owned by the Drop Watch work; not in this ZIP) | branch `dropwatch-v4.3.2` | Drop Watch's own suites |

Deploys run from branch `sc-monitor-tests` (`.github/workflows/sc-orchestrator.yml`). The workflow:
* runs all three suites;
* deploys the Worker;
* sets its secrets;
* builds the monitor image on Fly's builder;
* updates the stopped Machine;
* then switches the schedule on or off per `sc-orchestrator/SCHEDULE.txt`.

Live end-to-end tests run from `.github/workflows/sc-e2e.yml`.

## Secrets (none in files)

* **`SIGNAL_KEY` and `ORCH_KEY`** are HMAC-SHA256 values derived from the Cloudflare API token. They are derived the same way in Drop Watch staging and in this workflow, and are masked in logs.
  * `SIGNAL_KEY` signs monitor → orchestrator and monitor/orchestrator → Drop Watch.
  * `ORCH_KEY` signs Drop Watch → orchestrator (wake, control, status).
  * Every signed body carries a single-use nonce, and timestamps must be within ±120 s.
* **`FLY_API_TOKEN`** is a Fly token scoped to the `ratlab-sc-monitor` app only, valid for one year. It went from Fly straight into GitHub without being displayed.
  * The PowerShell pipe added a UTF-8 BOM and CR/LF; the workflow and the Worker strip both.

## Schedule, discovery and cost

**Window:** Mon to Fri, 6:00 AM to 3:00 PM Pacific (9 AM to 6 PM Eastern), with a 5-minute boot lead and 5 minutes of grace.
* Accessories are read every 20 s.
* `/store/` (the New Releases landing page), `/store/gallery-putters/` and `/store/apparel/` rotate every 60 s, so each is read about every 3 minutes.

**Outside the window:**
* A **discovery sweep every 2 hours**: boot (about 34 s), read the 4 pages once, 5 s apart (about 30 s), report, stop. No sweep runs within 20 minutes of a window.
* A Discord "incoming" wakes the monitor for 20 minutes, at most twice a day.

**Signals to Drop Watch `/signal`:**

| Level | When | Handling |
|---|---|---|
| `discovered` | a product id seen on a page for the first time, in any state | Drop Watch keeps the permanent history. It classifies new-product / newly-available / restock, and alerts the owner once per transition. |
| `available` | a product became buyable | goes through the release merger (v4 semantics) |
| `unavailable` | a product stopped being buyable | record-only; closes the release |

Each signal carries `products[]` with `{id, name, url, price, category, state}`, plus `atStart` and `sweep`.

**Cost.** The orchestrator counts machine minutes every tick and refuses new starts once the month reaches **$4.50**. That includes about $0.30 for the stored image.
* Simulated March 2027 (23 weekdays, DST change, sweeps included): 215.5 h, 302 starts, **$4.25**.
* Fly's Free plan includes $5 of usage a month. Above $5, Fly moves the account to Pay As You Go and keeps billing, so the cap is the guard.

## Live results (raw logs in `round1/02-test-results/`)

| Run | What | Result |
|---|---|---|
| Connectivity, Fly lax (Vincent's PC via flyctl) | one load of /store/accessories/ | 200, 3.1 s, 31 tiles (30 available, 1 sold out), not denied; memory about 1.4 GB of 1.97 GB |
| 48180325777 | first 5-minute session through the orchestrator | 19 reads, p50 2.0 s, no denial; exposed a cron→DO bug (plain DO class, no RPC), now fixed |
| 48183797730 | link tests, a real sweep, then a 3-minute session | heartbeat 200; listed and discovered test signals 200; sweep read 4 pages (`/store/` parses to tiles) in about 30 s after boot and closed as "sweep done"; session 11 reads, p50 1.8 s; runtime and cost accounting correct |

## Pages monitored, and detection limits

* **Monitored:** `/store/`, `/store/accessories/`, `/store/gallery-putters/`, `/store/apparel/`. These are public catalog pages only. The monitor never opens product pages, cart, checkout, `/ajax/` or account pages, and the browser blocks them.
* **Not detected:**
  * products that never appear on these four pages (direct-link-only pages, Custom Shop, gallery store pages);
  * members-only items behind a login.
* **Timing:** inside the window, a product is seen within about 20 s on Accessories and about 3 minutes elsewhere. Outside it, up to 2 hours late. A product that appears and sells out between two sweeps is missed; Discord still covers those.
* **Not yet seen live:**
  * a drawing "Enter To Buy" tile and a "Coming Soon" tile. Both parse to non-available states (recorded, never a LIVE alert);
  * drop-time behaviour under load. A bare 502/503/504 counts as transient; 401/403/406/429 or any denial/challenge page opens the breaker.
* **Startup lag:** cold start to first read is about 35 s. A Discord wake therefore reaches the site about 35 to 40 s after the incoming signal.
* **Layout change:** a page that parses to 0 products raises a health warning, not an alert.

## Email

Email delivery is on the Drop Watch side. Its binding is deployed. **Vincent's address is not saved yet**, so emails queue as "not ready" until he adds it in the owner dashboard. No other configuration has been reported as needed.

## Deployment tests

**Automated, run on every deploy:**
* the 3 suites above (73 tests);
* DST in both seasons;
* holidays and special dates;
* breaker, kill switch, spend cap;
* watchdog restart and recovery limits;
* Discord wake limits;
* sweeps and sweep spacing;
* discovery from `/store/`;
* new, available and unavailable transitions on live markup;
* denial, 429 and challenge stop;
* 503 transient;
* zero-product warning;
* HMAC checks.

**Live** (`sc-e2e.yml`, owner-only):
* signed heartbeat;
* record-only signal;
* test discovery alert;
* real sweep;
* short session;
* status after each.

**Still to verify on a real drop:** the Dec 15 Christmas Drop, owner-only.
* Measure direct vs Discord first-source and the time gap; Drop Watch records both.
* Check the drawing tile state.
* Confirm no denial under load.

## Remaining issues

1. No GPT "round 3" review of the inventory monitor has been received yet. Merger v4 already fixes the round-2b findings. Phase-2 notification review items belong to the Drop Watch work.
2. Test product ids `0` and `test-…` were sent to Drop Watch staging history; Drop Watch should purge or ignore `test: true`.
3. The schedule is a shared resource with the $4.50 cap. A very busy month of Discord wakes could end monitoring before month-end; the dashboard shows cost and runtime.
4. Images are not blocked in the browser, so loads match a normal visit. Inbound bandwidth is free on Fly.
5. Fly logs are the only place full monitor logs live; they are short-retention.

## Readiness

Ready for **owner-only** testing on Dec 15. The schedule was switched on Dec 8, 23:17 UTC, so sweeps and weekday windows run from then on, giving about a week of burn-in. Not ready for customers. That needs Vincent's approval, plus the shadow gate agreed for Drop Watch: 30 days and 5 real releases.
