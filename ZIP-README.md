# RatLab: direct Scotty Cameron inventory monitoring (rounds 1 to 4)

Prepared Dec 8, 2026 for independent review. Nothing was purchased or deployed, and no customer notifications were enabled. No proxy was used. Paths in every document are relative to this ZIP's root.

## Where things stand

0. **Round 4 (start here: `round4/README.md`):**
   * The monitor runs on Fly.io (app `ratlab-sc-monitor`).
   * A Cloudflare orchestrator starts and stops it: Mon to Fri 6:00 AM to 3:00 PM PT, plus 2-hourly discovery sweeps and Discord wake-ups.
   * The monthly cap is $4.50, inside Fly's $5 free plan.
   * Signals go to the Drop Watch staging notifier (owner-only).
   * Live tests passed with no denial.
   * Code is in `fly-monitor/` and `sc-orchestrator/`.

1. **The block is per client.**
   * Akamai serves an ordinary visible browser, including an unmodified headed Playwright on a cloud machine.
   * It denies curl, plain fetch and headless browsers on every network tested.
   * Proxies would not help, and none were bought. (round 1, round2/07, 08, 10)
2. **A hosted headed browser holds up for 30 minutes.**
   * 120 of 120 loads were served.
   * Loads took p50 1.6 s, with no denial or challenge.
   * After calibration, the parser reads 77 of 77 live tiles. (round2/12)
3. **The detector and alert merger are fixed through GPT's latest review.**
   * Release lifecycle (restocks alert again).
   * Bounded, idempotent sends.
   * 35 tests and GPT's 3 regression checks pass. (round2/09, 11, 13; code in round2/poc)
4. **A window-scheduled monitor costs about $1.25 a month.**
   * It runs Mon to Thu 8:15 to 9:45 PT, which covered every drop observed in the last year.
   * It runs on a Fly.io Machine that is stopped the rest of the time.
   * A Cloudflare cron starts and stops it, a Discord "incoming" wakes it outside the window, and Discord Drop Watch keeps running 24/7. (round3)

## Run the tests (Node 20+)

    node round2/poc/test.mjs           # detector, parser v2 on live markup, merger v4 (35)
    node round2/poc/gpt-regression.mjs # GPT's checks (3)
    node round3/schedule/test.mjs      # scheduler: DST, holidays, wake, cap (9)
    node round3/schedule/cost.mjs      # monthly hours and cost per schedule and host
    node fly-monitor/test/runner.test.mjs     # monitor sessions, sweeps, discovery (13)
    node sc-orchestrator/test/core.test.mjs   # orchestrator (25; takes about 2 minutes)

## Layout

* `round1/`: first investigation, raw logs of every run (`round1/02-test-results/run1` to `run8`), probe harness, workflows.
* `round2/`: proxy and hosting evaluation, diagnosis, home and cloud browser tests, detector and merger, calibration and soak.
* `round3/`: release history and windows, hosting billing, automation design, comparison and recommendation.
* `round4/`: deployment readiness (Fly monitor, orchestrator, discovery, live results, limits, tests, remaining issues).
* `fly-monitor/`, `sc-orchestrator/`, `workflows/`: deployed code and the GitHub workflows that deploy and test it.

## Still needs Vincent's approval

Nothing below has been done:
* Opening a Fly.io account.
* One load from a Fly Machine.
* Deploying the monitor image or the orchestrator.
* An owner-only trial.
* Wiring into Drop Watch.
