import assert from 'node:assert/strict';
import { parseCatalog, blockSignal } from './parse.mjs';
const html = `<p>Showing 2 results</p><a href="/store/cookie-cutter-ornament" title="Cookie">x</a> $55.00 <a href="https://www.scottycameron.com/store/scottyproduct/addtocartplp/?productId=23143">Add To Cart</a>
<a href="/store/blanket-blue">b</a> $175.00 <a href="/store/scottyproduct/addtocartplp/?productId=21771">Add  To Cart</a><a href="/store/user/login/">x</a><a href="/store/accessories/">x</a>`;
const c = parseCatalog(html);
assert.deepEqual(c.productIds, ['21771', '23143']); assert.equal(c.showing, 2); assert.deepEqual(c.slugs, ['cookie-cutter-ornament', 'blanket-blue']); assert.equal(c.words['Add To Cart'], 2);
assert.deepEqual(blockSignal(403, '<h1>Access Denied</h1>'), ['status 403', 'access-denied page']);
assert.deepEqual(blockSignal(200, '<title>Just a moment...</title>'), ['challenge page']);
assert.deepEqual(blockSignal(200, 'fine'), []);
console.log('parse tests ok');
import { diffCatalog } from './parse.mjs';
assert.deepEqual(diffCatalog({ productIds: ['1', '2'] }, { productIds: ['1', '2', '3'] }), { added: ['3'], removed: [], countBefore: 2, countAfter: 3 });
assert.equal(diffCatalog({ productIds: ['1'] }, { productIds: ['1'] }), null);
assert.equal(diffCatalog({ productIds: ['1'] }, { productIds: [] }), null, 'empty or blocked page is not a sell-out');
assert.deepEqual(diffCatalog({ productIds: ['1', '2'] }, { productIds: ['2'] }).removed, ['1']);
console.log('diff tests ok');
