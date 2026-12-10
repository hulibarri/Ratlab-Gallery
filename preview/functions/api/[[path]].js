// Preview only: same-origin proxy to the live account/Vault server, so sign-in and the Vault work on the
// preview address without changing the live server's allowed-origins list.
export async function onRequest({ request, params }) {
  const url = new URL(request.url);
  const path = Array.isArray(params.path) ? params.path.join('/') : (params.path || '');
  const target = 'https://api.ratlabgolf.com/' + path + url.search;
  const headers = new Headers();
  for (const h of ['content-type', 'authorization']) { const v = request.headers.get(h); if (v) headers.set(h, v); }
  headers.set('User-Agent', 'RatLabGalleryPreview/1.0 (+https://gallery.ratlabgolf.com)');
  const init = { method: request.method, headers };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = await request.arrayBuffer();
  const r = await fetch(target, init);
  const out = new Headers(r.headers);
  out.delete('access-control-allow-origin');
  return new Response(r.body, { status: r.status, headers: out });
}
