#!/usr/bin/env node
// Drop Watch: one-time, read-only check that a Discord BOT can do what the watcher needs. Run it on any computer with
// Node 18+ BEFORE you put the token into Cloudflare. It reads the token from an environment variable only, never
// writes it anywhere, never prints it, and makes only GET requests to discord.com.
//
//   macOS / Linux:  DISCORD_BOT_TOKEN='paste-here' node tools/discord-check.mjs <channelId> [<channelId> ...]
//   Windows (PowerShell):  $env:DISCORD_BOT_TOKEN='paste-here'; node tools/discord-check.mjs <channelId>
//                          Remove-Item Env:DISCORD_BOT_TOKEN   (afterwards)
//
// It answers: is this a bot token (not a personal token)?  Is the Message Content intent on?  Can the bot see each
// channel and read its history, with message text visible?  It prints the invite link with the two permissions the
// watcher needs (View Channel + Read Message History = 66560) and nothing more.
const API = 'https://discord.com/api/v10';
const token = String(process.env.DISCORD_BOT_TOKEN || '').trim();
const chans = process.argv.slice(2).filter(x => /^\d{15,25}$/.test(x));
if (!token) { console.error('Set DISCORD_BOT_TOKEN in this terminal first (see the top of this file).'); process.exit(2); }
if (!chans.length) { console.error('Give at least one channel ID (Discord: Settings > Advanced > Developer Mode, then right-click the channel > Copy Channel ID).'); process.exit(2); }

const PERMS = 1024 + 65536;               // VIEW_CHANNEL (1<<10) + READ_MESSAGE_HISTORY (1<<16)
const MC = 1 << 18, MC_LIMITED = 1 << 19;  // application flags: GATEWAY_MESSAGE_CONTENT / _LIMITED
let bad = 0;
const line = (ok, text) => { if (!ok) bad++; console.log((ok ? '  OK   ' : '  FIX  ') + text); };
const get = async path => {
  const r = await fetch(API + path, { headers: { Authorization: 'Bot ' + token, 'User-Agent': 'DiscordBot (drop-watch-check, 1.0)' } });
  let body = null; try { body = await r.json(); } catch (_) { /* empty */ }
  return { status: r.status, ok: r.ok, body };
};

console.log('\nDrop Watch Discord check (read-only)\n');
const me = await get('/users/@me');
if (me.status === 401) { line(false, 'Discord rejected the token. Use the BOT token from Developer Portal > your app > Bot > Reset Token.'); process.exit(1); }
line(me.ok && me.body && me.body.bot === true, me.body && me.body.bot ? `Bot identity: ${me.body.username}` : 'This is not a bot token. Personal account tokens are not allowed (Discord terms).');
const app = await get('/oauth2/applications/@me');
if (app.ok) {
  const f = Number(app.body.flags || 0);
  line(!!(f & (MC | MC_LIMITED)), (f & (MC | MC_LIMITED)) ? 'Message Content intent is ON' : 'Message Content intent is OFF: Developer Portal > Bot > Privileged Gateway Intents > Message Content Intent');
  console.log(`\n  Invite link (a server admin opens it and picks the server):\n  https://discord.com/oauth2/authorize?client_id=${app.body.id}&scope=bot&permissions=${PERMS}\n`);
} else line(false, `Could not read the application (${app.status}).`);

for (const id of chans) {
  const c = await get('/channels/' + id);
  if (!c.ok) { line(false, `Channel ${id}: ${c.status === 403 ? 'bot cannot see it (not invited, or the channel hides it from the bot role)' : c.status === 404 ? 'not found, or the bot is not in that server' : 'Discord said ' + c.status}`); continue; }
  const name = '#' + (c.body.name || id);
  const m = await get(`/channels/${id}/messages?limit=5`);
  if (!m.ok) { line(false, `${name}: can see the channel but cannot read history (${m.status}). Give the bot role "Read Message History".`); continue; }
  const msgs = Array.isArray(m.body) ? m.body : [];
  const content = msgs.some(x => (x.content || '').trim() || (x.embeds || []).length || (x.attachments || []).length);
  line(msgs.length === 0 || content, msgs.length === 0 ? `${name}: readable (no messages yet to test content)` : content ? `${name}: readable, message text visible` : `${name}: messages arrive EMPTY: turn on the Message Content intent`);
}
console.log(bad ? `\n${bad} thing(s) to fix. Nothing was changed.` : '\nAll good. Put the token into Cloudflare as a secret (see DISCORD_SETUP.md). Nothing was changed.');
process.exit(bad ? 1 : 0);
