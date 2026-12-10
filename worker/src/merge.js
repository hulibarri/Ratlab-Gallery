// Combined detection (Dec 2026): Discord Drop Watch + the direct scottycameron.com inventory monitor feed ONE notifier.
// Ported from the inventory thread's merger v4 (round2/poc/alert-merge.mjs) into a pure state function that the Durable
// Object runs inside its storage transaction (so signals are serialized and the decision commits atomically with the
// outbox item). Engine A is unchanged: it still decides Discord episodes; this layer only decides whether an alert that
// another source already delivered for the same release is a duplicate.
//
// Rules
//  - Whichever source reliably confirms a release first triggers the notification: Discord 'live' (engine A) or
//    direct 'available' (product in stock). Discord 'incoming' and direct 'listed' are recorded only (they can wake the
//    browser monitor; they never notify).
//  - Same release across sources (time window): a direct signal joins an open release that has no direct evidence yet,
//    started within correlateMs; a Discord LIVE joins an open release that has no Discord evidence yet, started within
//    correlateMs. Discord-vs-Discord stays engine A's decision (a new engine A LIVE is always its own release), and
//    direct-vs-direct is by product id (shared id = same release, disjoint ids = separate releases).
//  - Lifecycle: a release closes after releaseIdleMs without a matching signal; a direct 'unavailable' removes those
//    product ids from open releases at once, so a restock (even 10 minutes later) is a new release and notifies again.
//  - Every release records which source saw it first and the gap to the other source.
export const MERGE_DEFAULTS = { correlateMs: 10 * 60e3, releaseIdleMs: 2 * 3600e3, keepReleases: 60, keepLog: 300 };
const SENDS = { direct: new Set(['available']), discord: new Set(['live']) };
const RECORD = { direct: new Set(['listed', 'discovered']), discord: new Set(['incoming']) };   // discovered: product discovery (products.js), never a release

export function emptyMerge() { return { releases: [], log: [], seq: 0 }; }

// sig: { source, level, at, productIds?, eid? (Discord event id), episode? }
// returns { state, result } where result.notify === true means: enqueue ONE alert for result.releaseId.
export function mergeSignal(state0, sig, now, opt = {}) {
  const o = { ...MERGE_DEFAULTS, ...opt };
  const st = { releases: (state0 && state0.releases || []).map(r => ({ ...r, productIds: [...(r.productIds || [])], sources: { ...(r.sources || {}) } })),
    log: (state0 && state0.log || []).slice(), seq: (state0 && state0.seq) || 0 };
  const t = Number.isFinite(sig.at) ? sig.at : now, src = sig.source, lvl = sig.level;
  const ids = Array.isArray(sig.productIds) ? sig.productIds.map(String).filter(Boolean) : [];
  const done = (result, entry) => { st.log.unshift({ at: now, t, source: src, level: lvl, ...entry }); st.log = st.log.slice(0, o.keepLog); st.releases = st.releases.slice(-o.keepReleases); return { state: st, result }; };
  if (!(src in SENDS)) return done({ notify: false, rejected: 'unknown source' }, { rejected: 'unknown source' });
  const open = st.releases.filter(r => !r.closed && t - r.lastAt <= o.releaseIdleMs);
  for (const r of st.releases) if (!r.closed && t - r.lastAt > o.releaseIdleMs) r.closed = true;
  if (RECORD[src].has(lvl)) return done({ notify: false, recordOnly: true }, { recordOnly: true, eid: sig.eid || null });
  if (src === 'direct' && lvl === 'unavailable') {
    if (!ids.length) return done({ notify: false, rejected: 'direct signal without product IDs' }, { rejected: 'no product ids' });
    for (const r of open) r.productIds = r.productIds.filter(id => !ids.includes(id));
    return done({ notify: false, recordOnly: true, cleared: ids }, { recordOnly: true, cleared: ids });
  }
  if (!SENDS[src].has(lvl)) return done({ notify: false, rejected: `invalid level for ${src}: ${lvl}` }, { rejected: 'invalid level' });
  if (src === 'direct' && !ids.length) return done({ notify: false, rejected: 'direct signal without product IDs' }, { rejected: 'no product ids' });
  // A change found on a monitor session's FIRST read may be hours old: owner-only notice, never a release, never first source.
  if (src === 'direct' && sig.atStart) return done({ notify: true, ownerOnly: true, atStart: true, releaseId: `start-${t}-${++st.seq}` }, { atStart: true, ownerOnly: true, productIds: ids });

  let rel = null;
  if (src === 'direct') {
    rel = open.find(r => r.productIds.some(id => ids.includes(id)))
      || open.filter(r => r.sources.direct == null && t - r.firstAt <= o.correlateMs && t >= r.firstAt - o.correlateMs).at(-1) || null;
  } else {
    const win = open.filter(r => Math.abs(t - r.firstAt) <= o.correlateMs);
    rel = open.find(r => (sig.eid && (r.eids || []).includes(sig.eid)) || (sig.episode && (r.episodes || []).includes(sig.episode)))   // same engine A event/episode
      || (sig.eid || sig.episode ? win.filter(r => r.sources.discord == null).at(-1)       // engine A says new episode: join only a release Discord has not seen
                                 : win.at(-1)) || null;                             // no engine identity (adapter/prototype): most recent in the window
  }
  if (!rel) {
    rel = { id: `rel-${t}-${++st.seq}`, firstAt: t, lastAt: t, firstSource: src, sources: {}, productIds: [], eids: [], delivered: false };
    st.releases.push(rel);
  }
  rel.lastAt = Math.max(rel.lastAt, t);
  if (t < rel.firstAt) { rel.firstAt = t; rel.firstSource = src; }       // a later-arriving signal that was observed earlier
  if (!(src in rel.sources)) rel.sources[src] = t;
  for (const id of ids) if (!rel.productIds.includes(id)) rel.productIds.push(id);
  if (sig.eid && !(rel.eids || []).includes(sig.eid)) rel.eids = [...(rel.eids || []), sig.eid];
  if (sig.episode && !(rel.episodes || []).includes(sig.episode)) rel.episodes = [...(rel.episodes || []), sig.episode];
  if (rel.sources.discord != null && rel.sources.direct != null) {
    rel.gapMs = Math.abs(rel.sources.discord - rel.sources.direct);
    rel.firstSource = rel.sources.direct <= rel.sources.discord ? 'direct' : 'discord';
  }
  if (rel.delivered) return done({ notify: false, releaseId: rel.id, duplicateOf: rel.deliveredBy, lagMs: t - rel.deliveredAtSignal }, { releaseId: rel.id, duplicateOf: rel.deliveredBy, lagMs: t - rel.deliveredAtSignal });
  rel.attempts = (rel.attempts || 0) + 1;
  rel.delivered = true; rel.deliveredBy = src; rel.deliveredAt = now; rel.deliveredAtSignal = t;
  return done({ notify: true, releaseId: rel.id, attempt: rel.attempts }, { releaseId: rel.id, notify: true, attempt: rel.attempts });
}

