// Temporary probe: can a Cloudflare Worker read the Scotty Cameron Gallery Putters page? Deleted after the test.
export default {
  async fetch(req) {
    const out = {};
    for (const u of ['https://www.scottycameron.com/store/gallery-putters/', 'https://www.scottycameron.com/']) {
      try {
        const r = await fetch(u, { headers: { 'User-Agent': 'RatLabGalleryImporter/1.0 (+https://gallery.ratlabgolf.com)' } });
        const t = await r.text();
        out[u] = { status: r.status, bytes: t.length, itemList: /"ItemList"/.test(t), title: (t.match(/<title>([^<]*)/i) || [])[1] || '' };
      } catch (e) { out[u] = { error: String(e) }; }
    }
    return new Response(JSON.stringify(out, null, 1), { headers: { 'Content-Type': 'application/json' } });
  }
};
