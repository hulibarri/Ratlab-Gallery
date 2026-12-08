# Christmas Drop, Tue Dec 15, 2026 (~8:32 AM PT): owner-only readiness

Production is unchanged (live site Version 6.6, Drop Watch v3). Everything below is staging, owner devices only.

| Piece | Status | Needs |
|---|---|---|
| Reminder fixes (GPT phase 2 items 1-3) | built, 16 suites pass, deployed to staging c6710fe | Vincent's one-tap verification run (R3 real tap) |
| Combined notifier (Discord + direct, one alert, gap logged) | built and tested (combined 9, merger 18 + 3) | deploy to staging after the verification run |
| Owner dashboard (both monitors, windows, controls, cost, releases, errors, kill) | built, phone-width check passes | same deploy |
| Discord 24/7 on staging with the authorized bot | prepared (branches discord-observe / discord-owner-alerts) | Vincent: bot + admin invite + 2 secrets; approval to start observation; approval for owner alerts |
| Browser monitor + orchestrator on Fly.io | Scotty Cameron thread | its own deploy; keys derived the same way, nothing for Vincent to set |
| Monitoring window on Dec 15 | Tue 8:10-10:20 AM PT (5 min margins) | - |

## Order of steps (each one a single push after its approval)
1. Verification run passes -> deploy combined notifier to `staging-deploy-owner-alerts` (synthetic Discord source).
2. Bot ready + "start observation" -> push to `staging-deploy-discord-observe` (real Discord, no alerts).
3. Observation looks right + approval -> push to `staging-deploy-discord-owner-alerts` (real Discord, owner alerts).
4. Orchestrator up -> the browser monitor reports into the same notifier; dashboard shows both.
Latest sensible time for step 3: Mon Dec 14, so Discord owner alerts are live before the Tuesday window.

## Fallbacks
- Production Drop Watch v3 keeps running unchanged throughout.
- If the browser monitor is down or blocked, Discord still alerts (dashboard shows it red; no member impact).
- "Stop all alerts" (kill switch) stops alerts from both sources at once.
