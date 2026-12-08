// Shared delivery with duplicate prevention for two independent signals: Discord (Drop Watch) and the direct
// inventory signal. One LIVE alert per release, whichever source sees it first; the other source is recorded
// for the speed comparison but never sends a second push. Mirrors Drop Watch's "one LIVE per release" rule.
export class AlertMerger {
  constructor({ send, now = () => Date.now(), releaseGapMs = 3 * 3600e3 }) {
    Object.assign(this, { send, now, releaseGapMs }); this.release = null; this.log = [];
  }
  // signal: { source: 'discord'|'direct', at, detail }
  async signal(sig) {
    const t = sig.at ?? this.now();
    const same = this.release && t - this.release.lastAt < this.releaseGapMs;
    if (!same) {
      this.release = { id: `rel-${t}`, firstSource: sig.source, firstAt: t, lastAt: t, sources: { [sig.source]: t } };
      const res = await this.send({ level: 'live', releaseId: this.release.id, source: sig.source, detail: sig.detail });
      this.log.push({ releaseId: this.release.id, source: sig.source, at: t, sent: true, res });
      return { sent: true, releaseId: this.release.id };
    }
    this.release.lastAt = t;
    if (!(sig.source in this.release.sources)) this.release.sources[sig.source] = t;
    this.log.push({ releaseId: this.release.id, source: sig.source, at: t, sent: false, lagMs: t - this.release.firstAt });
    return { sent: false, releaseId: this.release.id, duplicateOf: this.release.firstSource, lagMs: t - this.release.firstAt };
  }
}
