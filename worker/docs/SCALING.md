# Delivery beyond 100 devices: plan (not built in V4.3.1)

## Where V4.3.1 stands
- **Hard capacity gate.** `MEMBER_DEVICE_CAP`, default and maximum 100 member devices, is enforced by the watcher:
  - With more eligible member devices than the cap, members mode is **held at owner-only for everyone**, with a red
    health warning. No member is silently skipped. Either all members get alerts or none do.
  - `/subscribe` refuses a NEW member device with 409 ("Vault alerts are full") at the cap. Existing devices can
    re-register. Owner devices are never refused.
  - The health panel warns at 80% (80 of 100).
- **Why 100.** The load test (1 alert, scale 5, real-equivalent seconds):

| devices | provider | delivered p95 | lost to expiry | outbox value |
|---|---|---|---|---|
| 100 | normal | 5 s | 0 | 27 KB |
| 100 | slow (1–3 s, 2% hang, 2% 500) | 53 s | 0 | 27 KB |
| 1,000 | slow, V4.3 without the gate | n/a | **654** | 273 KB, about 288 MB written per alert |

  Three things cap one Durable Object. Each one-row outbox rewrite grows with the device count. Workers allow only 6
  outgoing requests waiting for headers at once. Each slice gets 5 s. On a slow push provider, 6 open requests at
  about 2 s each is roughly 3 sends a second, so 1,000 devices take about 5–6 minutes, longer than an alert's 3-minute life.

## How to read the cap (GPT round 6)
- The cap is a **safety restriction, not a throughput improvement**. "Accepted" means Apple or Google took the alert,
  not that a phone displayed it.
- The 100-device load runs had 1 owner device and 99 members. Before members are approved, rerun with 100 member
  devices **plus** every owner device, with realistic provider rate limits (429 with Retry-After). Then keep the cap at
  or below what that run and the real iPhone receipts demonstrate.
- A held-members state is shown in red on the health panel (members mode held at owner-only). It is never silent.
- One-device staging does not depend on any of this.

## Target design for 100 to 5,000 devices
1. **Per-device delivery rows (in the same DO, SQLite API).** Replace the `outbox[i].del` map with a table
   `delivery(event_id, device_id, state, tries, next_at, lease, att)`, indexed by (state, next_at). Claiming a batch
   updates about 30 rows instead of rewriting a 273 KB value: writes drop from O(devices²) to O(devices) per alert.
   `subs` also moves to a table, so one subscribe no longer rewrites the whole list.
2. **Fan-out to courier workers via Cloudflare Queues.** The watcher DO only decides and records. It enqueues one
   message per batch of about 50 devices. Queue consumers run in parallel; each consumer invocation has its own 6-connection
   limit, so N consumers give about 6N sends in flight. Each consumer reports results back to the DO by `event_id` + `att`
   (the same fencing as today, so a lost report cannot cause a duplicate).
   - Capacity math, slow provider: 10 concurrent consumers × 6 × 0.5 send/s ≈ 30 sends/s, so 1,000 devices take about
     35 s and 5,000 take about 3 min. That needs about 20 consumers to stay well inside the 3-minute life; set
     `max_concurrency` = 20.
   - Normal provider (about 0.3 s): 1,000 devices take about 6 s with 10 consumers.
3. **Priority stays.** Owner devices and LIVE alerts are sent directly by the DO first, as now. Only member fan-out
   goes through the queue.
4. **Plan cost.** Workers Paid ($5/month) gives Queues and 10k subrequests per invocation. Above about 1M queue
   operations a month there is a small per-million charge. Use one message per batch of 50, not per device.
5. **Alternative with no Queues:** partitioned courier DOs (devices hashed into K shards, each its own DO and alarm).
   This gets the same parallelism, but is more code to fence. Prefer Queues.

## Gate to raise the cap above 100 (pre-registered)
- The load test at 1,000 and 5,000 devices on the slow profile: **0 expiry losses**, p95 ≤ 90 s, owner first within 5 s,
  no duplicate acceptances, largest single stored value under 64 KB.
- Every existing regression suite still green, plus a crash or lost-report test per consumer.
- Only then make the hard maximum in `config.js` configurable, and only with Vincent's approval.
