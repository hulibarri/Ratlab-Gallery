# Discord access options for production (Dec 9, 2026)

Vincent's position (Dec 9, 06:13 UTC): he authorizes RatLab to monitor his own Discord conversations for release
signals and has the participants' permission; he understands that Discord's rules on automating a personal account are
a separate matter. He is not an admin of the server, and no admin will add a bot.

## What Discord supports, and what it does not

| Option | Discord-supported? | Needs a server admin? | What it reads | Status |
|---|---|---|---|---|
| Bot invited to the server | Yes | **Yes** (Manage Server) | All channels the bot may see | Not possible: no admin will add it |
| Channel Following into Vincent's own server + his own bot there | Yes | No (he needs Manage Webhooks in **his own** server) | Only posts the source server **publishes** in an Announcement channel | **Not available**: Vincent checked Dec 9 — #new-release-alert is an ordinary text channel with no Follow button ([Discord FAQ](https://support.discord.com/hc/en-us/articles/360028384531)) |
| Webhook from the server | Yes | Yes | Whatever the admins send | Not possible |
| User-installed apps / OAuth for a user | Yes | No | Cannot read a server's channel messages | Not useful |
| Personal account token (what V3 uses today) | **No**: automating a user account is against Discord's terms | No | Everything Vincent can see, including #general chat | Works today; risk is on Discord's side (account action), not on permission |

## Limits that remain
- **Followed announcements** carry only published announcement posts. The crowd chatter in #general (store lagging,
  "got it 8444"), which candidate A uses for its earliest heads-up and its LIVE confirmation, does not arrive this way.
  An announcement usually comes after the drop is live, so this path is a confirmation, not an early warning.
- **Personal token**: Discord can rate-limit, flag or close an account that is automated; the token can stop working at
  any time (password change, logout everywhere). The watcher shows a red health warning when reads fail. This is
  Discord's platform rule, independent of the permission Vincent holds.
- **No Discord at all** (store monitor only): no early wake; outside Mon-Fri 6:00-15:00 PT a store find can be up to
  2 hours late; if the store blocks the monitor there is no second source.

## How production is set (one choice per deploy, workflow "Deploy drop watcher (production)")
- `discord: personal` keeps V3's coverage: same account, same token already stored in the worker (never read from
  GitHub), all of #general. Health keeps a standing warning that this mode is not Discord-supported.
- `discord: followed` uses Vincent's own bot in his own server (secrets DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID = his
  followed channel). Supported; announcements only.
- `discord: none` reads no Discord; releases come only from the direct store monitor.
In every mode the direct store monitor feeds the same notifier, and a release seen by both sources alerts once.
Existing coverage is never removed silently: choosing `followed` or `none` is an explicit deploy input.
