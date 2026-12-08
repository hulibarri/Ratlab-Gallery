// Logic for the SC Alerts worker, kept free of Workers-only imports so Node tests can load it.
import { dueAlerts } from './schedule.js';
import { inspect, DEFAULT_SENDERS } from './mail.js';

export const live = env => env.DRY_RUN === '0' && !!env.ALERT_URL;

export async function send(env, alert) {
  if (!live(env)) { console.log(JSON.stringify({ dryRun: true, alert })); return { sent: false, dryRun: true }; }
  const headers = { 'Content-Type': 'application/json' };
  if (env.ALERT_AUTH) headers.Authorization = `Bearer ${env.ALERT_AUTH}`;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(env.ALERT_URL, { method: 'POST', headers, signal: ctl.signal,
      body: JSON.stringify({ title: alert.title, message: alert.body, click: alert.url, priority: alert.priority || 5, tags: ['golf'] }) });
    return { sent: r.ok, status: r.status };
  } catch (e) { return { sent: false, error: String(e) }; }
  finally { clearTimeout(timer); }
}

export async function runSchedule(env, now, sched) {
  const results = [];
  for (const a of dueAlerts(sched, now)) {
    if (env.SEEN && await env.SEEN.get('cal:' + a.key)) continue;
    const r = await send(env, a);
    if (env.SEEN && (r.sent || r.dryRun)) await env.SEEN.put('cal:' + a.key, '1', { expirationTtl: 7 * 86400 });
    results.push({ key: a.key, ...r });
  }
  return results;
}

export async function handleEmail(message, env, now = Date.now()) {
  const senders = env.SENDERS ? env.SENDERS.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_SENDERS;
  const info = inspect(message.headers, now, senders);
  const verified = info.dkimOk || env.REQUIRE_DKIM === '0';
  let result = { sent: false, skipped: true };
  if (info.fromOk && verified && (info.kind === 'drawing-win' || info.kind === 'release')) {
    result = await send(env, {
      title: info.kind === 'drawing-win' ? '🏆 Scotty drawing: you were selected' : '📬 Scotty Cameron email',
      body: info.subject.slice(0, 180) + (info.lagSec != null && info.lagSec >= 0 ? ` (sent ${info.lagSec}s ago)` : ''),
      url: 'https://www.scottycameron.com/store/', priority: info.kind === 'drawing-win' ? 5 : 4,
    });
  }
  const record = { at: now, kind: info.kind, fromOk: info.fromOk, dkimOk: info.dkimOk, lagSec: info.lagSec, pushed: !!result.sent, dryRun: !!result.dryRun };
  console.log(JSON.stringify({ email: record }));             // no subject or address in logs
  if (env.SEEN) {
    const log = JSON.parse(await env.SEEN.get('maillog') || '[]');
    log.unshift(record); await env.SEEN.put('maillog', JSON.stringify(log.slice(0, 50)));
  }
  if (env.FORWARD_TO && message.forward) await message.forward(env.FORWARD_TO);
  return { info, result };
}

