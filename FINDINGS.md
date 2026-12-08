# RatLab: direct Scotty Cameron inventory monitoring, investigation round 1

Prepared Dec 8, 2026 for independent review. Nothing was deployed. No purchasing, cart, checkout, account, /ajax/ or
drawing requests were made at any point.

## Project constraints (set by the owner; treat as fixed)
- RatLab has explicit permission from Scotty Cameron for the proposed inventory monitoring (owner's statement).
- Scotty Cameron will not provide private API access, database access or IP whitelisting.
- Inventory is publicly visible without logging in. Official emails arrive too late. Calendar reminders are not detection.
- Must run in the cloud, not on the owner's personal computer. Discord monitoring stays as an independent backup.
- Respect technical access controls: if a method is blocked, stop and document it. No stealth tooling, UA spoofing,
  CAPTCHA solving or proxy networks used to get around a block.

## Result in one paragraph
From a GitHub-hosted cloud runner (Microsoft Azure, AS8075, San Jose CA), Scotty Cameron's Akamai edge returned
**HTTP 403 "Access Denied"** for every HTML page tested: the home page, /store/, the three catalog pages and a product
page. The denial came in 20 to 57 ms with an Akamai reference (errors.edgesuite.net), so it is decided at the edge
before the origin. It hit both methods: plain HTTP with an identified User-Agent, and stock Playwright Chromium.
`/robots.txt` was served normally (200, 149 ms), so the network path works and the block is a page-level edge policy.
Per the constraints, both methods were stopped at the first block. A second test from **Cloudflare's network**
(owner approved; throwaway worker, Boston colo) got the same Akamai 403 on `/store/accessories/` in 74 ms, with
robots.txt again allowed. The worker was deleted. AWS, GCP and hosted-browser vendors were not tested; they also
run on datacenter networks.

## What was tested (actual runs, public GitHub Actions logs)
| Run | Network | Method | Requests | Outcome |
|---|---|---|---|---|
| [48150731011](https://github.com/hulibarri/Ratlab-Gallery/actions/runs/48150731011) | Azure AS8075 | Plain HTTP, identified UA | 1 (/store/accessories/) | 403 Access Denied, 95 ms; stopped |
| same | Azure AS8075 | Playwright Chromium (stock, headless) | 1 (/store/accessories/) | 403 Access Denied, 622 ms; stopped |
| [48151377900](https://github.com/hulibarri/Ratlab-Gallery/actions/runs/48151377900) | Azure AS8075 | Plain HTTP diagnostic, one request per path, 3 s apart | 5 | robots.txt 200; /, /store/, /store/accessories/, product page all 403 (20 to 57 ms) |
| same | Azure AS8075 | Playwright Chromium | 1 | 403 Access Denied, 610 ms; stopped |
| [48152886550](https://github.com/hulibarri/Ratlab-Gallery/actions/runs/48152886550) | Cloudflare Workers (BOS colo) | Plain HTTP `fetch()` from a throwaway worker, identified UA | 2 | robots.txt 200 (262 ms); /store/accessories/ 403 Access Denied, Akamai ref 18.9209c617..., 74 ms; stopped; worker deleted |

Total load on scottycameron.com across all three runs: 11 requests. Full logs: `02-test-results/`.

## What the catalog looks like (from earlier page reads through a web fetcher, Dec 7 copies)
- `/store/accessories/` (31 items), `/store/gallery-putters/` (3), `/store/apparel/` are server-rendered: product
  names, prices, slugs and `addtocartplp/?productId=N` links are in the HTML. No stock labels, "sold out" text or
  JSON-LD were seen; sold-out items appear to drop off the list.
- So "newly available merchandise" = a productId that appears on a catalog page. `probe/parse.mjs` has the parser and
  `diffCatalog()` (tests: `node probe/test.mjs`). A blocked or empty page is never treated as a change.
- A headless browser is probably unnecessary once access works: the data is in the raw HTML. This could not be
  confirmed side by side because both methods were blocked.

## Options compared
Speeds assume access is allowed, which is unproven for every datacenter network. Costs are list prices checked Dec 8, 2026.
| Option | Expected detection speed | Infrastructure | Monthly cost | Access status |
|---|---|---|---|---|
| Cloudflare Worker + Durable Object alarm, plain HTTP (recommended if allowed) | 10 to 20 s average at a 20 s cadence in drop windows | Already on the RatLab account | $0 to $5 (Workers Paid) | **Tested: blocked (Cloudflare BOS)** |
| Cloudflare Browser Run (Playwright in Cloudflare) | 15 to 25 s (adds 1 to 3 s page load) | Same account | $5 plan + $0.09/browser-hour over 10 h; about $8 at this cadence (about 42 browser-hours) | Not run; same Cloudflare network that was blocked |
| Hosted browser: Browserbase Developer | Same as browser polling | Vendor account | $20 (100 browser-hours covers about 42 needed) | Untested. Datacenter IPs; their proxy add-ons not used (would be evasion) |
| Hosted browser: Browserless Prototyping | Same | Vendor account | $35 for 20,000 units; this cadence needs about 76,000, so about $150 with overage | Untested; same caveat |
| Dedicated cloud VM running Playwright (e.g. Hetzner CX23) | 10 to 20 s | One small VM to patch and watch | About EUR 6 | Untested. Datacenter IP, likely the same policy |
| GitHub Actions schedule | 5 min or worse (schedules are delayed) | None | $0 (public repo) | **Tested: blocked (Azure)** |
| Discord Drop Watch (existing, backup) | About 1 min after live (v3 backtest median) | Existing worker | Existing | Working; independent of this |

Prices: [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/pricing/),
[Browserbase plans](https://docs.browserbase.com/account/billing/plans), [Browserless](https://browserless.io/pricing),
[Hetzner cost-optimized](https://www.hetzner.com/cloud/cost-optimized) (EU; US availability not shown).

## Proposed design (ready if Scotty Cameron's edge allows a cloud source)
1. A Durable Object `InventoryWatch` keeps the last snapshot of each of the three catalog pages.
2. An alarm polls all three pages each tick with plain `fetch()`: every 20 s during weekday drop windows (Mon to Thu,
   8:15 to 9:45 AM PT, and any scheduled drop day), every 2 min otherwise. That is about 76,000 requests a month
   (about 9 a minute at peak). It sends `If-None-Match`/`If-Modified-Since` when the site provides them.
3. A new productId on a page = "newly available". The alert goes through the existing Drop Watch delivery (owner-only first).
4. Any 401/403/429/503, challenge page or Akamai reference trips a circuit breaker: polling stops, the owner gets one
   health alert, and nothing retries automatically. No change of User-Agent, network or tooling to get around it.
5. Discord detection keeps running independently; the two signals are logged side by side so speed can be compared.

## Remaining obstacles and next tests
1. **Cloudflare egress: done, blocked.** Together with Azure, this shows the Akamai edge denies catalog pages to cloud
   networks regardless of client (plain HTTP or real Chromium). Hosted browsers and VMs run on the same kind of
   network, so they are expected to hit the same rule unless they route through residential proxies (excluded).
2. **Edge policy.** The Akamai rule denies Azure and Cloudflare for HTML pages. Since Scotty Cameron has authorized the monitoring,
   the clean fix is a bot allow rule on their side keyed to a request header or Akamai's verified-bot mechanism. This
   is not IP whitelisting, but it may be refused like whitelisting was.
3. **Not tested by choice:** spoofed browser User-Agents, stealth plugins, CAPTCHA solving, residential or mobile proxy
   networks. These exist to get around controls like this one.
4. **Open question for the reviewer:** an always-on small device (for example a Raspberry Pi) on an ordinary home
   connection is not the owner's personal computer and is not cloud. Is that within "respect technical access
   controls", given the edge rule targets datacenter networks? Not tested.

## Files
- `probe/`: harness (`probe.mjs` HTTP + Playwright, `diag.mjs` per-path diagnostic, `parse.mjs` parser, block detection and diff, `test.mjs`).
- `.github/workflows/sc-probe.yml`: the workflow that produced the runs (branch `sc-monitor-tests` only, no secrets).
- `cf-probe/` + `.github/workflows/cf-probe.yml`: the one-time Cloudflare test (deployed once with owner approval, then deleted).
- `docs/sc-probe.yml.txt`: the Azure probe workflow, kept as text so it does not rerun.
- `02-test-results/`: raw job logs of both runs.
