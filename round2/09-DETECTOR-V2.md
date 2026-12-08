# Detector v2: fixes for GPT's three defects

`node round2/poc/test.mjs` runs 20 offline tests on synthetic pages. They were 11 before, all still covered.

| GPT finding | Fix | Tests |
|---|---|---|
| 1. Separate releases within 3 hours were merged | Signals correlate only within 10 minutes of a release's first signal. A direct event for products no open release has seen starts a new release. A Discord LIVE outside the window is a new release. | "two separate releases 45 min apart both send"; "Discord LIVE 45 min after a release is a new release"; "second batch of the same drop 2 min later does not send again" |
| 2. Failed delivery could suppress later confirmations | A release counts as delivered only when `send()` succeeds. A failed or thrown send leaves it open, and the next signal from either source retries. Once delivered, later signals are logged with their lag and never push. | "failed delivery is retried by the next signal"; "a thrown send error also leaves the release undelivered" |
| 3. A new product ID is not proof of purchase availability | `parseTiles()` reads each product's control. Only an enabled "Add To Cart" counts as `available`. Coming soon, sold out, disabled or drawing-entry tiles are `listed`, which is recorded but never pushed. A move from listed to available raises `available`. | "new ID that is only listed is not available"; "sold-out, disabled and drawing-entry tiles are not available"; "listed -> Add To Cart enabled raises available"; "a listed-only direct event never sends" |

## Limits
- "Available" means the page displays an enabled Add To Cart. Real stock can only be confirmed by a cart action, which
  this project never takes.
- The markup rules are based on the documented page structure and synthetic fixtures. They must be checked against real
  catalog HTML from an allowed client before any integration with Drop Watch.
- Not integrated with Drop Watch. The merger is meant to live in the Drop Watch Durable Object, after owner staging.
