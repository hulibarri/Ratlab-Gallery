// Shared delivery with duplicate prevention for Discord (Drop Watch) and the direct inventory signal (v3).
//
// Release identity (explicit, conservative: separate unless there is evidence of the same drop)
//  - Direct signals carry product IDs. A direct signal joins a release only if it shares a product ID with it,
//    or if the release so far has only Discord evidence (no IDs) and is within the correlation window.
//    Disjoint product batches are separate releases, however close in time.
//  - Discord LIVE carries no product IDs. It joins the most recent release within the correlation window;
//    otherwise it starts a release.
//
// Levels (validated; anything else is rejected and never sends)
//  - direct: 'available' sends; 'listed' is recorded only.   discord: 'live' sends; 'incoming' is recorded only.
//
// Delivery
//  - Signals are processed one at a time (serialized), so concurrent direct + Discord signals cannot both send.
//  - A release is delivered only when send() returns exactly true or an object with ok === true. Anything else,
//    including undefined or a throw, leaves it undelivered, and the next matching signal retries.
//
// Lifecycle (v4)
//  - A release is open while it keeps getting matching signals; it closes after releaseIdleMs (default 2 h) without one.
//    Closed releases are never matched again, so a product that comes back days later starts a new release.
//  - A direct 'unavailable' signal (product sold out or removed) takes those IDs out of open releases immediately, so a
//    restock even an hour later is a new release.
//  - send() is bounded by sendTimeoutMs (default 10 s). A timeout counts as not delivered and frees the queue. Each send
//    carries idempotencyKey = releaseId, so if a timed-out push lands late, the delivery layer (Drop Watch's
//    transactional outbox) drops the retry instead of showing it twice.
//  - In production this sits inside the Drop Watch Durable Object and records sends through its existing
//    transactional outbox; this prototype keeps state in memory.
const SENDING = { direct: new Set(['available']), discord: new Set(['live']) };
const RECORD_ONLY = { direct: new Set(['listed']), discord: new Set(['incoming']) };
const withTimeout = (p, ms) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`send timed out after ${ms} ms`)), ms); })]).finally(() => clearTimeout(t)); };

export class AlertMerger {
  constructor({ send, now = () => Date.now(), correlateMs = 10 * 60e3, releaseIdleMs = 2 * 3600e3, sendTimeoutMs = 10e3 }) {
    Object.assign(this, { send, now, correlateMs, releaseIdleMs, sendTimeoutMs }); this.releases = []; this.log = []; this.queue = Promise.resolve();
  }
  signal(sig) {                                            // serialize all signals
    const run = this.queue.then(() => this._signal(sig));
    this.queue = run.catch(() => {});
    return run;
  }
  _open(t) { return this.releases.filter(r => t - r.lastAt <= this.releaseIdleMs); }
  _match(sig, t) {
    const live = this._open(t);
    const open = live.filter(r => t - r.firstAt <= this.correlateMs);
    if (sig.source === 'direct') {
      const shared = live.find(r => sig.productIds.some(id => r.productIds.has(id)));
      if (shared) return shared;
      return open.filter(r => !r.directSeen).at(-1) || null;   // Discord-only release in the window
    }
    return open.at(-1) || null;
  }
  async _signal(sig) {
    const t = sig.at ?? this.now();
    const src = sig.source, lvl = sig.level;
    if (!(src in SENDING)) return this._reject(sig, t, 'unknown source');
    if (RECORD_ONLY[src].has(lvl)) { this.log.push({ source: src, level: lvl, at: t, sent: false, recordOnly: true }); return { sent: false, recordOnly: true }; }
    if (src === 'direct' && lvl === 'unavailable') {
      if (!(Array.isArray(sig.productIds) && sig.productIds.length)) return this._reject(sig, t, 'direct signal without product IDs');
      for (const r of this._open(t)) for (const id of sig.productIds) r.productIds.delete(id);
      this.log.push({ source: src, level: lvl, at: t, sent: false, recordOnly: true, closedIds: sig.productIds });
      return { sent: false, recordOnly: true };
    }
    if (!SENDING[src].has(lvl)) return this._reject(sig, t, `invalid level for ${src}: ${lvl}`);
    if (src === 'direct' && !(Array.isArray(sig.productIds) && sig.productIds.length)) return this._reject(sig, t, 'direct signal without product IDs');

    let rel = this._match(sig, t);
    if (!rel) {
      rel = { id: `rel-${t}-${this.releases.length}`, firstAt: t, lastAt: t, firstSource: src, delivered: false, attempts: 0, sources: {}, productIds: new Set() };
      this.releases.push(rel);
    }
    rel.lastAt = t;
    if (src === 'direct') rel.directSeen = true;
    if (!(src in rel.sources)) rel.sources[src] = t;
    for (const id of sig.productIds || []) rel.productIds.add(id);
    if (rel.delivered) {
      this.log.push({ releaseId: rel.id, source: src, at: t, sent: false, lagMs: t - rel.firstAt });
      return { sent: false, releaseId: rel.id, duplicateOf: rel.deliveredBy, lagMs: t - rel.firstAt };
    }
    rel.attempts++;
    let res, ok = false;
    try { res = await withTimeout(Promise.resolve().then(() => this.send({ level: 'live', releaseId: rel.id, idempotencyKey: rel.id, source: src, productIds: [...rel.productIds] })), this.sendTimeoutMs); ok = res === true || (res !== null && typeof res === 'object' && res.ok === true); }
    catch (e) { res = String(e); }
    if (ok) { rel.delivered = true; rel.deliveredBy = src; rel.deliveredAt = t; }
    this.log.push({ releaseId: rel.id, source: src, at: t, sent: ok, attempt: rel.attempts });
    return { sent: ok, releaseId: rel.id, attempt: rel.attempts };
  }
  _reject(sig, t, why) { this.log.push({ source: sig.source, level: sig.level, at: t, sent: false, rejected: why }); return { sent: false, rejected: why }; }
}
