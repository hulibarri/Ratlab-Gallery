const origin = 'https://gallery.ratlabgolf.com';
const sections = new Set([
  'now', 'archive', 'putter', 'guides', 'howto', 'circlet', 'food',
  'models', 'drops', 'h26', 'links', 'privacy', 'terms', 'search'
]);
const MAX_BYTES = 12;
const common = { 'Cache-Control': 'no-store', Vary: 'Origin' };
const allowed = {
  ...common,
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'Content-Type',
};
function reply(status, headers = allowed) {
  return new Response(null, { status, headers });
}

export function handler(increment) {
  // Per process burst protection. No request or visitor keys are retained.
  let windowSecond = -1;
  let accepted = 0;
  return {
    async fetch(request) {
      const h = request.headers;
      const url = new URL(request.url);
      if (url.pathname !== '/' || url.search) return reply(404, common);
      if (h.get('origin') !== origin) return reply(403, common);
      if (request.method === 'OPTIONS') {
        return h.get('access-control-request-method') === 'POST' ? reply(204) : reply(405);
      }
      if (request.method !== 'POST') return reply(405);
      if (h.get('dnt') === '1' || h.get('sec-gpc') === '1') return reply(204);
      if (h.has('authorization') || h.has('cookie') || h.has('referer')) return reply(400);
      if (!/^text\/plain(?:\s*;\s*charset=utf-8)?$/i.test(h.get('content-type') || '')) return reply(415);
      if (h.has('content-encoding') || Number(h.get('content-length')) > MAX_BYTES) return reply(413);
      if (!request.body) return reply(400);

      let name = '';
      try {
        const reader = request.body.getReader();
        while (true) {
          const {done, value} = await reader.read();
          if (done) break;
          if (value.length + name.length > MAX_BYTES) {
            reader.cancel().catch(() => {});
            return reply(413);
          }
          // Accept only exact ASCII bytes. No normalizing, JSON parsing or trimming.
          name += String.fromCharCode(...value);
        }
      } catch { return reply(400); }
      if (!sections.has(name)) return reply(400);

      const second = Math.floor(Date.now() / 1000);
      if (windowSecond !== second) { windowSecond = second; accepted = 0; }
      if (++accepted > 100) return reply(429);
      try {
        await increment(name);
        return reply(204);
      } catch { return reply(503); }
    }
  };
}
