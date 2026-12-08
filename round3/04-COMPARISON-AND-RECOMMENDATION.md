# 04. Configurations compared, and the recommendation

## Columns

**Speed:** time from a product going live to an alert.

**Coverage:** observed drops, last 12 months.

**Reliability:** what fails, and what happens when it does.

**Cost:** extra money per month, from `round3/schedule/cost.mjs`.

**Upkeep:** what Vincent has to do.

| # | Configuration | Speed | Coverage | Reliability | Extra cost/mo | Upkeep |
|---|---|---|---|---|---|---|
| 0 | **Discord Drop Watch only** (today) | LIVE median about 60 s after live; incoming about 40 s early on 12 of 17 | 17 of 17 LIVE, 4 false alarms a year | depends on people posting | $0 | none |
| 1 | Discord + direct, **Mon and Tue** 8:15 to 9:45 (about 90%) | about 12 s average (20 s polls, 1.6 s loads) in window | 15 of 16 releases in window; misses the Club Cameron Thursdays | start failure means Discord only that day (owner told) | $0.76 (Fly 4 GB) | none |
| 2 | **Discord + direct, Mon to Thu 8:15 to 9:45 (recommended)** | about 12 s in window | 16 of 16 releases and 17 of 17 Discord drops in window; 0 out of window | as 1 | **$1.23** (Fly 4 GB) / $1.67 (AWS) / $0.39 (Hetzner EU, recreate) | breaker reset after a denial; approve widen proposals |
| 3 | 2 + **Discord wake** outside the window (Fly only) | about 12 s in window; out of window, online about 15 s after incoming | adds out-of-window drops that have an incoming signal (about 12 of 17 historically) | false wakes about 40%, bounded to 20 min and 2 a day | +$0.02 to $0.10 | same |
| 4 | Discord + direct, Mon to Fri 7:00 to 11:00 | about 12 s | covers drift of up to 75 min | as 1 | $3.34 | same |
| 5 | Discord + direct, 24/7 | about 12 s always | everything | one long-lived browser session: most exposure to a later denial | $6.47 (Hetzner EU) to $28.72 | same |
| 6 | Discord-only trigger (no window) | never faster than Discord on the 5 of 17 drops with no incoming | rejected | | | |
| 7 | GitHub Actions as host | cron starts can be minutes late | rejected: the terms forbid it for this use | | $0 | |

## Recommendation

**Configuration 3:**
* **Fly.io Machine, 4 GB**, stopped between windows. It costs about $1.25 a month and starts in under a second.
* **Mon to Thu 8:15 to 9:45 PT**, plus the **Discord wake** for anything outside the window.
* Started and stopped by a **Cloudflare cron orchestrator** on the existing account.
* Alerts go through the **merger v4 inside Drop Watch**, and **Discord Drop Watch stays on 24/7**.

Why:
* It covers every drop observed in the last year.
* It cuts alert time from about a minute to about 12 seconds inside the window.
* It costs under $1.50 a month with a hard cap.
* It needs nothing from Vincent's PC.

**Fallback:** AWS t4g.medium with stop/start (about $1.70). Use it if Fly's network turns out to be denied where Azure was served. Hetzner CX23 (about $0.40) is the cheapest, but it has to be deleted and recreated every morning, which is one more thing that can fail on a drop morning.

## Steps that need Vincent's approval (none done)

1. Create a Fly.io account (he signs in and adds the card himself), and run one headed load of `/store/accessories/` from a Fly Machine. Stop at any denial. This tests Fly's network the way run 48161200989 tested Azure's.
2. Build the monitor image (unmodified headed Chromium, xvfb, `InventoryWatch` + `parseTilesV2`) and the orchestrator Worker. Deploying either needs his OK.
3. Owner-only phase: direct `available` alerts go to Vincent only for 2 to 4 drop weeks, compared with Discord timing. Customer notifications stay off until he approves them.
4. Wire the direct signal into the Drop Watch merger. This is a `worker/` change, so it needs his separate approval to deploy.
