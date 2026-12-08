// SKETCH ONLY. Not deployed, not wired to any account. Shows how a Cloudflare Worker cron would drive a
// Fly.io Machine (or an AWS instance) with schedule.mjs. Secrets (FLY_API_TOKEN, MONITOR_HMAC) would be set by
// Vincent himself as Worker secrets; none are in this repo.
import { decide, discordWake, proposeWiden } from './schedule.mjs';

const FLY = 'https://api.machines.dev/v1';

export default {
  // wrangler.toml: [triggers] crons = ["* 14-18 * * 1-5"]   every minute 14:00-18:59 UTC Mon-Fri covers
  // 6:00-11:59 PT in both PST and PDT; decide() works on the Pacific clock, so DST needs nothing else.
  // A second cron ["*/5 * * * *"] covers weekend extra dates and ends Discord wakes outside the band.
  async scheduled(_event, env) {
    const now = Date.now();
    const cfg = await env.STATE.get('schedule', 'json');           // weekly windows, skip, extra, caps
    const st = (await env.STATE.get('state', 'json')) ?? {};
    const machine = await fly(env, 'GET', '');
    st.running = machine.state === 'started';

    const d = decide(now, cfg, st);
    if (d.action === 'start') { await fly(env, 'POST', '/start'); st.startedAt = now; st.lastBeat = null; }
    if (d.action === 'stop') { await fly(env, 'POST', '/stop'); st.hoursThisMonth = (st.hoursThisMonth ?? 0) + (now - (st.startedAt ?? now)) / 3.6e6; }

    // Connectivity check: the monitor posts a heartbeat after its first good catalog read.
    if (st.running && st.startedAt && !st.lastBeat && now - st.startedAt > 3 * 60000 && !st.retried) {
      await fly(env, 'POST', '/restart'); st.retried = true;                         // one retry
    } else if (st.running && st.retried && !st.lastBeat && now - st.startedAt > 6 * 60000 && !st.toldOwner) {
      await ownerNotice(env, 'Direct monitor did not come up this morning. Discord Drop Watch is still covering.');
      st.toldOwner = true;
    }
    await env.STATE.put('state', JSON.stringify(st));
  },

  // Signed POSTs from the monitor (heartbeat, inventory, health) and from Drop Watch (discord incoming/live).
  async fetch(req, env) {
    const body = await verified(req, env);                         // HMAC check; 401 otherwise
    if (!body) return new Response('unauthorized', { status: 401 });
    const st = (await env.STATE.get('state', 'json')) ?? {};
    const cfg = await env.STATE.get('schedule', 'json');
    const now = Date.now();
    if (body.kind === 'heartbeat') { st.lastBeat = now; if (body.snapshot) await env.STATE.put('baseline', JSON.stringify(body.snapshot)); }
    if (body.kind === 'health' && body.level === 'stopped') { st.breaker = true; await ownerNotice(env, 'Direct monitor stopped at an access denial. It stays off until you reset it.'); }
    if (body.kind === 'discord' && body.level === 'incoming') {
      Object.assign(st, discordWake(now, cfg, st));
      const d = decide(now, cfg, st);                              // start right away, don't wait for the cron
      if (d.action === 'start') { await fly(env, 'POST', '/start'); st.startedAt = now; st.lastBeat = null; }
    }
    if (body.kind === 'discord' && body.level === 'live') { const p = proposeWiden(now, cfg); if (p) await ownerNotice(env, `Drop outside the window. Proposed ${p.to.join('-')} PT on day ${p.dow}. Approve in owner tools.`); }
    // inventory events go to the shared AlertMerger inside the Drop Watch Durable Object (round2/poc/alert-merge.mjs)
    await env.STATE.put('state', JSON.stringify(st));
    return new Response('ok');
  },
};

async function fly(env, method, path) {
  const r = await fetch(`${FLY}/apps/${env.FLY_APP}/machines/${env.FLY_MACHINE}${path}`, { method, headers: { Authorization: `Bearer ${env.FLY_API_TOKEN}` } });
  return r.json();
}
async function verified(_req, _env) { /* HMAC-SHA256 over body + timestamp, 60 s skew; omitted in sketch */ return null; }
async function ownerNotice(_env, _text) { /* owner-only push through the Drop Watch outbox; never members */ }
