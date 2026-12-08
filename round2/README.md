# RatLab: direct Scotty Cameron inventory monitoring, round 2
## Proxy infrastructure and externally hosted monitoring

Prepared Dec 8, 2026 for independent review. Nothing was purchased, signed up for or deployed. No proxy was used.
Requests to scottycameron.com in this round were limited to the owner-approved single-load tests, calibration and soak (docs 08, 10, 12).

## Calibration and 30-minute soak (see 12-CALIBRATION-AND-SOAK.md)
An unmodified headed Chromium on a hosted runner was served 120 of 120 loads in 30 minutes, with no denial, challenge or error.
Loads took p50 1.6 s and p95 2.1 s. After calibration on the live markup, parser v2 reads 77 of 77 tiles correctly.
Resources: about 1.7 GB RSS. Plan on 4 GB.

## Merger v4 (see 13-MERGER-V4-LIFECYCLE-AND-DELIVERY.md)
* Releases close after 2 h idle, and a sold-out product leaves its release, so a restock days later alerts again.
* Sends are bounded at 10 s with an idempotency key.
* 35 tests plus GPT's 3 regression checks pass.

## Earlier: GPT updated round-2 fixes (see 11-GPT-ROUND2-FIXES-AND-AUTHORIZATION.md)
Merger v3: explicit release identity (shared product IDs), serialized signals, validated levels, strict send success.
25 tests plus GPT's 3 regression checks pass. A limited, unmodified headed diagnostic on hosted machines is within the
stated authorization under the limits listed there. One 200 is not sustained monitoring; calibration and a bounded soak test come next.

## Earlier: a visible browser on a cloud machine is served (see 10-HEADED-CLOUD-TEST.md)
An unmodified, visible (headed) Chromium on a GitHub/Azure runner, the same network that denied every other client,
got all three catalog pages (200, no challenge, webdriver left true). **A fully hosted monitor without any proxy is
technically possible:** a small cloud VM, about EUR 6 to $10 a month. Still to prove: stability under polling and at
drop time, and calibrating the parser on real tile markup (only 29/31, 0/3 and 2/43 tiles matched the add-to-cart pattern).

## Earlier: ordinary browser vs automation on the same home IP (see 08-HOME-BROWSER-COMPARISON.md)
The owner's home IP is not blocked: an ordinary visible browser got the full catalog (31 products). On the same IP,
curl and stock headless Playwright were denied. The block is per client (Akamai Bot Manager), not per network,
so **no proxy would fix it**. Open question for a hosted design: an unmodified headed browser on a cloud machine.
Detector v2 fixes GPT's three defects (09-DETECTOR-V2.md; 20 tests).

## Diagnosis (see 07-DIAGNOSIS.md)
Verified: the denial is an Akamai edge rule on HTML pages (robots.txt is served everywhere). It denied honest non-browser
clients on Azure, Cloudflare and a residential home connection, so it is not IP reputation alone. The best fit is
automated-client detection on request attributes. A proxy cannot help plain HTTP; buying one is not supported by the
evidence. Open: a stock headless browser on a residential route (free home test).

## Proxy routing within the stated authorization (see 06-AUTHORIZED-PROXY-EVALUATION.md)
The owner confirms the authorization covers proxy-based access. The home test shows the edge denies an honestly identified
plain-HTTP client even on a residential network. A proxy only changes the network, so honest HTTP polling through any
proxy is expected to be denied as well. The one open case is a stock headless browser on a residential or ISP route.
A free home test decides it. If it passes, a fully hosted design (cloud VM + one static ISP proxy) costs about $25 to $70 a month.

## Update after the home-connection test (see 05-HOME-CONNECTION-TEST.md)
An ordinary home connection was also denied (robots.txt 200, /store/accessories/ 403 "Access Denied"). The edge refuses
automated, honestly identified clients on every network tested, so recommendation 3 below no longer holds.
**Direct automated monitoring is not available within the project's rules.** Discord stays the live signal, and
the proof of concept is ready if Scotty Cameron's edge ever admits the monitor.

