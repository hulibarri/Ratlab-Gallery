// SYNTHETIC fixtures, built from the documented page structure (slug links, addtocartplp?productId=N controls,
// "Showing N results"). Not copies of scottycameron.com pages: no allowed method has fetched one yet.
// item: [id, slug, name, price, state] where state is 'available' | 'coming-soon' | 'sold-out' | 'disabled' | 'drawing'
const BUTTON = { available: 'Add To Cart', 'coming-soon': 'Coming Soon', 'sold-out': 'Sold Out', disabled: 'Add To Cart', drawing: 'Enter To Buy' };
export function catalogPage(items) {
  const tiles = items.map(([id, slug, name, price, state = 'available']) => `
  <div class="product-tile"><a href="/store/${slug}" title="${name}"><h3>${name}</h3></a><span class="price">$${price}</span>
  <a class="btn${state === 'disabled' ? ' disabled' : ''}" href="https://www.scottycameron.com/store/scottyproduct/addtocartplp/?productId=${id}">${BUTTON[state]}</a></div>`).join('');
  return `<!doctype html><html><body><h1>Accessories</h1><p>Showing ${items.length} results</p>${tiles}</body></html>`;
}
export const BEFORE = [[23143, 'cookie-cutter-scotty-dog-ornament-scotty-blue', 'Cookie Cutter Scotty Dog Ornament', '55.00'],
  [23067, 'scotty-surfs-yeti-rambler-water-bottle-royal-blue', 'Scotty Surfs Yeti Rambler Water Bottle', '50.00'],
  [22457, 'scotty-dog-bottle-opener', 'Scotty Dog Bottle Opener', '75.00']];
export const DROP = [[23301, 'holiday-2026-headcover', 'Holiday 2026 Headcover (synthetic)', '95.00'],
  [23302, 'holiday-2026-towel', 'Holiday 2026 Towel (synthetic)', '40.00']];
export const withState = (items, state) => items.map(([a, b, c, d]) => [a, b, c, d, state]);
export const ACCESS_DENIED = '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don\'t have permission to access "http://www.scottycameron.com/store/accessories/" on this server.<P>Reference #18.0.0.0</BODY></HTML>';
