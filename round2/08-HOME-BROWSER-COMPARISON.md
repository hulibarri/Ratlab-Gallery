# Ordinary browser vs plain HTTP vs browser automation, same home connection

Raw evidence: `round1/02-test-results/run4-home-connection-curl.txt` (curl, 20:51 UTC) and
`round1/02-test-results/run5-home-browser-tests.txt` (browser tests, 21:02 UTC). They are recorded separately.

| Client on the owner's home IP | Result |
|---|---|
| curl, honest RatLab User-Agent (run 4) | 403 Access Denied |
| curl, default headers (run 5A) | 403 Access Denied |
| Stock headless Playwright, Edge 158, UA "HeadlessChrome" (run 5B) | 403 Access Denied, no cookies set |
| Visible Chromium browser not driven by automation (Claude app browser pane; run 5C) | **200, full catalog: 31 products**; Akamai Bot Manager cookies set |

## Verified
1. **The owner's home IP is not blocked.** An ordinary visible browser on it receives the full catalog.
2. **The denial is per client, not per network.** On the same IP within minutes: curl and headless automation are
   denied, the ordinary browser is served.
3. **Akamai Bot Manager is active on the store pages.** It set bm_mi and bm_sv for the browser it served.
4. The headless denial came on the first document request with no cookies, before any page script ran.

## Inferred, not proven
- The rule keys on client signals: the HTTP/TLS fingerprint and User-Agent for curl, and headless signals (the
  "HeadlessChrome" User-Agent among them) for Playwright. Which exact signal triggers it was not isolated, because
  isolating it means altering the client, which is excluded.
- The Azure and Cloudflare denials fit the same cause. Cloud-IP reputation may also apply there; the tests can't
  separate the two.

## What this settles about proxies
A proxy changes the network, and the home network is already fine. The blocked clients were denied on a good
residential IP, so **no proxy would fix it. Purchasing one is not supported by the evidence.**

## The only remaining question for a hosted design
Would an unmodified, visible (headed) browser running on a cloud machine be served? Not tested. Two cautions:
1. A Playwright-driven headed browser still reports `navigator.webdriver = true`, unlike the app's browser pane in 5C.
   Hiding it would be defeating the restriction and stays excluded.
2. Choosing headed mode only because headless was denied is a judgment call for the reviewer. We treat it as acceptable
   only if nothing about the client is altered: real User-Agent, webdriver flag left as is, and the site's own scripts run.
   If it is denied, or a challenge appears, the method stops.

A free test can answer it: a GitHub-hosted runner with a virtual display, stock Playwright in headed mode, up to 3 page
loads, stop at the first denial. It needs owner approval. If it is denied, no hosted design is possible within the rules.