## Recommendation in brief (as written before the home test)
1. **Do not buy proxy services** (static residential, ISP or datacenter) **or browser-service "unblocker" features.**
   Round 1 measured an explicit Akamai denial for cloud networks (Azure and Cloudflare: 403 "Access Denied" on every
   store page, robots.txt allowed). Static residential and ISP proxies are sold to present a residential ISP's network
   to a site that screens by network. Here, their only role would be to get past that denial, which the project's
   rules forbid. That holds even with one static address and no rotation. Datacenter proxies are the class that was
   already denied.
2. **Cloud-only operation is not available** without Scotty Cameron's edge admitting a cloud source. Managed browsers,
   cloud VMs and remote cloud desktops all egress from datacenter networks. That is constraint 6's "if technically
   feasible" case: on the evidence, it is not.
3. **Best path that stays within the rules: one dedicated low-power device on an ordinary home connection** (category
   7, ideally on its own line, category 3). It identifies itself honestly, uses one stable address, polls politely and
   stops at the first denial. It does not need the owner's personal computer. It sends inventory events to the existing
   Cloudflare worker, which runs shared delivery and duplicate prevention with Discord.
4. **Before buying anything, run one free test:** a single probe run (5 requests or fewer) from an ordinary home
   connection, for example a few minutes through a Remote Control session on the owner's computer, which is then
   stopped. If that is denied too, direct monitoring is closed for now and Discord remains the signal.

## Authorization: what it covers on the record
The owner reports explicit permission from Scotty Cameron for inventory monitoring. This review accepts that as a
fixed constraint. Scotty Cameron also declined the two ways its edge could admit the monitor (IP whitelisting and an
Akamai request-header rule). So the documented authorization covers monitoring the public catalog. It does not cover
getting past the edge denial by changing networks to ones the edge doesn't screen. Methods are classified on that basis.

## Contents
- `01-CONSTRAINTS.md`: the owner's fixed constraints.
- `02-PROVIDER-COMPARISON.md`: the seven categories against all nine criteria, with sources.
- `03-ROUTING-VS-CIRCUMVENTION.md`: the line between legitimate routing and getting around a denial, applied to each category.
- `04-ARCHITECTURE-AND-COSTS.md`: the proposed device + Cloudflare design, shared delivery, duplicate prevention and monthly cost.
- `05-HOME-CONNECTION-TEST.md`: the home-connection result and what it changes.
- `06-AUTHORIZED-PROXY-EVALUATION.md`: proxy routing within the stated authorization, the open case, hosted design, costs, concerns.
- `07-DIAGNOSIS.md`: the evidence table, verified findings, assumptions, and which hypotheses the data supports.
- `08-HOME-BROWSER-COMPARISON.md`: ordinary browser, plain HTTP and automation compared on the same home IP.
- `09-DETECTOR-V2.md`: fixes for GPT's three detector defects.
- `10-HEADED-CLOUD-TEST.md`: the cloud headed-browser result and the hosted design it supports.
- `11-GPT-ROUND2-FIXES-AND-AUTHORIZATION.md`: merger v3 fixes, authorization evaluation, next steps.
- `12-CALIBRATION-AND-SOAK.md`: calibration, 30-minute soak results, parser v2, resources, cost.
- `13-MERGER-V4-LIFECYCLE-AND-DELIVERY.md`: restock and unresponsive-send fixes.
- `poc/`: proof of concept (detector, breaker, parser v2, merger v4), with 35 offline tests on synthetic fixtures and on
  live catalog markup captured in run 48169736289 (`poc/fixtures/live-2026-12-08.json`). It makes no network requests.
- `round1/README.md`, `round1/02-test-results/`: round 1 and the raw logs of every run.

## Still unknown
- Whether an ordinary home connection is served (untested; recommendation 4).
- Real page size, which drives bandwidth estimates. The figures here are estimates.
- Whether new products appear on the catalog pages at release time or earlier (hidden) and later (visible). This
  needs one real drop observed from an allowed connection before anyone claims "inventory detection".
