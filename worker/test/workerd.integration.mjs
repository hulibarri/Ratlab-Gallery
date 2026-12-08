// Drop Watch v4.2 integration tests in the REAL Durable Object runtime (workerd, via Miniflare). Offline: every
// outbound request (Discord, push providers) is answered by fakes in this file; nothing reaches the internet.
// GPT round 3 asked for transactional-storage tests in an actual DO emulator, not only the in-memory rig.
// Run: cd worker && npm install && node test/workerd.integration.mjs
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
async function test(name, fn) { try { await fn(); pass++; console.log('PASS ' + name); } catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); } }
const b64u = u8 => Buffer.from(u8).toString('base64url');
async function realSub() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { endpoint: 'https://fcm.googleapis.com/fcm/send/' + Math.random().toString(36).slice(2), keys: { p256dh: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) } };
}
const tick = ms => new Promise(r => setTimeout(r, ms));

// A fresh workerd instance with fake Discord + push providers.
async function boot(extraEnv = {}) {
  const net = { discord: { channel: { id: 'main', name: 'chat', guild_id: 'g' }, messages: [], hang: false, stallBody: false, huge: false }, push: [], gate: null, discordCalls: 0, hosts: [] };
  const mf = new Miniflare({
    modules: true, scriptPath: process.env.WORKER_ENTRY || fileURLToPath(new URL('../src/main.js', import.meta.url)),   // WORKER_ENTRY: run against another version
    modulesRoot: process.env.WORKER_ENTRY ? process.env.WORKER_ENTRY.replace(/\/[^/]+$/, '') : fileURLToPath(new URL('../src/', import.meta.url)),
    modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
    compatibilityDate: '2025-11-01',
    durableObjects: { WATCHER: 'Watcher' },
    // V4.3: configuration is explicit (it fails closed without it). Same values the offline suites get from test-env.mjs.
    bindings: { DISCORD_TOKEN: 'fixture', DISCORD_CHANNEL_ID: 'main', DISCORD_AUTH_MODE: 'bot', OWNER_PASSWORD: 'fixture-owner-pass', WATCH_CHANNELS: '',
      DEPLOY_ENV: 'test', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'test fixture', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com', DISPATCH_ENABLED: '1', ...extraEnv },
    outboundService: async req => {
      const u = new URL(req.url);
      net.hosts.push(u.hostname);
      if (u.hostname === 'discord.com') {
        net.discordCalls++;
        if (net.discord.hang) await new Promise(() => {});
        if (net.discord.stallBody && /messages/.test(u.pathname)) return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[{"id":')); } }), { headers: { 'Content-Type': 'application/json' } });
        if (net.discord.huge && /messages/.test(u.pathname)) return new Response('[]', { headers: { 'Content-Type': 'application/json', 'Content-Length': String(64 * 1024 * 1024) } });
        if (/\/channels\/main$/.test(u.pathname)) return Response.json(net.discord.channel);
        if (/\/channels\/main\/messages/.test(u.pathname)) {
          const after = u.searchParams.get('after'), limit = Number(u.searchParams.get('limit') || 50);
          const all = net.discord.messages.slice().sort((a, b) => Number(a.id) - Number(b.id));
          const got = after ? all.filter(m => Number(m.id) > Number(after)).slice(0, limit) : all.slice(-limit);
          return Response.json(got.reverse());
        }
        if (u.pathname.endsWith('/users/@me')) return Response.json({ username: 'RatLab Bot' });
        return new Response('{}', { status: 404 });
      }
      if (u.hostname === 'fcm.googleapis.com') {
        net.push.push({ url: req.url, at: Date.now() });
        if (net.gate) await net.gate.p;
        return new Response('', { status: 201 });
      }
      return new Response('blocked in test', { status: 599 });
    },
  });
  const call = async (path, body, token, method = body === undefined ? 'GET' : 'POST') => {
    const r = await mf.dispatchFetch('https://api.ratlabgolf.com' + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
    return { st: r.status, j: await r.json().catch(() => ({})) };
  };
  const login = await call('/auth/login', { username: 'RatLab', password: 'fixture-owner-pass' });
  const owner = login.j.token;
  const gate = () => { let release; const p = new Promise(r => { release = r; }); net.gate = { p, release }; return () => { release(); net.gate = null; }; };
  return { mf, net, call, owner, gate, stop: () => mf.dispose() };
}

await test('workerd: an enqueue during an in-flight send is committed, kept, and delivered (R3-6)', async () => {
  const w = await boot(); try {
    assert.ok(w.owner, 'owner signed in');
    assert.equal((await w.call('/subscribe', { sub: await realSub(), name: 'Owner' }, w.owner)).st, 200);
    const release = w.gate();
    const first = w.call('/test', {}, w.owner);                         // enqueue + dispatch; the provider holds the request
    for (let i = 0; i < 100 && !w.net.push.length; i++) await tick(10);
    assert.equal(w.net.push.length, 1, 'first send in flight');
    const second = w.call('/admin/notify', { title: 'second' }, w.owner);   // enqueue while the send is in flight
    let seen = null;
    for (let i = 0; i < 100; i++) { const h = await w.call('/admin/health', undefined, w.owner); seen = h.j.outbox.map(o => o.id); if (seen.length >= 2) break; await tick(10); }
    assert.equal(seen.length, 2, 'both items are in the committed outbox while the first send is still in flight: ' + seen);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.j.sent, 1); assert.equal(b.j.sent, 1);
    const h = await w.call('/admin/health', undefined, w.owner);
    assert.equal(h.j.outbox.length, 0); assert.deepEqual(h.j.journal.map(j => j.counts.accepted).sort(), [1, 1]);
  } finally { await w.stop(); }
});

await test('workerd: concurrent polls over the same new messages queue one alert (fenced commit)', async () => {
  const w = await boot(); try {
    w.net.discord.messages = [{ id: '100', timestamp: new Date(Date.now() - 600000).toISOString(), content: 'hi', author: { id: 'q' } }];
    await w.call('/check', {}, w.owner);                                 // first look: cursor starts at the newest message
    const now = Date.now();
    w.net.discord.messages.push({ id: '101', timestamp: new Date(now - 20000).toISOString(), content: 'slow', author: { id: 'x' } },
      { id: '102', timestamp: new Date(now - 15000).toISOString(), content: 'so slow', author: { id: 'y' } },
      { id: '103', timestamp: new Date(now - 5000).toISOString(), content: 'drop is live', author: { id: 'z' } });
    await Promise.all([w.call('/check', {}, w.owner), w.call('/check', {}, w.owner), w.call('/check', {}, w.owner)]);
    const h = await w.call('/admin/health', undefined, w.owner);
    const lives = [...h.j.outbox, ...h.j.journal].filter(o => /:live$/.test(o.id));
    assert.equal(lives.length, 1, JSON.stringify(lives.map(o => o.id)));
  } finally { await w.stop(); }
});

await test('workerd: a hung Discord request is cut off by its deadline; the poll returns and health reports it (R3-7)', async () => {
  const w = await boot({ DISCORD_DEADLINE_MS: '300' }); try {
    w.net.discord.messages = [{ id: '100', timestamp: new Date().toISOString(), content: 'hi', author: { id: 'q' } }];
    await w.call('/check', {}, w.owner);
    w.net.discord.hang = true;
    const t = Date.now(); const r = await Promise.race([w.call('/check', {}, w.owner), tick(5000).then(() => null)]);
    assert.ok(r && r.st === 200, 'poll returned'); assert.ok(Date.now() - t < 4000, 'bounded: ' + (Date.now() - t) + ' ms');
    const h = await w.call('/admin/health', undefined, w.owner);
    assert.match(h.j.channels.main.error, /did not answer in time/);
  } finally { await w.stop(); }
});

await test('workerd: the kill switch holds real alerts; a scoped owner test still reaches the owner device only', async () => {
  const w = await boot(); try {
    await w.call('/subscribe', { sub: await realSub(), name: 'Owner' }, w.owner);
    await w.call('/admin/kill', { on: true }, w.owner);
    assert.equal((await w.call('/test', {}, w.owner)).st, 409);
    const s = await w.call('/test', { scope: 'owner-test' }, w.owner); assert.equal(s.j.sent, 1); assert.equal(s.j.scoped, true);
    assert.equal(w.net.push.length, 1);
  } finally { await w.stop(); }
});

await test('workerd: shadow mode — the real alarm runs ingestion, all send paths are closed, only discord.com is contacted', async () => {
  const w = await boot({ SHADOW: '1', SHADOW_READ_TOKEN: 'fixture-read' }); try {
    const now = Date.now();
    w.net.discord.messages = [{ id: '100', timestamp: new Date(now - 60000).toISOString(), content: 'hi', author: { id: 'q' } }];
    for (const p of ['/test', '/admin/notify', '/subscribe', '/check', '/vapid', '/ack', '/feed', '/receipt']) assert.equal((await w.call(p, {}, w.owner)).st, 404, p);
    for (let i = 0; i < 60 && w.net.discordCalls < 2; i++) await tick(100);      // the DO alarm fires on its own (~2 s)
    assert.ok(w.net.discordCalls >= 2, 'alarm-driven ingestion ran: ' + w.net.discordCalls);
    const rep = await w.mf.dispatchFetch('https://x/shadow/report', { headers: { Authorization: 'Bearer fixture-read' } }).then(r => r.json());
    assert.equal(rep.shadow, true); assert.equal(w.net.push.length, 0, 'no push provider contacted');
  } finally { await w.stop(); }
});

// ================= V4.3 (GPT round 4) in the real runtime =================
await test('workerd V4.3 R4-1: a Discord body that stalls after the headers is cut off by the deadline', async () => {
  const w = await boot({ DISCORD_DEADLINE_MS: '300' }); try {
    w.net.discord.messages = [{ id: '100', timestamp: new Date().toISOString(), content: 'hi', author: { id: 'q' } }];
    await w.call('/check', {}, w.owner);
    w.net.discord.stallBody = true;
    const t = Date.now(); const r = await Promise.race([w.call('/check', {}, w.owner), tick(5000).then(() => null)]);
    assert.ok(r && r.st === 200, 'poll returned'); assert.ok(Date.now() - t < 4000, 'bounded: ' + (Date.now() - t) + ' ms');
    assert.match((await w.call('/admin/health', undefined, w.owner)).j.channels.main.error, /did not answer in time/);
  } finally { await w.stop(); }
});
await test('workerd V4.3 R4-1: an oversized Discord body is refused and reported', async () => {
  const w = await boot(); try {
    w.net.discord.messages = [{ id: '100', timestamp: new Date().toISOString(), content: 'hi', author: { id: 'q' } }];
    await w.call('/check', {}, w.owner); w.net.discord.huge = true; await w.call('/check', {}, w.owner);
    assert.match((await w.call('/admin/health', undefined, w.owner)).j.channels.main.error, /oversized/);
  } finally { await w.stop(); }
});
await test('workerd V4.3 R4-3: polling keeps its cadence while a push provider holds every delivery', async () => {
  const w = await boot({ POLL_INTERVAL_MS: '300', SEND_DEADLINE_MS: '400' }); try {
    w.net.discord.messages = [{ id: '100', timestamp: new Date().toISOString(), content: 'hi', author: { id: 'q' } }];
    await w.call('/subscribe', { sub: await realSub(), name: 'Owner' }, w.owner);
    const release = w.gate();
    w.call('/admin/notify', { title: 'held' }, w.owner).catch(() => null);            // delivery held by the provider
    for (let i = 0; i < 100 && !w.net.push.length; i++) await tick(10);
    const c0 = w.net.discordCalls; await tick(3000); const polls = w.net.discordCalls - c0;
    release();
    assert.ok(polls >= 3, 'polls while delivery was held: ' + polls);
    const h = (await w.call('/admin/health', undefined, w.owner)).j; assert.ok(h.scheduling.alarms >= 3, JSON.stringify(h.scheduling));
  } finally { await w.stop(); }
});
await test('workerd V4.3 R4-5: owner-only mode — a LIVE from Discord reaches the owner device and not an approved member\'s', async () => {
  const w = await boot({ DELIVERY_MODE: 'owner' }); try {
    await w.call('/auth/signup', { username: 'member1', password: 'fixture-member', email: 'm1@example.test' });
    await w.call('/admin/approve', { name: 'member1', vault: true }, w.owner);
    const m = (await w.call('/auth/login', { username: 'member1', password: 'fixture-member' })).j.token; assert.ok(m, 'member signed in');
    const owner = await realSub(), member = await realSub();
    await w.call('/subscribe', { sub: owner, name: 'Owner' }, w.owner); await w.call('/subscribe', { sub: member, name: 'Member' }, m);
    w.net.discord.messages = [{ id: '100', timestamp: new Date(Date.now() - 600000).toISOString(), content: 'hi', author: { id: 'q' } }];
    await w.call('/check', {}, w.owner); w.net.push.length = 0;
    const now = Date.now();
    w.net.discord.messages.push({ id: '101', timestamp: new Date(now - 20000).toISOString(), content: 'slow', author: { id: 'x' } },
      { id: '102', timestamp: new Date(now - 15000).toISOString(), content: 'so slow', author: { id: 'y' } },
      { id: '103', timestamp: new Date(now - 5000).toISOString(), content: 'drop is live', author: { id: 'z' } });
    await w.call('/check', {}, w.owner);
    for (let i = 0; i < 100 && !w.net.push.some(p => p.url === owner.endpoint); i++) await tick(20);
    await tick(300);
    assert.ok(w.net.push.some(p => p.url === owner.endpoint), 'owner device got the LIVE'); assert.ok(!w.net.push.some(p => p.url === member.endpoint), 'member device got nothing');
  } finally { await w.stop(); }
});
await test('workerd V4.3 R4-7: staging configuration — CORS, config report and zero requests to production hosts', async () => {
  const w = await boot({ DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://staging.ratlabgolf.com' }); try {
    await w.call('/subscribe', { sub: await realSub(), name: 'Owner' }, w.owner);
    assert.equal((await w.call('/test', {}, w.owner)).j.sent, 1);
    const cfg = (await w.call('/admin/config', undefined, w.owner)).j; assert.equal(cfg.deployEnv, 'staging'); assert.equal(cfg.ok, true); assert.equal(cfg.apiOrigin, 'https://staging-api.ratlabgolf.com');
    const r = await w.mf.dispatchFetch('https://staging-api.ratlabgolf.com/vapid', { headers: { Origin: 'https://gallery.ratlabgolf.com' } });
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://staging.ratlabgolf.com'); await r.text();
    assert.ok(!w.net.hosts.some(h => /ratlabgolf\.com$/.test(h)), 'outbound hosts: ' + [...new Set(w.net.hosts)].join(','));
  } finally { await w.stop(); }
});
await test('workerd V4.3: backup -> restore round trip in the real storage', async () => {
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const w = await boot({ BACKUP_KEY: key, ALLOW_RESTORE: '1' }); try {
    await w.call('/subscribe', { sub: await realSub(), name: 'Owner' }, w.owner);
    const b = await w.call('/admin/backup', undefined, w.owner); assert.equal(b.st, 200); assert.ok(b.j.ct && b.j.keys >= 1, JSON.stringify({ ...b.j, ct: undefined }));
    await w.call('/unsubscribe', { endpoint: 'none' }, w.owner);
    const r = await w.call('/admin/restore', b.j, w.owner); assert.equal(r.st, 200, JSON.stringify(r.j)); assert.ok(r.j.restored >= b.j.keys);
    assert.equal(r.j.kill.on, true, 'V4.3.1: a restore leaves sending OFF');
    const h = (await w.call('/admin/health', undefined, w.owner)).j; assert.equal(h.devices.owner, 1);
    const q = await w.call('/admin/quarantine', undefined, w.owner); assert.equal(q.st, 200); assert.ok(q.j.meta);
  } finally { await w.stop(); }
});

await test('workerd V4.3.2: staging synthetic source, no Discord token: a scripted release reaches the owner device only, zero Discord requests', async () => {
  const w = await boot({ DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://ratlab-gallery-staging.pages.dev',
    DISCORD_SOURCE: 'synthetic', DISCORD_TOKEN: '', DISCORD_CHANNEL_ID: '', WATCH_CHANNELS: 'general' }); try {
    await w.call('/auth/signup', { username: 'member1', password: 'fixture-member', email: 'm1@example.test' });
    await w.call('/admin/approve', { name: 'member1', vault: true }, w.owner);
    const m = (await w.call('/auth/login', { username: 'member1', password: 'fixture-member' })).j.token;
    const owner = await realSub(), member = await realSub();
    await w.call('/subscribe', { sub: owner, name: 'Owner' }, w.owner); await w.call('/subscribe', { sub: member, name: 'Member' }, m);
    w.net.push.length = 0;
    const r = await w.call('/admin/synthetic', { run: true }, w.owner); assert.equal(r.st, 200, JSON.stringify(r.j)); assert.equal(r.j.detected.length, 1);
    for (let i = 0; i < 100 && !w.net.push.some(p => p.url === owner.endpoint); i++) await tick(20);
    await tick(300);
    assert.ok(w.net.push.some(p => p.url === owner.endpoint), 'owner device got the synthetic LIVE'); assert.ok(!w.net.push.some(p => p.url === member.endpoint), 'member device got nothing');
    assert.equal(w.net.discordCalls, 0, 'never contacted discord.com');
    const again = await w.call('/admin/synthetic', { run: true }, w.owner); assert.equal(again.st, 409, 'second run waits for a new episode');
    const c = (await w.call('/admin/config', undefined, w.owner)).j; assert.equal(c.source, 'synthetic'); assert.equal(c.ok, true, JSON.stringify(c.errors));
  } finally { await w.stop(); }
});

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
