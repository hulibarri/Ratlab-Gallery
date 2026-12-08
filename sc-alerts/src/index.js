// RatLab SC Alerts (prototype, NOT deployed). Two always-on signals that never touch scottycameron.com:
//   1. scheduled(): calendar pre-alerts from schedule.json (T-2 min and T-0 by default).
//   2. email():     Scotty Cameron emails, auto-forwarded to an @ratlabgolf.com address, become a push the moment
//                   they reach Cloudflare, and the original is passed on to your inbox.
//
// Settings (wrangler vars / dashboard; secrets with `wrangler secret put`, never in this repo):
//   DRY_RUN        "1" (default) = log only, send nothing. Anything else is ignored unless exactly "0".
//   ALERT_URL      secret: where alerts go (e.g. a private ntfy topic URL, or a Drop Watch owner endpoint later).
//   ALERT_AUTH     secret, optional: sent as "Authorization: Bearer ..." to ALERT_URL.
//   FORWARD_TO     secret: verified inbox the original email is passed on to. Unset = not forwarded.
//   SENDERS        optional comma list of sender domains (default scottycameron.com, acushnet.com, titleist.com).
//   REQUIRE_DKIM   "1" (default): a Scotty email must carry a DKIM pass for an allowed domain to push.
//   SEEN           optional KV namespace: stops repeat calendar alerts and keeps the last 50 email lag records.
import schedule from '../schedule.json';
import { runSchedule, handleEmail, live } from './core.js';

export default {
  async scheduled(_ev, env, ctx) { ctx.waitUntil(runSchedule(env, Date.now(), schedule)); },
  async email(message, env, ctx) { await handleEmail(message, env); },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/health') {
      const maillog = env.SEEN ? JSON.parse(await env.SEEN.get('maillog') || '[]') : [];
      return Response.json({ ok: true, dryRun: !live(env), events: schedule.events.length, lastEmails: maillog.slice(0, 10) });
    }
    return new Response('not found', { status: 404 });
  },
};
