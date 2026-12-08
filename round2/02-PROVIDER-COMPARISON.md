# Provider comparison: seven categories, nine criteria

Assumed workload for every option: the three public catalog pages polled every 20 s in drop windows (Mon to Thu,
8:15 to 9:45 AM PT, plus scheduled drop days) and every 2 min otherwise. That is about 76,000 page requests a month.
Detection latency is set mostly by the polling interval (average about 10 s at 20 s); the network adds the "per-request" figure.

Bandwidth is an estimate because real page size could not be measured (cloud requests were denied). Plain HTTP: about
50 KB compressed per catalog page, so about 4 GB a month. Playwright with images, fonts and media blocked: about 0.3 to
0.5 MB a page, so 25 to 40 GB. Playwright loading everything: 2 to 4 MB a page, so 150 to 300 GB.

## A. Operations
| # | Category | Monthly cost (list price, Dec 2026) | Per-request latency | Connection stability | Playwright / plain HTTP | Bandwidth fit |
|---|---|---|---|---|---|---|
| 1 | Static residential proxies | About $35 to $42 for the smallest dedicated packs (Bright Data dedicated $3.50/IP, 10-IP minimum; Webshare dedicated 20 IPs $42) | +50 to 200 ms | High (fixed IP, datacenter-hosted) | Both, via HTTP(S) proxy settings | Unlimited or 100 GB/IP included; fits |
| 2 | ISP proxies | $18 and up (Bright Data shared $1.80/IP, 10-IP minimum); same products as #1 at most vendors | +50 to 200 ms | High | Both | Fits |
| 3 | Dedicated residential connection (own consumer line) | About $40 to $80 for a second home line (not price-checked) + a device (#7) | +0 (direct) | High on cable/fiber; fixed-wireless lines share addresses (CGNAT) | Both | Fits easily |
| 4 | Datacenter proxies | $3 (Webshare 100 shared) to about $27 (20 dedicated) | +20 to 100 ms | High | Both | Fits |
| 5 | Managed browser hosting | Browserbase Developer $20 (100 browser-hours; need about 42); Cloudflare Browser Run about $8; Browserless about $150 at this cadence | Page load 1 to 3 s | High (vendor-run) | Playwright/Puppeteer native; plain HTTP not their purpose | Fits; vendors bill time, not bytes |
| 6 | Dedicated remote computers (cloud VM or cloud desktop) | About EUR 6 (Hetzner CX23, EU; US availability not shown) and up | +0 (direct) | High; owner patches it | Both | Fits |
| 7 | Dedicated low-power hardware (fallback) | $0 to $1 power (5 W device); one-time $45 (Pi 5 1 GB) to about $150 (Pi 5 4 GB kit or used mini PC, after 2026 price rises) | +0 (direct) | Good; depends on home power and line; needs a watchdog | Both (Pi 5 runs headless Chromium; plain HTTP is lighter) | Fits easily |

## B. Governance, security and fit
| # | Category | Provider terms and acceptable use | Security and privacy | Fit for continuous monitoring | Covered by our authorization? |
|---|---|---|---|---|---|
| 1 | Static residential | Bright Data: residential access only for verified companies after human KYC review; personal projects not approved; targets limited to the approved use case. AUP bars violating third-party rights | Vendor sees destination host and timing (HTTPS content stays encrypted); KYC shares company and ID documents; credentials to store as a secret | Technically strong | **No.** Sold to show a residential ISP network to sites that screen by network ("showing a residential ISP to target websites", Webshare). Here it would only get past the measured denial |
| 2 | ISP proxies | Same vendors and terms as #1 | Same as #1 | Technically strong | **No.** Same reason. Bot-protection vendors describe ISP proxies as a way to "circumvent IP-based security" (DataDome) |
| 3 | Dedicated residential connection | ISP consumer terms; some forbid servers but generally allow a device making outbound requests; read the chosen ISP's AUP | A device on a home network: isolate it (guest network or VLAN), auto-update. Separate line keeps the owner's shopping address apart from the monitor | Good, with a heartbeat | **Conditionally yes.** An ordinary consumer connection, one stable address, honest User-Agent, polite rate, stops at the first denial. Not "cloud" |
| 4 | Datacenter proxies | Vendor AUPs vary; low-cost shared pools carry other customers' traffic | Shared pools: other users' abuse affects reputation; vendor sees host and timing | Poor here: same network class that was denied | **No.** Retrying the denied class through more addresses is circumvention |
| 5 | Managed browser hosting | Vendor terms; "unblocker", stealth, CAPTCHA-solving and residential-proxy add-ons exist | Vendor runs the browser and sees full page content; API key to store as a secret | Strong if reachable; plain service egresses from datacenters | **Plain service: allowed but expected to be denied** (same class as Azure/Cloudflare). **Add-ons: no** |
| 6 | Dedicated remote computers | Cloud provider AUPs allow outbound monitoring | Normal server hygiene | Strong if reachable | **Allowed, but measured denied** for Azure (GitHub runner) and Cloudflare; other clouds are the same class |
| 7 | Dedicated low-power hardware | Same as #3 for the line it uses | Same as #3. On the owner's own line, an edge block on that address could also affect the owner's own shopping | Good, with a heartbeat and watchdog | **Conditionally yes**, as #3 |

## Sources (opened Dec 8, 2026)
- Bright Data ISP pricing: https://brightdata.com/pricing/proxy-network/isp-proxies?type=res_static_d
- Bright Data residential access and KYC: https://docs.brightdata.com/proxy-networks/residential/network-access
- Bright Data acceptable use policy: https://brightdata.com/acceptable-use-policy
- Webshare pricing (third-party summary, Sep 2026; confirm at checkout): https://proxidize.com/blog/webshare-pricing/
- Webshare, what a static residential (ISP) proxy is: https://help.webshare.io/en/articles/15518733-what-is-a-static-residential-proxy-isp-proxy
- DataDome on ISP proxies: https://datadome.co/learning-center/what-are-isp-proxies/
- Browserbase plans: https://docs.browserbase.com/account/billing/plans
- Browserless pricing: https://browserless.io/pricing
- Cloudflare Browser Run pricing: https://developers.cloudflare.com/browser-run/pricing/
- Hetzner cost-optimized cloud: https://www.hetzner.com/cloud/cost-optimized
- Raspberry Pi 2026 price changes: https://raspberrypi.com/news/more-memory-driven-price-rises