// Report rows: which source saw each release first, and by how much.
export function mergeReport(state) {
  return ((state && state.releases) || []).slice().reverse().map(r => ({ releaseId: r.id, firstSource: r.firstSource, deliveredBy: r.deliveredBy || null,
    discordAt: r.sources.discord ?? null, directAt: r.sources.direct ?? null, gapMs: r.gapMs ?? null, productIds: r.productIds, closed: !!r.closed }));
}

// Delivery failed after a notify decision: the release stays open for the next matching signal to retry.
export function markUndelivered(state, releaseId) {
  const r = (state.releases || []).find(x => x.id === releaseId); if (r) { r.delivered = false; delete r.deliveredBy; delete r.deliveredAt; delete r.deliveredAtSignal; }
  return state;
}

// The inventory thread's AlertMerger API over the same rules, so its merger tests run unchanged against this code.
// In the Durable Object the "send" is the transactional outbox enqueue; here it is any function, bounded by sendTimeoutMs.
export class AlertMerger {
  constructor({ send, now = () => Date.now(), correlateMs = MERGE_DEFAULTS.correlateMs, releaseIdleMs = MERGE_DEFAULTS.releaseIdleMs, sendTimeoutMs = 10e3 }) {
    Object.assign(this, { send, now, opt: { correlateMs, releaseIdleMs }, sendTimeoutMs }); this.state = emptyMerge(); this.queue = Promise.resolve();
  }
  get log() { return this.state.log; }
  signal(sig) { const run = this.queue.then(() => this._signal(sig)); this.queue = run.catch(() => {}); return run; }
  async _signal(sig) {
    const { state, result } = mergeSignal(this.state, sig, this.now(), this.opt); this.state = state;
    if (!result.notify) return { sent: false, ...result };
    let ok = false, t;
    try {
      const res = await Promise.race([Promise.resolve().then(() => this.send({ level: 'live', releaseId: result.releaseId, idempotencyKey: result.releaseId, source: sig.source,
        productIds: ((state.releases.find(r => r.id === result.releaseId) || {}).productIds) || [] })), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('send timed out')), this.sendTimeoutMs); })]);
      ok = res === true || (res !== null && typeof res === 'object' && res.ok === true);
    } catch (_) { ok = false; } finally { clearTimeout(t); }
    if (!ok) markUndelivered(this.state, result.releaseId);
    return { sent: ok, releaseId: result.releaseId, attempt: result.attempt };
  }
}
