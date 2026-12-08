# What the block is: verified findings vs assumptions

## Evidence (raw logs in round1/02-test-results/)
| # | When (UTC, Dec 8) | Network | Client | Path | Result | Time | Body |
|---|---|---|---|---|---|---|---|
| 1 | 20:11 | Azure AS8075, San Jose | Node fetch, honest UA | /store/accessories/ | 403 Access Denied | 95 ms | ~400 B |
| 2 | 20:11 | Azure | Stock headless Playwright (UA `HeadlessChrome`), first navigation, no cookies | /store/accessories/ | 403 Access Denied | 622 ms incl. browser | Access Denied page |
| 3 | 20:14 | Azure | Node fetch, honest UA | /robots.txt | 200 | 149 ms | 609 B |
| 4 | 20:14 | Azure | same | /, /store/, /store/accessories/, product page | 403 each, Akamai ref 18.360c3417... | 20 to 57 ms | 375 to 431 B |
| 5 | 20:14 | Azure | Stock headless Playwright | /store/accessories/ | 403 | 610 ms | Access Denied page |
| 6 | 20:22 | Cloudflare Workers, BOS | Workers fetch, honest UA | /robots.txt | 200 | 262 ms | |
| 7 | 20:22 | Cloudflare | same | /store/accessories/ | 403, Akamai ref 18.9209c617... | 74 ms | |
| 8 | 20:51 | Owner's home ISP | curl, honest UA | /robots.txt | 200 | 0.44 s | 609 B |
| 9 | 20:51 | Owner's home ISP | curl, honest UA | /store/accessories/ | 403 Access Denied | 0.17 s | 399 B |
| 10 | Dec 7 (stored copies) | Unknown fetcher | Web page fetcher | /store/accessories/, /store/gallery-putters/ | Full pages (31 and 3 products) | n/a | n/a |
| 11 | Ongoing | Owner's home ISP | Person in a normal browser | Store pages | Served (the owner shops there) | n/a | n/a |

Row 11 comes from the owner's ordinary use; we have not yet checked it on the same connection minutes after row 9.

## Verified
1. **The denial is made at Akamai's edge, not by the store application.** Denial pages carry an Akamai reference
   (`errors.edgesuite.net`, `Reference #18...`), are 375 to 431 bytes, and arrive in 20 to 170 ms (rows 4, 7, 9).
2. **The rule covers the site's HTML pages, not the whole host.** robots.txt is served on all three networks (rows 3, 6, 8).
   The home page `/` is denied too (row 4), so the rule is not limited to /store/.
3. **The network alone does not explain it.** An ordinary residential connection was denied for an honest HTTP client
   (row 9), the same connection the owner shops from.
4. **The stock headless browser was denied on its first document request**, before any page script could run (rows 2, 5).
   So that denial came from request attributes (address, headers, TLS), not from in-page behavior checks or a challenge.
5. **No challenge was offered.** Every denial was a plain 403 page, not a CAPTCHA or interstitial. There was nothing to
   solve and nothing was attempted.

## Assumptions (not verified)
1. The home connection serves a person's normal browser right now (row 11). Likely, but not checked side by side with
   row 9. A 30-second manual check by the owner would verify it.
2. The client attribute that triggers the denial is one or more of: a User-Agent that is not a mainstream browser, missing
   browser headers (Accept-Language, client hints), or a non-browser TLS/HTTP2 fingerprint (curl, Node). Akamai commonly
   uses all three. Telling them apart would mean changing the client's identity, which is spoofing and excluded, so this
   stays unverified on purpose.
3. Whether the headless denial on Azure was caused by the network, the `HeadlessChrome` User-Agent, or both. Not separable
   from the data: headless has only been tried from a datacenter.
4. That the rule is stable across time. All tests ran within 40 minutes on a quiet Tuesday afternoon.

## What the evidence supports
| Hypothesis | Supported? | Why |
|---|---|---|
| IP reputation filtering only (datacenter vs residential) | **No** | A residential connection was denied (row 9) |
| Automated-client detection on request attributes (UA, headers, TLS) | **Yes, best fit** | Denied for honest non-browser clients on every network; robots.txt allowed; decided at the edge before any script |
| Automated browser detection by in-page behavior (sensor scripts) | **Not shown** | The headless denial came before any script ran; behavior checks never got a chance |
| Rate limiting | **No** | Denied on the first request from each network, with no Retry-After header |
| A block on the owner's specific address | **Unlikely, unverified** | Same response as on Azure and Cloudflare; assumption 1 would confirm |
| IP reputation plus client detection together | **Possible for headless** | Can't be separated with current data (assumption 3) |

## What this means for proxies
- **Plain HTTP through any proxy: no.** A proxy changes only the network. A genuine residential network already denied
  the honest HTTP client, so a residential or ISP proxy would give the same answer. Buying one is not supported by evidence.
- **Stock headless browser through a residential or ISP route: unknown.** This is the only honest combination not ruled
  out. The free home test (stock Playwright, up to 3 page loads, stop at the first denial) decides it. Only if that is
  served is a proxy worth pricing for a hosted setup (see 06).
- **Anything that would change the outcome by changing the client's identity** (browser User-Agent on an HTTP client,
  copied headers, TLS impersonation, stealth plugins) is excluded by the owner's rules. Our authorization does not reach
  the edge's rule, so a rule that keys on the client is a specific access restriction to document, not defeat.

## Detector status
The completed detector (`poc/inventory-watch.mjs`) is unchanged. Its breaker already stops on exactly this response
(test "Akamai 403 opens the breaker").
