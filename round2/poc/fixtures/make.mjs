// SYNTHETIC fixtures. Built from the documented page structure (product slug links + addtocartplp?productId=N links,
// "Showing N results"). Not copies of scottycameron.com pages: those could not be fetched from the cloud (Akamai 403).
export function catalogPage(items) {
  const tiles = items.map(([id, slug, name, price]) => `
  <div class="product-tile"><a href="/store/${slug}" title="${name}"><h3>${name}</h3></a><span class="price">$${price}</span>
  <a class="btn" href="https://www.scottycameron.com/store/scottyproduct/addtocartplp/?productId=${id}">Add To Cart</a></div>`).join('');
  return `<!doctype html><html><body><h1>Accessories</h1><p>Showing ${items.length} results</p>${tiles}</body></html>`;
}
export const BEFORE = [[23143, 'cookie-cutter-scotty-dog-ornament-scotty-blue', 'Cookie Cutter Scotty Dog Ornament', '55.00'],
  [23067, 'scotty-surfs-yeti-rambler-water-bottle-royal-blue', 'Scotty Surfs Yeti Rambler Water Bottle', '50.00'],
  [22457, 'scotty-dog-bottle-opener', 'Scotty Dog Bottle Opener', '75.00']];
export const DROP = [[23301, 'holiday-2026-headcover', 'Holiday 2026 Headcover (synthetic)', '95.00'],
  [23302, 'holiday-2026-towel', 'Holiday 2026 Towel (synthetic)', '40.00']];
export const ACCESS_DENIED = '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don\'t have permission to access "http://www.scottycameron.com/store/accessories/" on this server.<P>Reference #18.0.0.0</BODY></HTML>';
