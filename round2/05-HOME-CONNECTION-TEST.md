# Home-connection test (owner approved, Dec 8, 2026, about 3:51 PM ET)

Run once from the owner's Windows 11 PC on an ordinary home internet connection, with no proxy or VPN. It used
curl through Git Bash with the identified User-Agent `RatLabInventoryMonitor/0.1 (+https://gallery.ratlabgolf.com;
authorized read-only catalog check)`. It stopped at the first denial: 2 requests, no retry, nothing saved or installed.

| Path | Status | Time | Size | Result |
|---|---|---|---|---|
| /robots.txt | 200 | 0.44 s | 609 B | Served (Server: Acushnet Holdings Corp. Web Server) |
| /store/accessories/ | 403 | 0.17 s | 399 B | "Access Denied" page; stopped |

Not requested: /store/gallery-putters/, /store/apparel/, the product page.

## What it changes
- The edge denies store pages to an automated, honestly identified client **even from a residential connection**. So
  the round 1 denial is not only about cloud networks. A dedicated home device (categories 3 and 7) would get the
  same answer, and the round 2 recommendation of a home device no longer holds.
- No different User-Agent, browser or network was tried after the denial, per the project rules.
- With this result, every category in 02 that stays within the rules is denied: cloud (measured on Azure and
  Cloudflare), home connection (measured), and managed browsers and VMs (same networks as the cloud tests). The
  remaining categories (static residential, ISP, datacenter proxies; unblocker add-ons) would only work by
  disguising the client or network, and are excluded.

## Conclusion
Direct automated inventory monitoring of scottycameron.com is not available within the project's rules unless
Scotty Cameron's edge admits the monitor. Discord detection remains the live signal. The proof of concept (`poc/`)
is ready if that ever changes: its breaker already stops on exactly this response.
