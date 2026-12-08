# Unmodified visible browser on a cloud machine: served

Owner-approved one-time test, Dec 8, 2026, 21:05 UTC. GitHub-hosted runner, Microsoft Azure AS8075 (Des Moines, IA): the
same network class that was denied in rounds 1 and 2. Stock Playwright Chromium 159 in headed mode under a virtual display
(xvfb). Nothing altered: default User-Agent (`Mozilla/5.0 (X11; Linux x86_64) ... Chrome/159.0.0.0 Safari/537.36`), and
`navigator.webdriver` left `true`, as Playwright sets it. No stealth, no proxy, cart/checkout/account/ajax requests blocked.
Raw log: `round1/02-test-results/run6-48161200989-headed-cloud.log`.

| Page | Status | Time | "Showing N results" | productId controls parsed | Denied/challenge |
|---|---|---|---|---|---|
| /store/accessories/ | 200 | 4.1 s | 31 | 29 | No |
| /store/gallery-putters/ | 200 | 4.1 s | 3 | 0 | No |
| /store/apparel/ | 200 | 3.7 s | 43 | 2 | No |

Cookies set: Akamai Bot Manager (`ak_bmsc`, `bm_mi`, `bm_sv`) plus the store's own session cookies.

## Verified
1. **A cloud IP is not blocked by itself.** The same Azure network that denied curl, Node fetch and headless Chromium
   served all three catalog pages to a visible browser.
2. The denial keys on client signals that headless mode and non-browser HTTP clients carry. It did not key on
   `navigator.webdriver`, which was `true` here and the page was still served.
3. **A fully hosted, honestly configured monitor is technically possible**: a cloud VM running a visible browser.

## New finding for the detector
Product counts don't match the add-to-cart controls: 29 of 31 accessories, 0 of 3 gallery putters, 2 of 43 apparel items.
Gallery putters (drawing entry) and apparel (size selection) use other controls. The detector's `parseTiles()` was written
from the documented structure and must be calibrated on real tile markup before it can judge availability on those pages.
No page HTML was kept from this run.

## Not yet known
- Whether this holds under polling every 20 s for hours, and at drop time, when bot rules may tighten.
- Whether a challenge appears after repeated loads. If it does, the monitor stops; it never solves one.

## Hosted design this supports
A small cloud VM (2 vCPU, 4 GB) runs the detector with one visible Chromium under a virtual display, reloads the three
catalog pages on the cadence in 04, and posts events to the Drop Watch worker. No proxy is needed. Cost is about EUR 6 to $10 a
month for the VM, plus the existing Cloudflare account. Managed browser services and Cloudflare Browser Run run headless,
so on this evidence they are expected to be denied.
