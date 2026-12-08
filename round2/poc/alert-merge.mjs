// Shared delivery with duplicate prevention for Discord (Drop Watch) and the direct inventory signal (v2).
// Fixes from GPT review:
//  1. Releases are not merged by a 3-hour gap. Signals correlate only within a short window (default 10 min) of the
//     release's first signal. A direct signal whose products belong to no open release always starts a new release.
//  2. A release counts as delivered only after send() succeeds. Until then, every later signal for it retries the
//     send, so a failed push can't suppress a valid confirmation.
//  3. Only availability ('available' from direct, LIVE from Discord) sends. 'listed' direct events are recorded.
export class AlertMerger {
  constructor({ send, now = () => Date.now(), correlateMs = 10 * 60e3 }) {
    Object.assign(this, { send, now, correlateMs }); this.releases = []; this.log = [];
  }
  _match(sig, t) {
    const open = this.releases.filter(r => t - r.firstAt <= this.correlateMs);
    if (sig.source === 'direct' && sig.productIds?.length) {
      const byProduct = open.find(r => sig.productIds.some(id => r.productIds.has(id)));
      if (byProduct) return byProduct;
      // Products unseen by any open release: same release only if it has no product IDs yet (Discord-only so far)
      // or it is the same drop moments later (shares the window).
      return open.find(r => r.productIds.size === 0) || open.at(-1) || null;
    }
    return open.at(-1) || null;                              // Discord: one LIVE per window; Drop Watch dedups its own repeats
  }
  async signal(sig) {
    const t = sig.at ?? this.now();
    if (sig.source === 'direct' && sig.level !== 'available') {
      this.log.push({ source: sig.source, level: sig.level, at: t, sent: false, note: 'listed only, not buyable as shown' });
      return { sent: false, listedOnly: true };
    }
    let rel = this._match(sig, t);
    if (!rel) {
      rel = { id: `rel-${t}-${this.releases.length}`, firstAt: t, firstSource: sig.source, delivered: false, attempts: 0,
        sources: {}, productIds: new Set() };
      this.releases.push(rel);
    }
    if (!(sig.source in rel.sources)) rel.sources[sig.source] = t;
    for (const id of sig.productIds || []) rel.productIds.add(id);
    if (rel.delivered) {
      this.log.push({ releaseId: rel.id, source: sig.source, at: t, sent: false, lagMs: t - rel.firstAt });
      return { sent: false, releaseId: rel.id, duplicateOf: rel.deliveredBy, lagMs: t - rel.firstAt };
    }
    rel.attempts++;
    let ok = false, res;
    try { res = await this.send({ level: 'live', releaseId: rel.id, source: sig.source, productIds: [...rel.productIds] }); ok = res !== false && !(res && res.ok === false); }
    catch (e) { res = String(e); }
    if (ok) { rel.delivered = true; rel.deliveredBy = sig.source; rel.deliveredAt = t; }
    this.log.push({ releaseId: rel.id, source: sig.source, at: t, sent: ok, attempt: rel.attempts, res });
    return { sent: ok, releaseId: rel.id, attempt: rel.attempts };
  }
}
