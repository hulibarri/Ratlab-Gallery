# 01. Release history and coverage windows

## What data exists (and what does not)

| Source | Covers | Gives | Missing |
|---|---|---|---|
| `data/releases.json` (Gallery site calendar) | Jan 2025 to Dec 2026, 24 named releases | date of each release in 2025 and 2026 | time of day; whether it was announced ahead |
| `data/archive.json` (Gallery drawing archive) | Aug 2023 to Dec 2, 2026, 162 weekly drawings | date of each putter drawing | time of day |
| `data/drops.json` | standing schedule | weekly drawing Wed 8:30 PT, 60-minute entry | |
| Drop Watch v3 header (`worker/src/index.js`) | Dec 2025 to Dec 2026, 17 drops seen in the Discord channel | aggregate: drops land around 8:32 AM PT, a few at 9:02 to 9:34, all Mon to Thu | per-drop timestamps |

**Verified:** the dates and weekdays below come straight from the files.
**Not available here:** per-drop times. The only time-of-day evidence is the Drop Watch v3 aggregate, built from the same Discord history (every drop between 8:32 and 9:34 PT, most at about 8:32). The per-message Discord dataset is not in project files. Its dev split could be used for this kind of analysis (never validation or holdout), so if Vincent supplies `RatLab-DropWatch-V4.2-Review.zip` the windows below can be recomputed from exact minutes with `round3/schedule/`.

## Weekday

Inventory releases only. M&G Signups and Masters Tickets are sign-ups, not stock, so they are left out.

| Period | Releases | Tue | Mon | Thu | Wed | Fri to Sun |
|---|---|---|---|---|---|---|
| Last 12 months (Dec 9, 2025 to Dec 8, 2026) | 16 | 11 (69%) | 4 (25%) | 1 (6%) | 0 | 0 |
| Both years (Jan 2025 to Dec 2026) | 34 | 23 (68%) | 7 (21%) | 4 (12%) | 0 | 0 |
| Weekly putter drawings, last 12 months | 47 | 0 | 0 | 3 | 44 | 0 |

Drawings are entered during a 60-minute window and winners are picked later, so being first does not matter for them. They are included in the schedule only because the window is cheap and putters post on the page at the same time.

## Month

Both years, inventory releases: Jan 5, Feb 4, Mar 2, Apr 3, May 3, Jun 2, Jul 2, Aug 3, Sep 4, Oct 3, Nov 1, Dec 2. Every month has releases, and no month is quiet enough to switch the monitor off. Seasonality changes which releases come, not whether the window is needed.

## Time of day

Drop Watch v3, 17 drops in the last year: all between 8:32 and 9:34 PT, most at about 8:32, and "a few" at 9:02 to 9:34. The site slows 0 to 2 minutes before a drop.

With 17 drops, one drop is 5.9% of the sample. So:

* **90%** allows missing one drop at most.
* **95%, 99% and 100%** all mean missing none.

On this sample, the 95%, 99% and 100% windows are the same window. Data cannot honestly separate them until there are about 100 timed drops.

With 0 of 17 drops observed outside 8:32 to 9:34, the "rule of three" puts the true rate of drops outside that range at up to about 18% (95% confidence). That is why the design adds the Discord wake (see 03) instead of trusting the window alone.

## Coverage windows

Every window starts 15 minutes early (8:15) for browser start, the first baseline read and the pre-drop slowdown. It ends at 9:45. The scheduler adds a 5-minute boot lead and 5 minutes of grace, so each session runs 100 minutes.

| Target | Window (PT) | Covers (observed) | Running hours per month |
|---|---|---|---|
| about 90% | Mon and Tue 8:15 to 9:45 | 94% of last-year releases (15 of 16), 88% over two years | 13.3 |
| 95% / 99% / 100% of observed | Mon, Tue and Thu 8:15 to 9:45 | 100% (16 of 16; 34 of 34) | about 20 |
| **Recommended** | **Mon to Thu 8:15 to 9:45** | 100% of releases, plus Wed and Thu drawing posts; same window Drop Watch v3 uses | **26.7** |
| Safety margin | Mon to Fri 7:00 to 11:00 | covers drift of up to 75 minutes | 87.5 |
| Business hours | Mon to Fri 6:00 to 18:00 | surprise drops in the daytime | 255.5 |
| Always on | 24/7 | everything | 730 to 744 |

Hours were computed for January 2027 by `node round3/schedule/cost.mjs`, walking every minute on the Pacific clock.

## Scheduled releases and surprise drops

* **Scheduled:**
  * the weekly Wednesday drawing (fixed 8:30 PT);
  * named releases on the RatLab calendar (some marked tentative). The calendar does not record how far ahead each date was known.
* **Surprise:**
  * drops with no date known in advance (for example "Patchworks headcovers any day", or the Feb 24, 2026 Woods Cover Drop that shared a day with M&G sign-ups);
  * restocks.

The surprises seen so far still arrived on Mon to Thu mornings. Because the recommended window runs every Mon to Thu morning, it does not depend on knowing the date. A surprise is only missed if it also lands at a surprise time. The Discord wake covers that case.

Releases by category (both years, 34 inventory releases, grouped by calendar name):

| Category | Releases | Mon | Tue | Thu |
|---|---|---|---|---|
| Holiday and seasonal | 14 | 3 | 10 | 1 |
| Majors and tournaments | 11 | 4 | 7 | 0 |
| Club Cameron | 3 | 0 | 1 | **2** |
| Other (Speed Shop, TCC, Las Vegas, Boise, Woods covers) | 6 | 0 | 5 | 1 |

Club Cameron is the one category that leans to Thursday: Club Cameron 1 was on Thu Jan 9, 2025 and Thu Jan 15, 2026. Vincent asked for Club Cameron accessories to come first, so the 90% window (Mon and Tue) is not enough for them. Thursday is the reason the recommended window runs Mon to Thu.

## Holidays, special events, schedule changes

* **Holidays:** a `skip` list of PT dates (for example Dec 24, Dec 31). Releases have landed in holiday weeks (Holiday 2 on Tue Dec 9, 2025, and the Christmas Drop moved to Tue Dec 15, 2026), so the default skips nothing. The skip list is opt-in.
* **Special events:** an `extra` list of PT dates with their own window (for example an announced Saturday release). The RatLab calendar's dates can fill it automatically.
* **Schedule changes:** if a drop is confirmed (Discord LIVE or direct) outside the window, the orchestrator records it and builds a widening proposal (`proposeWiden`). Vincent gets one owner notice with the proposal, and applies it with one tap.
* **DST:** every decision is made on the Pacific wall clock. 8:10 PT is 16:10 UTC in winter and 15:10 UTC in summer, and the tests cover both, plus the change weekends.
