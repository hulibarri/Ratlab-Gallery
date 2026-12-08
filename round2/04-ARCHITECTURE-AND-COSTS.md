# Proposed architecture and operating cost

## Shape
    [home device: InventoryWatch]  --HTTPS POST, signed-->  [Cloudflare: Drop Watch worker]
        polls 3 catalog pages                                   /ingest/inventory (new route)
        honest UA, one address                                  AlertMerger (one LIVE per release)
        breaker on any denial                                   existing delivery: Web Push to owner first
        heartbeat every 60 s                                    heartbeat watchdog -> owner health alert
                                                       ^
    [Discord bot: Drop Watch classifier] --------------+  (independent; unchanged)

- **Detection** (`poc/inventory-watch.mjs`): a productId that newly appears on a catalog page. The first read is a
  baseline. Removals (sell-outs) and empty pages never alert. A whole-page turnover is held for review. Any 401, 403,
  406, 429 or 503, a challenge page or an Akamai denial page opens the breaker: one health event, then no further
  requests until the owner resets it.
- **Shared delivery and duplicate prevention** (`poc/alert-merge.mjs`): whichever source sees a release first sends
  the single LIVE alert. The other source is logged with its lag and never pushes again for that release. That
  matches Drop Watch's existing "one LIVE per release" rule. Production would put this in the Drop Watch Durable
  Object, which already serializes alerts. That integration belongs to the Drop Watch branches and is not changed here.
- **Device to cloud**: the device signs each event with a per-device key, set as a secret on both ends and never put
  in files. The worker rejects unsigned or replayed events.
- **Maintenance**: OS auto-updates, a systemd service with restart, a hardware watchdog, and a worker-side alert if
  heartbeats stop for 5 minutes. Expected owner effort: near zero, except a power cut or line outage.

## Monthly operating cost (recommended path)
| Item | One-time | Monthly |
|---|---|---|
| Low-power device (Pi 5 or used mini PC) with case, power, storage | $45 to $150 | $0.50 to $1 electricity |
| Home line: owner's existing | $0 | $0 (an edge block on that address could also affect the owner's own shopping) |
| Or a separate consumer line (category 3) | Install fees vary | About $40 to $80 (not price-checked) |
| Cloudflare (existing account; one extra route and a few KV/DO writes) | $0 | $0 to $5 |
| Discord Drop Watch (existing) | $0 | $0 |

## Not recommended, with what they would cost
Static residential or ISP proxies ($18 to $42/mo) and proxy-backed browser services are excluded because they get
around the measured denial (see 03). Plain cloud options (Cloudflare about $5 to $8, Browserbase $20, VM about EUR 6)
are allowed but measured denied.

## Proof-of-concept status
`node poc/test.mjs`: 11 offline tests on synthetic pages (baseline, new items, sell-out ignored, 403 breaker with no
further requests, challenge page, empty parse, turnover hold, merger both orders, later release, end to end). No live
detection is claimed. The first real check needs an allowed connection and a real catalog change.
