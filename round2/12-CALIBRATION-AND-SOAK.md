# 12. Calibration and 30-minute hosted soak (owner-approved Dec 8, 2026)

**Result:**
* 120 of 120 page loads were served (HTTP 200).
* No denial, no challenge and no errors in 30 minutes.
* After calibration the parser read 77 of 77 product tiles correctly on all three catalog pages.

The browser was the same unmodified headed Chromium as round 2 test 10:
* GitHub-hosted runner (Azure), xvfb;
* default User-Agent, `navigator.webdriver` left true;
* no stealth, no proxy.

Cart, checkout, account and `/ajax/` requests were blocked inside the browser. Nothing was added to a cart, no drawing was entered, and nothing was deployed.

## Runs and raw logs

| Run | What | Requests | Log |
|---|---|---|---|
| 48162426906 (21:12 to 21:43 UTC) | calibration pass, then 30-min soak: accessories every 20 s, putters and apparel alternately every 60 s | 3 + 120 | `round1/02-test-results/run7-48162426906-soak.log` |
| 48169736289 (21:55 UTC) | calibration follow-up: each page once, full tile markup | 3 | `round1/02-test-results/run8-48169736289-capture.log` |

The follow-up was needed because the soak's tile samples were cut at 1,500 characters, just before the buy button. In that log, page tokens (`name="tk"`) are replaced with `REDACTED`. They are per-page site tokens, not RatLab secrets, but they are not needed.

## Catalog accuracy

| Page | Site says "Showing" | Tiles parsed (v2) | Available | Sold out | Unknown |
|---|---|---|---|---|---|
| /store/accessories/ | 31 | 31 | 30 (29 Add To Cart, 1 Select Weight) | 1 | 0 |
| /store/gallery-putters/ | 3 | 3 | 0 | 3 (hidden button, drawing closed) | 0 |
| /store/apparel/ | 43 | 43 | 42 (40 Select Size, 2 Add To Cart) | 1 | 0 |

**Live markup found:**
* Each product is an `<article class="product-item">` with `id="productTile-N"`.
* The buy control sits in `div.tocart`:
  * `Add To Cart` links to `addtocartplp/?productId=N`.
  * `SELECT SIZE` / `SELECT WEIGHT` mark a configurable product. It is available, and you choose an option first.
  * `SOLD OUT` on simple products uses `href="javascript:void(0)"`, so the product ID comes only from the tile.
* The class `disAddtoCardBtn` is also on `SELECT SIZE`, so a class alone does not mean disabled.
* Each tile also carries a `members-only-tag` span, empty on all 77 today. This is where a Club Cameron members-only restriction would show; the parser records it.

**Calibration fix:**
* `parseTilesV2` in `round1/probe/parse.mjs` reads these tiles. `InventoryWatch` uses it automatically on live pages (`parseTilesAuto`).
* The old pattern matched 29/31, 0/3 and 2/43. v2 matches 31/31, 3/3 and 43/43.
* The soak counted 34, 6 and 45 "tiles" (`parseMismatch` 120) because its rough walk of the page counted 2 to 3 banner blocks per page as products. That was the soak's DOM walker, not the monitor's parser.

**Tests on the real markup** (`round2/poc/fixtures/live-2026-12-08.json`, images and tokens stripped): `node round2/poc/test.mjs` has 35 tests, all passing. They include:
* all 77 live tiles parse with none unknown;
* a sold-out putter switching to Add To Cart raises `available`;
* a new accessory tile appearing with Add To Cart raises `available`;
* an unchanged live page raises nothing.

GPT's 3 regression checks still pass.

**Not yet seen live:** the Wednesday drawing-window state ("Enter To Buy") and a "coming soon" tile. Both parse to non-available states, which is the safe direction: recorded, never a LIVE alert. They should be confirmed on the first real drop morning.

## Response times (120 soak loads)

* **Load time:** p50 1.56 s, p90 1.99 s, p95 2.11 s, p99 2.37 s, max 4.55 s. Only one load took over 3 s.
* **Interval between accessories reads:** 16.9 to 22.7 s, against a 20 s target.
* **Expected detection delay at drop time:** half a poll interval plus one load. That is about 12 s on average and about 22 s at worst, against Discord LIVE's median of about 1 minute. Drop-time site slowness was not measured, since nothing dropped during the soak.

## Parse failures, stability and connection

* 0 errors.
* 0 non-200 responses.
* 0 denials or challenges.
* 0 pages that parsed to zero products.
* 0 catalog changes. This was a Tuesday afternoon with no drop, so no alert would be expected.

One browser session ran all 30 minutes. That shows the 30-minute behaviour. Behaviour over longer runs, or on drop mornings under load, is still unproven.

## Resources

* Chromium plus Node: 1.62 to 1.72 GB summed RSS (over-counts shared memory).
* CPU: 10 to 36% summed across processes on 4 vCPUs (AMD EPYC 7763).
* Load average: 0.14 to 1.0.

Recommended: 4 GB RAM and 1 to 2 vCPUs (see `round3/02-HOSTING-AND-BILLING.md`).

## Hosting cost estimate

The recommended Mon to Thu 8:15 to 9:45 PT schedule is 26.7 h a month:
* about **$1.23 a month** on a 4 GB Fly.io Machine that is stopped between windows;
* $1.67 on AWS t4g.medium;
* always-on, $6.47 (Hetzner EU) to $28.72 (AWS) a month.

Full tables are in `round3/02-HOSTING-AND-BILLING.md`.

## What this does not prove

* That another host's network is treated the same as Azure's. Run one approved load on the chosen host first.
* Behaviour on a real drop morning.
* That the same browser profile stays served over weeks. The design stops at the first denial and does not retry.
