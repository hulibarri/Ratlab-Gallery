# RatLab SC Alerts (prototype, not deployed)

Always-on Scotty Cameron alerts that run on Cloudflare, not on your computer, and **never send a request to scottycameron.com**.
Scotty Cameron's Terms of Sale prohibit accessing the site with "data mining, robots, spiders, scraping or similar automated
or manual methods" (https://www.scottycameron.com/terms/), and the site runs bot mitigation and suspends accounts.
So this prototype uses two signals that need no site access:

1. **Calendar pre-alerts.** `schedule.json` lists known drop times. A once-a-minute cron pushes "Drop in 2 min" and
   "Opening now" (Pacific time, DST-safe). For a scheduled drop this beats any email, because it fires before the drop.
2. **Email to push.** Scotty Cameron emails reach a `@ratlabgolf.com` address through Cloudflare Email Routing. The worker
   pushes within a second of arrival, logs how late the email was (from its `Date` header), and passes the original on to
   your inbox. It reads headers only. It pushes only for a DKIM-verified Scotty/Acushnet/Titleist sender and only for
   drawing winners ("you have been selected": the 1-hour purchase link) and release emails.

## Test (no network, no dependencies)
    node test/run.mjs        # 20 checks

## Turning it on later (each step needs your OK; nothing here is live)
1. Cloudflare dashboard > ratlabgolf.com > Email > Email Routing: enable, then add a route such as `sc@ratlabgolf.com` -> this worker.
2. Pick where alerts go and store it as a secret: `wrangler secret put ALERT_URL` (for example a new private ntfy topic,
   not the old shared one). Optional `ALERT_AUTH`. Optional `FORWARD_TO` (a verified inbox for the original email).
3. Point Scotty's emails at the address: either change the email on your Scotty Cameron account, or, in iCloud Mail on
   icloud.com, add a rule "from scottycameron.com -> forward to sc@ratlabgolf.com" (runs on Apple's servers, not your Mac).
4. Deploy with `DRY_RUN = "1"` for one or two weeks and read the email lag log (`/health` if you add a route, or `wrangler tail`).
5. Set `DRY_RUN = "0"` only when you approve live sends.

## Settings
`DRY_RUN` (must be exactly "0" to send), `ALERT_URL`, `ALERT_AUTH`, `FORWARD_TO`, `SENDERS`, `REQUIRE_DKIM` (default "1"),
optional KV `SEEN` (repeat guard plus the last 50 email lag records; no subjects or addresses are stored).

This folder is separate from `worker/` on purpose: it does not touch Drop Watch or its deploy workflow.
