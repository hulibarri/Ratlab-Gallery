# Proxy routing within the stated authorization

## Authorization (owner, Dec 8, 2026, 3:53 PM ET)
The owner confirms that Scotty Cameron's permission covers proxy-based access for read-only inventory monitoring. This
review accepts that. Proxies are evaluated here as a legitimate routing choice. The owner's own limits still apply: no
concealing activity, no CAPTCHA solving, no checkout or purchase automation, and if a specific access restriction still
stops the method, document it rather than defeat it. Preference: fully hosted, no hardware at the owner's house.

## What the measurements say about where the block is
| Network | Client (all honestly identified, none modified) | Result |
|---|---|---|
| Microsoft Azure (GitHub runner) | Plain HTTP, `RatLabInventoryMonitor/0.1` UA | 403 Access Denied |
| Microsoft Azure | Stock headless Playwright Chromium (UA says `HeadlessChrome`) | 403 Access Denied |
| Cloudflare Workers | Plain HTTP, same UA | 403 Access Denied |
| **Owner's home connection (residential ISP)** | **Plain HTTP (curl), same UA** | **403 Access Denied** |
| Owner's home connection | Stock headless Playwright | **Not yet tested** |
| Any connection | A person in a normal browser | Served (that is how customers shop) |

robots.txt was served on every network, so the network path is never the problem.

**Plain HTTP:** the edge denied an honestly identified HTTP client on a genuine residential connection. The block is on
the client, not only the network. A static residential or ISP proxy gives, at best, what the home connection gave. So
an authorized proxy cannot make honest plain-HTTP polling work. The only way it would work is to pair it with a
browser-like identity (copied browser User-Agent, headers or TLS fingerprint). That is identity spoofing, which the
owner's rules exclude whatever the authorization. Verdict: **blocked by a specific access restriction; documented, not defeated.**

**Stock headless browser:** this is the one honest combination that is still open. Stock Playwright announces itself
(`HeadlessChrome`) and runs the site's own scripts. It was denied from Azure, but Azure is a datacenter network, so it
is not yet known whether the edge screened on network, on client, or both. If a residential route serves a stock headless
browser, a fully hosted design with one authorized static ISP proxy could work. If it is denied too, no honest proxy
setup can work.

## Fully hosted design, if the open case passes
Cloud VM (or managed browser) running stock Playwright -> one dedicated static ISP proxy -> scottycameron.com catalog
pages, with images, fonts and media blocked. Inventory events go to the Drop Watch worker, which merges them with Discord
(`poc/alert-merge.mjs`). No stealth plugins, no UA or fingerprint changes, one fixed address, no rotation, and the breaker
stops at any 403 or challenge.

| Item | Monthly cost (list, Dec 2026) |
|---|---|
| Static ISP proxy, dedicated, smallest pack | Bright Data $35 (10 IPs at $3.50) or shared $18 (10 at $1.80); Webshare dedicated $42 (20 IPs) |
| Runner: small cloud VM | About EUR 6 (Hetzner CX23); Browserbase Developer $20 is an alternative (proxy support to confirm) |
| Bandwidth | About 25 to 40 GB a month with assets blocked; within unlimited or 100 GB per-IP plans |
| Cloudflare, Discord | Existing, $0 to $5 |
| **Total** | **About $25 to $70 a month**, no hardware at home |

## Remaining technical and security concerns
1. **Client-level screening.** Akamai Bot Manager also fingerprints browsers, and its sensor runs in the page. A stock
   headless browser may be allowed on quiet days and challenged at drop time, when sites often tighten bot rules. That
   would fail exactly when it matters. The breaker stops on a challenge; it will not solve one.
2. **Proxy vendor onboarding.** Bright Data serves residential and ISP routes only to verified companies after human
   KYC (company registration, possibly ID or a call); personal projects are not approved, and targets are limited to the
   approved use case. Webshare is lighter. Expect to describe the Scotty Cameron authorization to the vendor.
3. **Data exposure.** The proxy vendor sees the destination host and timing (HTTPS content stays encrypted). A managed
   browser vendor sees full page content. No account cookies are ever sent, because the monitor never signs in.
4. **Secrets.** Proxy credentials and the device-to-worker signing key live only in provider secret stores (wrangler
   secrets, VM environment), never in files or ZIPs.
5. **IP reputation.** Shared ISP plans carry other customers' traffic; a dedicated IP avoids inheriting their blocks.
6. **Address burn.** If the edge later denies the proxy IP, the monitor stops. Swapping to a new IP to continue would be
   rotation, which is excluded. Recovery means going back to the owner and Scotty Cameron.
7. **Latency.** A proxy adds roughly 50 to 200 ms; a browser page load adds 1 to 3 s. Detection stays about 10 to 15 s
   on average at a 20 s cadence.
8. **Evidence.** No live detection is claimed until a real catalog change is seen through the allowed route.

## Next test that decides it (needs owner approval; free)
Run stock headless Playwright once from the owner's home connection: up to 3 catalog page loads, unmodified client,
stop at the first denial or challenge. This needs a temporary Playwright download (about 150 MB) on the owner's PC,
removed afterwards.
- Denied: no honest proxy configuration can work; close direct monitoring and keep Discord.
- Served: next step is a one-IP static ISP proxy trial from a cloud VM (purchase approval needed, about $18 to $42),
  same 3-page test, then the hosted proof of concept.
