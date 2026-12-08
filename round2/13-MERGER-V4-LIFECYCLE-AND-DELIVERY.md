# 13. Merger v4: release lifecycle and bounded delivery

GPT's latest review found two defects in merger v3. Both are fixed in `round2/poc/alert-merge.mjs`. Run `node round2/poc/test.mjs` for 31 tests and `node round2/poc/gpt-regression.mjs` for GPT's 3 checks; all pass.

## Defect 1: a restock 7 days later was suppressed

**Cause:** a release never ended. A product ID stayed attached to its first release forever, so the same product coming back later matched the old, already-delivered release and was treated as a duplicate.

**Fix (lifecycle):**
* A release is **open** only while it keeps getting matching signals. It **closes** after `releaseIdleMs` (default 2 h) without one. Closed releases are never matched again.
* A direct `unavailable` (sold out or removed) **removes those product IDs** from open releases immediately. A restock 1 hour later is a new release and sends.
* A `directSeen` flag stops a restock from re-joining a Discord-only release through the time window.

**Tests:**
* same product back 7 days later sends again;
* sold out, then restocked 1 hour later, sends again;
* a quick sell-out and restock within 10 minutes is not swallowed by the first release.

## Defect 2: an unresponsive send blocked the queue

**Cause:** signals are serialized (the v3 fix for concurrent sends). A `send()` that never resolved held the queue forever.

**Fix (bounded, transactional delivery):**
* `send()` is bounded by `sendTimeoutMs` (default 10 s). A timeout counts as **not delivered**, frees the queue, and the next matching signal retries.
* Every send carries `idempotencyKey = releaseId`. If a timed-out push lands late, the delivery layer drops the retry instead of showing the alert twice.
* In production the merger sits inside the Drop Watch Durable Object and writes through its existing transactional outbox. The prototype keeps state in memory.

**Tests:**
* an unresponsive send times out and later signals still process;
* every send carries the idempotency key.

## Unchanged from v3

* Release identity is by shared product IDs.
* Disjoint batches stay separate.
* Discord `incoming` and direct `listed` are recorded only.
* Sends count only when `send()` returns `true` or `{ok:true}`.
* Invalid levels or sources are rejected.

Nothing here is deployed, and customer notifications stay off.
