# RatLab: direct Scotty Cameron inventory monitoring (rounds 1 to 8)

Updated Dec 9, 2026 for independent review. **Deployed to owner-only staging** (Fly monitor + Cloudflare orchestrator + Drop Watch staging). Unattended scheduling was paused during each fix round and **re-enabled Dec 9 ~03:55 UTC** after the round 5 fixes and live trial passed. No customer notifications, no production change, no proxy, nothing purchased beyond Fly's free plan. Paths are relative to this ZIP's root.

**Start with `round8/README.md`**: GPT round 7 fixes (2/2 pass), the approved cost correction (lax price, Jan 1 schedule), and the prepared production cutover (not deployed). `round7/README.md`: GPT round 6 fixes (3/3 pass), Discord heads-up wake bug found and fixed, live automated wake test (Discord signal woke the Fly browser, auto-stopped), daily record, usage. `round6/README.md`: GPT round 5 fixes (4/4 pass), the daily record, the bounded live trial with real failure-path drills (one bug found and fixed), actual usage, accurate Discord status, Dec 15 readiness. `round5/README.md` covers the round 4 fixes.

## Where things stand

0. **Round 4 (`round4/README.md`; superseded where round 5 differs):**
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
    node sc-orchestrator/test/safety.test.mjs # round 5: cap, reserve, breaker, verified stop, warnings (21)
    node sc-orchestrator/test/index.test.mjs  # round 5: serialization, nonces, v2 signatures, limits (9)
    node fly-monitor/test/monitor-lifetime.test.mjs   # round 5: durable delivery, session lifetime (12)
    ROOT=$PWD node sc-orchestrator/test/gpt-round4.mjs  # GPT round 4 regressions (7)
    node sc-orchestrator/test/gpt-round5.mjs            # GPT round 5 regressions (4)
    node sc-orchestrator/test/gpt-round6.mjs            # GPT round 6 findings (3)
    node sc-orchestrator/test/gpt-round7.mjs            # GPT round 7 findings (2)
    node sc-orchestrator/test/cost-schedule.test.mjs    # cost meter and Jan 1 schedule (7)
    node sc-orchestrator/test/wake-ledger.test.mjs      # wake idempotency and ledger gaps (7)
    node sc-orchestrator/test/target.test.mjs           # staging/production routing (6)
    node sc-orchestrator/test/safety2.test.mjs          # round 6: round 5 fixes, daily record, drills (16)

## Layout

* `round1/`: first investigation, raw logs of every run (`round1/02-test-results/run1` to `run8`), probe harness, workflows.
* `round2/`: proxy and hosting evaluation, diagnosis, home and cloud browser tests, detector and merger, calibration and soak.
* `round3/`: release history and windows, hosting billing, automation design, comparison and recommendation.
* `round8/`: GPT round 7 fixes, cost correction, production cutover plan; `round8/results/` test outputs and live status.
* `round7/`: GPT round 6 fixes, Discord wake, automated wake test; `round7/results/` test outputs.
* `round6/`: GPT round 5 fixes, live trial, usage, readiness; `round6/results/` test outputs.
* `round5/`: GPT round 4 fixes, live evidence, usage, readiness; `round5/results/` test outputs.
* `round4/`: deployment readiness (Fly monitor, orchestrator, discovery, live results, limits, tests, remaining issues).
* `fly-monitor/`, `sc-orchestrator/`, `workflows/`: deployed code and the GitHub workflows that deploy and test it.

## Still needs Vincent

* Connecting the real Discord bot in staging (his bot, invite and "start observation"); production Drop Watch v3 covers Discord meanwhile.
* Anything for customers or production (not requested).
