// Calendar pre-alerts: pushes from a schedule of known drop times.
// Touches nothing outside Cloudflare: no request to scottycameron.com, ever.

// UTC epoch ms for a wall-clock time ("2026-12-15T08:30") in an IANA zone.
export function zonedToUtc(local, tz = 'America/Los_Angeles') {
  const [d, t = '00:00'] = local.split('T');
  const [Y, M, D] = d.split('-').map(Number), [h, m] = t.split(':').map(Number);
  const guess = Date.UTC(Y, M - 1, D, h, m);
  // Offset of the zone at that instant, applied twice to settle across DST edges.
  const off = at => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(at)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - at;
  };
  let u = guess - off(guess);
  u = guess - off(u);
  return u;
}

const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function ptDate(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, dow: WEEKDAY[p.weekday] };
}

// Expand the schedule into concrete events near `now` (one-off + weekly).
export function eventsAround(schedule, now) {
  const tz = schedule.timezone || 'America/Los_Angeles', out = [];
  for (const e of schedule.events || []) {
    if (e.enabled === false) continue;
    if (e.at) out.push({ ...e, start: zonedToUtc(e.at, tz) });
    if (e.weekly) {                       // { day: "Wed", time: "08:30" }
      for (const dd of [-1, 0, 1]) {
        const { ymd, dow } = ptDate(now + dd * 864e5, tz);
        if (dow !== WEEKDAY[e.weekly.day]) continue;
        if ((e.skip || []).includes(ymd)) continue;
        out.push({ ...e, id: `${e.id}@${ymd}`, start: zonedToUtc(`${ymd}T${e.weekly.time}`, tz) });
      }
    }
  }
  return out;
}

// Which alerts are due at `now`. Each alert has a stable key so a store (KV) can stop repeats.
// A cron that runs every minute sees each alert inside its window exactly once.
export function dueAlerts(schedule, now, windowMs = 60_000) {
  const due = [];
  for (const ev of eventsAround(schedule, now)) {
    for (const lead of ev.leadMinutes ?? schedule.defaultLeadMinutes ?? [2, 0]) {
      const at = ev.start - lead * 60_000;
      if (now >= at && now < at + windowMs) {
        due.push({
          key: `${ev.id}:${lead}`,
          title: lead > 0 ? `⏰ ${ev.name} in ${lead} min` : `🛒 ${ev.name}: opening now`,
          body: ev.note || (lead > 0 ? 'Get to scottycameron.com/store and sign in.' : 'Scheduled time reached. Check the store.'),
          url: ev.url || 'https://www.scottycameron.com/store/',
          eventId: ev.id, lead,
        });
      }
    }
  }
  return due;
}
