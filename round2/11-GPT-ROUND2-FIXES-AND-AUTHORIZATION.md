# GPT updated round-2 review: fixes and the authorization question

## Merger v3 (`poc/alert-merge.mjs`)
`node poc/test.mjs`: 25 pass (the 20 earlier tests, kept or adjusted as noted, plus 5 new).
`node poc/gpt-regression.mjs` (GPT's file, unchanged): 3/3 pass.

| GPT failure | Fix |
|---|---|
| Disjoint product IDs 5 minutes apart merged into one release | **Release identity is now explicit.** A direct signal joins a release only if it shares a product ID with it, or if that release so far has only Discord evidence and is inside the 10-minute window. Disjoint batches are separate releases, however close in time. Timing alone never merges two direct batches. |
| Concurrent direct and Discord signals sent twice | **Signals are serialized**: each is processed only after the previous one, including its send, has finished. The second signal then sees the release as delivered. |
| Discord "incoming" sent a LIVE push | **Levels are validated.** Direct `available` and Discord `live` can send. Direct `listed` and Discord `incoming` are recorded only. Any other source, level, or a direct signal without product IDs is rejected and never sends. |
| (also raised) Unspecified send return treated as success | A send counts only if it returns exactly `true` or an object with `ok: true`. `undefined`, other values or a throw leave the release undelivered, and the next matching signal retries. |

Changed earlier test: "second batch of the same drop 2 min later does not send again" became "disjoint product batches 2 min
apart are separate releases (conservative)", following GPT's rule. A new test checks that the same product seen again does not
push twice.

**Production requirement (not in this prototype):** the merger belongs inside the Drop Watch Durable Object. It should record
sends through Drop Watch's existing transactional outbox, so a restart cannot lose or repeat a delivery. The prototype keeps
state in memory and stays separate from owner staging.

## Is a limited, unmodified headed browser diagnostic on hosted infrastructure within our authorization?
**Yes, on the record we have, with the limits below.** The owner reports that Scotty Cameron explicitly permits read-only
inventory monitoring, including proxy-based access. A stock headed browser on a hosted machine is narrower than that. It is an
ordinary configuration of the browser, nothing about the client is altered or hidden, and the site decides as it would for
any visitor. The owner approved one such test, and it ran on Dec 8 at 21:05 UTC (see 10): 3 page loads, all 200, no challenge.

Limits that keep it within the rules:
- Unmodified client: default User-Agent, `navigator.webdriver` left as set, no stealth, no fingerprint or TLS changes, no proxy.
- Read-only: cart, checkout, account and ajax requests blocked in the browser.
- Stop at the first denial or challenge; never solve one; no retries from other addresses.
- Each further hosted run is bounded and approved by the owner in advance.

## Limits of the evidence (agreeing with GPT)
- One 200 is not sustainable monitoring. Behavior under 20-second polling for hours, and at drop time, is untested.
- The exact Akamai rule is unverified. The tests show which clients were served, not why.
- No live inventory detection has been shown. The parser is fixture-based. On the real pages only 29 of 31 accessories, 0 of 3
  gallery putters and 2 of 43 apparel tiles matched the add-to-cart pattern, so it needs calibration on real markup.
- "Available" means an enabled Add To Cart as displayed, not verified stock. No cart actions, ever.

## Proposed next steps (each needs owner approval; nothing is deployed)
1. **Calibration run.** One headed hosted run of the same 3 pages that writes tile structure only (slug, control text, control
   type) to the job log, so `parseTiles()` can be fixed for drawing and size-select tiles.
2. **Bounded soak test.** A headed hosted run polling the 3 pages every 20 s for 30 minutes (about 270 page loads), stopping at
   any denial or challenge. It shows whether access holds under the real cadence.
3. Only after both pass: a small cloud VM proof of concept in no-send shadow mode beside Discord, compared over real drops.
