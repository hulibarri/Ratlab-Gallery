// One request per path, printed to the job log, to identify what blocks cloud access and where.
// Read-only, identified User-Agent, 3 s apart, 5 requests total.
const UA = 'RatLabInventoryMonitor/0.1 (+https://gallery.ratlabgolf.com; authorized read-only catalog check)';
const PATHS = ['/robots.txt', '/', '/store/', '/store/accessories/', '/store/scotty-crew-party-blanket-blue'];
try { console.log('EGRESS', JSON.stringify(await (await fetch('https://ipinfo.io/json')).json())); } catch (e) { console.log('EGRESS lookup failed', String(e)); }
for (const p of PATHS) {
  const t0 = performance.now();
  try {
    const r = await fetch('https://www.scottycameron.com' + p, { headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, redirect: 'manual' });
    const body = await r.text();
    const text = body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const h = Object.fromEntries(r.headers); const cookies = (r.headers.getSetCookie?.() || []).map(c => c.split('=')[0]);
    console.log('DIAG', JSON.stringify({ path: p, status: r.status, ms: Math.round(performance.now() - t0), bytes: body.length,
      server: h.server || null, headerNames: Object.keys(h).sort(), cookies, location: h.location || null, text: text.slice(0, 400) }));
  } catch (e) { console.log('DIAG', JSON.stringify({ path: p, error: String(e) })); }
  await new Promise(r => setTimeout(r, 3000));
}
