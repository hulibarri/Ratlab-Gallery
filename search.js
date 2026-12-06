/* RatLab Gallery search (RLSearch)
 * A small collector-aware search engine. It runs in the browser and in Node (for tests).
 * - Indexes only the public data it is given: archive, sightings, releases, featured, guides.
 * - Collector vocabulary: model codes (009 vs 009M, Newport vs Newport 2), abbreviations (NP2, TNP, CT, GSS, TT),
 *   handedness (LH, lefty, left handed), lengths (34.5 inch), finishes and materials.
 * - Structured filters parsed from the query: price ranges, dates and date ranges, handedness, sort words.
 * - Ranking: exact term > alias > prefix > controlled fuzzy (typos), field weights, phrase and title bonuses.
 */
(function (root) {
  'use strict';

  // ---------- Text normalisation ----------
  const STOP = new Set('a an the with w of and for to is at by on or its it as from this that'.split(' '));
  const SOFT = new Set(('putter putters scotty cameron scottycameron sc how do does did can i my what whats why when where which who ' +
    'next upcoming coming soon explain explained meaning mean means difference between vs versus guide guides tips about info ' +
    'release releases released schedule calendar dates date').split(' '));   // never required to match
  // Words that reveal what kind of answer is wanted
  const INTENT_GUIDE = new Set('how what whats why explain explained meaning mean means difference vs versus guide guides tips rules eat food drink drinks restaurant restaurants dinner lunch breakfast coffee'.split(' '));
  const INTENT_RELEASE = new Set('when next upcoming coming soon release releases released schedule calendar'.split(' '));
  const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const MON3 = MONTHS.map(m => m.slice(0, 3));
  const MERGE_BASE = 'newport|timeless|squareback|fastback|flowback|concept|catalina|laguna|monterey|futura|delmar|napa|sonoma|mizzen';

  function prep(text) {
    let s = String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
    s = s.replace(/[‘’']/g, '').replace(/[“”]/g, '"').replace(/[–—]/g, '-');
    s = s.replace(/\bw\/\s*/g, ' with ');
    s = s.replace(/(\d{2}(?:\.\d)?)\s*-?\s*(?:inches|inch|in\b|")/g, '$1in');                 // 34.5-In, 34.5 inch, 35"
    s = s.replace(/\bleft[\s-]*hand(?:ed|er)?\b|\blefty\b|\blefties\b|\blh\b/g, ' lefthanded ');
    s = s.replace(/\bright[\s-]*hand(?:ed|er)?\b|\brighty\b|\brh\b/g, ' righthanded ');
    s = s.replace(/\bcircle[\s-]*ts?\b|\bcircle-t\b|\bcts?\b/g, ' circlet ');
    s = s.replace(/\bgerman[\s-]*stainless(?:[\s-]*steel)?\b/g, ' gss ');
    s = s.replace(/\btour[\s-]*type\b|\btt\b/g, ' tourtype ');
    s = s.replace(/\bhead[\s-]*covers?\b|\bhcs?\b|\bcovers?\b/g, ' headcover ');
    s = s.replace(/\bplumb(?:ers?|ing)?[\s-]*necks?\b/g, ' plumberneck ').replace(/\bjet[\s-]*neck\b/g, ' jetneck ');
    s = s.replace(/\bmid[\s-]*mallet\b/g, ' midmallet ').replace(/\bgo[\s-]*lo\b/g, ' golo ');
    s = s.replace(/\bhand[\s-]*stamp(?:ed|ing|s)?\b/g, ' handstamped ');
    s = s.replace(/\bprotos?\b|\bprototypes\b/g, ' prototype ').replace(/\bblk\b/g, ' black ');
    s = s.replace(/\bdel\s+mar\b/g, ' delmar ');
    s = s.replace(/\bnewport\s+two\b/g, 'newport 2');
    s = s.replace(/\btn(\d(?:\.\d)?)\b/g, ' newport$1 ');          // TN2, TN2.5
    s = s.replace(/\bt?np(\d(?:\.\d)?)\b/g, ' newport$1 ');        // NP2, TNP2
    s = s.replace(/\bt?np\b/g, ' newport ');                        // NP, TNP
    s = s.replace(new RegExp('\\b(' + MERGE_BASE + ')\\s+(\\d(?:\\.\\d)?)(?=$|[^\\d.])', 'g'), '$1$2');   // Newport 2 -> newport2
    s = s.replace(/\b([a-z]{1,2})-(\d+(?:\.\d+)?)\b/g, '$1$2');    // T-11.5 -> t11.5, SB-2 -> sb2
    s = s.replace(/\+/g, ' plus ');
    return s;
  }
  function tokens(text, keepStop) {
    const out = [];
    for (let t of prep(text).split(/[^a-z0-9.]+/)) {
      t = t.replace(/^\.+|\.+$/g, '');
      if (!t || (!keepStop && STOP.has(t))) continue;
      out.push(t);
    }
    return out;
  }
  // Extra index-only aliases (weaker than the real token)
  function aliases(t) {
    const m = /^([tfx])(\d+(?:\.\d+)?)$/.exec(t);              // t11.5 also findable as 11.5
    return m ? [m[2]] : [];
  }

  // ---------- Bounded Damerau-Levenshtein ----------
  function editDist(a, b, max) {
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > max) return max + 1;
    let prev2 = null, prev = new Array(lb + 1), cur = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
      cur[0] = i; let rowMin = cur[0];
      for (let j = 1; j <= lb; j++) {
        const c = a[i - 1] === b[j - 1] ? 0 : 1;
        let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + c);
        if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
        cur[j] = v; if (v < rowMin) rowMin = v;
      }
      if (rowMin > max) return max + 1;
      prev2 = prev.slice(); const t = prev; prev = cur; cur = t;
    }
    return prev[lb];
  }

  // ---------- Query parsing: filters out of free text ----------
  const pad = n => String(n).padStart(2, '0');
  const iso = (y, m, d) => y + '-' + pad(m) + '-' + pad(d);
  const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  function money(s) {
    const t = String(s).replace(/[$,\s]/g, '');
    const v = parseFloat(t);
    return /k$/.test(t) ? v * 1000 : v;
  }
  const MONTH_RX = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
  const monthNum = w => MON3.indexOf(w.slice(0, 3)) + 1;

  function parseQuery(raw, now) {
    now = now || new Date();
    let s = ' ' + String(raw || '').toLowerCase().replace(/[–—]/g, '-') + ' ';
    const f = { price: null, date: null, monthDay: null, hand: null, sort: null, phrases: [], labels: [] };
    const cut = (rx, fn) => { s = s.replace(rx, (...m) => { const r = fn(m); return r === false ? m[0] : ' '; }); };
    // quoted phrases
    cut(/"([^"]+)"/g, m => { const t = tokens(m[1]); if (t.length) { f.phrases.push(t); f.labels.push('"' + m[1].trim() + '"'); } });
    // sort words
    cut(/\b(newest|latest|most recent|recent)\b/g, () => { f.sort = 'new'; f.labels.push('Newest first'); });
    cut(/\b(oldest)\b/g, () => { f.sort = 'old'; f.labels.push('Oldest first'); });
    cut(/\b(cheapest|lowest price|least expensive)\b/g, () => { f.sort = 'price-asc'; f.labels.push('Lowest price'); });
    cut(/\b(most expensive|priciest|highest price)\b/g, () => { f.sort = 'price-desc'; f.labels.push('Highest price'); });
    // dates
    const setRange = (a, b, label) => { f.date = { from: a, to: b }; f.labels.push(label); };
    cut(/\b(20\d\d)-(\d\d)-(\d\d)\b/g, m => setRange(iso(+m[1], +m[2], +m[3]), iso(+m[1], +m[2], +m[3]), m[0].trim()));
    cut(/\b(?:from\s+)?(20\d\d)\s*(?:-|to|through|thru|until)\s*(20\d\d)\b/g, m => setRange(m[1] + '-01-01', m[2] + '-12-31', m[1] + '–' + m[2]));
    cut(/\b(before|after|since)\s+(20\d\d)\b/g, m => m[1] === 'before' ? setRange('2000-01-01', (+m[2] - 1) + '-12-31', 'Before ' + m[2])
      : setRange((m[1] === 'after' ? +m[2] + 1 : +m[2]) + '-01-01', '2099-12-31', (m[1] === 'after' ? 'After ' : 'Since ') + m[2]));
    cut(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g, m => {
      const mo = +m[1], d = +m[2]; if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
      if (m[3]) { const y = m[3].length === 2 ? 2000 + +m[3] : +m[3]; setRange(iso(y, mo, d), iso(y, mo, d), m[0].trim()); }
      else { f.monthDay = { m: mo, d }; f.labels.push(MON3[mo - 1][0].toUpperCase() + MON3[mo - 1].slice(1) + ' ' + d); }
    });
    cut(new RegExp('\\b' + MONTH_RX + '\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(20\\d\\d))?\\b', 'g'), m => {
      const mo = monthNum(m[1]), d = +m[2]; if (d < 1 || d > 31) return false;
      const lab = MONTHS[mo - 1][0].toUpperCase() + MONTHS[mo - 1].slice(1, 3) + ' ' + d + (m[3] ? ', ' + m[3] : '');
      if (m[3]) setRange(iso(+m[3], mo, d), iso(+m[3], mo, d), lab); else { f.monthDay = { m: mo, d }; f.labels.push(lab); }
    });
    cut(new RegExp('\\b' + MONTH_RX + ',?\\s+(20\\d\\d)\\b', 'g'), m => { const mo = monthNum(m[1]), y = +m[2];
      setRange(iso(y, mo, 1), iso(y, mo, lastDay(y, mo)), MONTHS[mo - 1][0].toUpperCase() + MONTHS[mo - 1].slice(1) + ' ' + y); });
    cut(/\b(january|february|march|april|june|july|august|september|october|november|december)\b/g, m => { const mo = monthNum(m[1]);
      f.monthDay = { m: mo, d: null }; f.labels.push(m[1][0].toUpperCase() + m[1].slice(1)); });
    const Y = now.getFullYear(), M = now.getMonth() + 1;
    cut(/\b(this|last|past)\s+(year|month|week)\b/g, m => {
      if (m[2] === 'year') { const y = m[1] === 'this' ? Y : Y - 1; return setRange(y + '-01-01', y + '-12-31', (m[1] === 'this' ? 'This year' : 'Last year')); }
      if (m[2] === 'month') { let y = Y, mo = M; if (m[1] !== 'this') { mo--; if (!mo) { mo = 12; y--; } } return setRange(iso(y, mo, 1), iso(y, mo, lastDay(y, mo)), m[1] === 'this' ? 'This month' : 'Last month'); }
      const to = new Date(now), from = new Date(now.getTime() - 7 * 86400000);
      setRange(iso(from.getFullYear(), from.getMonth() + 1, from.getDate()), iso(to.getFullYear(), to.getMonth() + 1, to.getDate()), 'Past week');
    });
    cut(/(?:^|\s)(20[12]\d)(?=\s)/g, m => setRange(m[1] + '-01-01', m[1] + '-12-31', m[1]));
    // prices (need $ / k / a comparison word so model numbers stay text)
    const P = '\\$?\\s*(\\d[\\d,]*(?:\\.\\d+)?k?)';
    const setPrice = (min, max, label) => { f.price = { min, max }; f.labels.push(label); };
    const fmt = v => '$' + Math.round(v).toLocaleString('en-US');
    cut(new RegExp('\\bbetween\\s+' + P + '\\s+and\\s+' + P, 'g'), m => { const a = money(m[1]), b = money(m[2]); setPrice(Math.min(a, b), Math.max(a, b), fmt(Math.min(a, b)) + '–' + fmt(Math.max(a, b))); });
    cut(/(\$\s*\d[\d,]*(?:\.\d+)?k?|\d[\d,]*(?:\.\d+)?k)\s*(?:-|to)\s*\$?\s*(\d[\d,]*(?:\.\d+)?k?)/g, m => { const a = money(m[1]), b = money(m[2]); setPrice(Math.min(a, b), Math.max(a, b), fmt(Math.min(a, b)) + '–' + fmt(Math.max(a, b))); });
    cut(new RegExp('(?:\\b(?:under|below|less than|cheaper than|max|up to)\\s*|<=?\\s*)' + P, 'g'), m => { const v = money(m[1]); if (v < 50) return false; setPrice(0, v - 0.01, 'Under ' + fmt(v)); });
    cut(new RegExp('(?:\\b(?:over|above|more than|greater than|min|at least)\\s*|>=?\\s*)' + P, 'g'), m => { const v = money(m[1]); if (v < 50) return false; setPrice(v + 0.01, 1e9, 'Over ' + fmt(v)); });
    cut(/(\$\s*\d[\d,]*(?:\.\d+)?k?|\b\d[\d,]*(?:\.\d+)?k\b)/g, m => { const v = money(m[1]); setPrice(v, v, fmt(v)); });
    // exclusions: "-welded", "without welded", "excluding gss"
    f.exclude = [];
    cut(/(?:^|\s)-([a-z][\w.+]*)/g, m => { const t = tokens(m[1]); if (!t.length) return false; f.exclude.push(...t); f.labels.push('Excluding ' + m[1]); });
    cut(/\b(?:without|excluding|except|minus)\s+([a-z][\w.+-]*)/g, m => { const t = tokens(m[1]); if (!t.length) return false; f.exclude.push(...t); f.labels.push('Excluding ' + m[1]); });
    // handedness
    const toks = tokens(s);
    const terms = [];
    for (const t of toks) {
      if (t === 'lefthanded') { if (f.hand !== 'left') { f.hand = 'left'; f.labels.push('Left-handed'); } continue; }
      if (t === 'righthanded') { if (f.hand !== 'right') { f.hand = 'right'; f.labels.push('Right-handed'); } continue; }
      terms.push(t);
    }
    // was the last character a space? (then the last term is complete, not being typed)
    const typing = /[^\s"]$/.test(String(raw || ''));
    const words = tokens(raw, true);
    const intent = words.some(w => INTENT_GUIDE.has(w)) ? 'guide' : words.some(w => INTENT_RELEASE.has(w)) ? 'release' : null;
    return { terms, filters: f, typing, intent, hasFilter: !!(f.price || f.date || f.monthDay || f.hand || f.phrases.length || f.exclude.length) };
  }

  // ---------- Index ----------
  // Build is split into steps so a browser can spread it over several frames (Engine.build) instead of
  // blocking the phone for one long task. new Engine(docs) still builds everything at once.
  function Engine(docs, deferred) {
    this.t0 = now();
    this.docs = docs;
    this.post = new Map();         // term -> Map(docIdx -> weight)
    this.sug = new Map();          // autocomplete phrase -> counts
    this.done = 0;
    if (!deferred) { this.indexSome(docs.length); this.finish(); }
  }
  Engine.prototype.indexSome = function (n) {
    const post = this.post, docs = this.docs, sug = this.sug, end = Math.min(docs.length, this.done + n);
    const add = (t, i, w) => { let m = post.get(t); if (!m) post.set(t, m = new Map()); const o = m.get(i) || 0; m.set(i, Math.max(o, w) + (o ? 0.15 * Math.min(o, w) : 0)); };   // repeated hits add a little
    for (let i = this.done; i < end; i++) {
      const d = docs[i];
      d.seqs = [];
      d.titleToks = tokens(d.title);
      for (const fld of d.fields) {
        const seq = tokens(fld.text);
        d.seqs.push(seq);
        for (const t of seq) { add(t, i, fld.w); for (const a of aliases(t)) add(a, i, fld.w * 0.55); }
      }
      // autocomplete phrases: 1-4 word openings and model phrases from titles
      if (d.type === 'guide' && d.level !== 'guide') continue;
      const words = d.title.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+-\s+.*$/, '').split(/\s+/).filter(Boolean);
      for (let a = 0; a < words.length; a++) for (let b = a + 1; b <= Math.min(words.length, a + 4); b++) {
        const text = words.slice(a, b).join(' ').replace(/[,.:;]+$/, '');
        if (text.length < 2 || /^(with|w\/|and|-)/i.test(text) || /\s(with|w\/|and|-)$/i.test(text)) continue;
        const key = tokens(text).join(' ');
        if (!key) continue;
        const e = sug.get(key) || { text, n: 0, start: 0 };
        e.n++; if (a === 0) e.start++;
        sug.set(key, e);
      }
    }
    this.done = end;
    return end >= docs.length;
  };
  // Time-sliced build: indexes for ~sliceMs, yields to the page, repeats. Resolves with the finished engine.
  Engine.build = function (docs, opts) {
    opts = opts || {};
    const slice = opts.sliceMs || 8, yieldFn = opts.yieldFn || (fn => setTimeout(fn, 0));
    const e = new Engine(docs, true);
    let tasks = 0, longest = 0;
    return new Promise(resolve => {
      const step = () => {
        const t = now(); tasks++;
        let finished = false;
        while (!finished && now() - t < slice) finished = e.indexSome(16);
        if (finished) e.finish();
        longest = Math.max(longest, now() - t);
        if (finished) { e.slices = tasks; e.longestSliceMs = longest; resolve(e); } else yieldFn(step);
      };
      yieldFn(step);
    });
  };
  Engine.prototype.finish = function () {
    const post = this.post, docs = this.docs;
    this.vocab = [...post.keys()].sort();
    this.df = t => (post.get(t) || { size: 0 }).size;
    this.N = docs.length;
    const sug = this.sug;
    this.suggest = [...sug.entries()].map(([key, e]) => ({ key, text: e.text, n: e.n, start: e.start })).filter(e => e.n >= 2 || e.start >= 1);
    // filter and terminology suggestions (these words never appear as plain title words)
    [['Left-handed', 'lefthanded'], ['Circle T', 'circlet'], ['GSS insert', 'gss insert'], ['Under $3,000', 'under 3000'], ['Under $2,500', 'under 2500'],
     ['Over $4,000', 'over 4000'], ['Newest', 'newest'], ['2026', '2026'], ['2025', '2025'], ['2024', '2024'], ['2023', '2023'], ['Tour Type', 'tourtype']]
      .forEach(([text, key]) => this.suggest.push({ key, text, n: 50, start: 50, special: true }));
    this.buildMs = now() - this.t0;
  };
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  Engine.prototype.lowerBound = function (p) { let lo = 0, hi = this.vocab.length; while (lo < hi) { const m = (lo + hi) >> 1; if (this.vocab[m] < p) lo = m + 1; else hi = m; } return lo; };

  // Expand one query term into weighted index terms
  Engine.prototype.expand = function (t, isLast, typing) {
    const out = new Map(); const exact = this.post.has(t); const hasDigit = /\d/.test(t);
    if (exact) out.set(t, { f: 1, kind: 'exact' });
    // prefix: for the term being typed, or for unknown terms of 3+ letters
    if ((isLast && typing && t.length >= 2) || (!exact && t.length >= 3)) {
      if (!(exact && hasDigit)) {          // a complete model code (009, 11.5, t11) never widens to another code (009M, 11.5…)
        for (let i = this.lowerBound(t); i < this.vocab.length && this.vocab[i].startsWith(t); i++) {
          const v = this.vocab[i]; if (v === t) continue;
          const f = exact ? 0.25 : 0.72 * Math.sqrt(t.length / v.length);
          if (!out.has(v)) out.set(v, { f, kind: 'prefix' });
        }
      }
    }
    // model variants: a family word also finds its numbered versions (flowback -> flowback5.5), ranked well below exact
    if (exact && !hasDigit) this.variants(t, 0.25, out);
    // controlled fuzzy: only for unknown words (no digits, 4+ letters) with no prefix hits
    if (!exact && !hasDigit && t.length >= 4 && out.size === 0) {
      const max = t.length >= 8 ? 2 : 1;
      for (const v of this.vocab) {
        if (/\d/.test(v) || Math.abs(v.length - t.length) > max) continue;
        const d = editDist(t, v, max);
        if (d <= max) { const f = d === 1 ? 0.5 : 0.34; const o = out.get(v); if (!o || o.f < f) out.set(v, { f, kind: 'fuzzy', d }); }
      }
      // keep only the closest / most common candidates
      const best = [...out.entries()].sort((a, b) => (a[1].d - b[1].d) || (this.df(b[0]) - this.df(a[0]))).slice(0, 4);
      out.clear(); best.forEach(([k, v]) => out.set(k, v));
      for (const [k, v] of best) this.variants(k, v.f * 0.6, out, 'fuzzy');
    }
    return out;
  };
  Engine.prototype.variants = function (t, f, out, kind) {
    for (let i = this.lowerBound(t); i < this.vocab.length && this.vocab[i].startsWith(t); i++) {
      const v = this.vocab[i];
      if (v !== t && /^\d/.test(v.slice(t.length)) && !out.has(v)) out.set(v, { f, kind: kind || 'variant' });
    }
  };

  function phraseIn(seq, ph) {
    outer: for (let i = 0; i + ph.length <= seq.length; i++) { for (let j = 0; j < ph.length; j++) if (seq[i + j] !== ph[j]) continue outer; return true; }
    return false;
  }
  function inDate(d, f) {
    if (!d.dates || !d.dates.length) return false;
    return d.dates.some(x => {
      if (f.date && (x < f.date.from || x > f.date.to)) return false;
      if (f.monthDay) { const m = +x.slice(5, 7), dd = +x.slice(8, 10); if (m !== f.monthDay.m || (f.monthDay.d && dd !== f.monthDay.d)) return false; }
      return true;
    });
  }

  Engine.prototype.search = function (raw, opts) {
    opts = opts || {};
    const t0 = now();
    const q = parseQuery(raw, opts.now);
    const f = q.filters;
    const groups = []; const corrections = {};
    q.terms.forEach((t, k) => {
      const ex = this.expand(t, k === q.terms.length - 1, q.typing);
      const soft = SOFT.has(t);
      groups.push({ t, ex, soft });
      if (ex.size && ![...ex.values()].some(v => v.kind !== 'fuzzy')) corrections[t] = [...ex.keys()][0];
    });
    const types = opts.types ? new Set(opts.types) : null;
    const pass = d => {
      if (types && !types.has(d.type)) return false;
      if (f.hand === 'left' && !d.lh) return false;
      if (f.hand === 'right' && (d.lh || d.type !== 'putter')) return false;
      if (f.price && (d.price == null || d.price < f.price.min || d.price > f.price.max)) return false;
      if ((f.date || f.monthDay) && !inDate(d, f)) return false;
      for (const ph of f.phrases) if (!d.seqs.some(s => phraseIn(s, ph))) return false;
      for (const x of f.exclude) if (d.titleToks.includes(x)) return false;     // exclusions apply to the name
      return true;
    };
    const required = groups.filter(g => !g.soft);
    const scores = new Map(); const matched = new Map();
    const idf = t => Math.log(1 + this.N / Math.max(1, this.df(t)));
    // score every doc touched by a term
    groups.forEach((g, gi) => {
      // rare expansions (newport3, a one-off typo match) may not outweigh the word that was meant
      let lead = null; for (const [term, e] of g.ex) if (!lead || e.f > lead.f) lead = { term, f: e.f };
      const cap = lead ? idf(lead.term) : 0;
      for (const [term, e] of g.ex) {
        const m = this.post.get(term); if (!m) continue;
        const w0 = e.f * (term === lead.term ? idf(term) : Math.min(idf(term), cap));
        for (const [di, w] of m) {
          let s = scores.get(di); if (!s) scores.set(di, s = new Array(groups.length).fill(0));
          const v = w0 * w; if (v > s[gi]) { s[gi] = v; let mm = matched.get(di); if (!mm) matched.set(di, mm = []); mm[gi] = { term, kind: e.kind }; }
        }
      }
    });
    let results = [];
    const build = partial => {
      const out = [];
      const cand = required.length ? scores.keys() : this.docs.keys();
      const onlyPutters = !required.length && !q.hasFilter && f.sort;          // "newest putter", "cheapest"
      for (const di of cand) {
        const d = this.docs[di]; if (!pass(d)) continue;
        if (onlyPutters && d.type !== 'putter') continue;
        const s = scores.get(di) || [];
        let hit = 0, sum = 0, approx = false;
        groups.forEach((g, gi) => { if (s[gi] > 0) { sum += s[gi] * (g.soft ? 0.3 : 1); if (!g.soft) hit++; const m = (matched.get(di) || [])[gi]; if (m && m.kind !== 'exact') approx = true; } });
        if (required.length && (partial ? hit === 0 : hit < required.length)) continue;
        let score = sum;
        if (partial) score *= 0.35 * hit / required.length;
        // title bonuses: all terms in title, phrase order, exact title
        const mm = matched.get(di) || [];
        const tt = d.titleToks; const qt = mm.filter(Boolean).map(x => x.term);
        if (qt.length && qt.every(x => tt.includes(x))) score *= 1.35;
        if (qt.length >= 2) for (let i = 0; i + 1 < qt.length; i++) if (phraseIn(tt, [qt[i], qt[i + 1]])) score *= 1.15;
        if (qt.length && tt.length === qt.length && qt.every(x => tt.includes(x))) score *= 1.6;
        if (f.phrases.length) score += 5;
        if (!required.length) score = 1;             // filter-only query
        score *= d.boost || 1;
        if (intent && d.type === intent) score *= 1.8;                              // "how do I…" -> guides, "when is…" -> releases
        out.push({ d, score, approx, terms: mm.filter(Boolean).map(x => x.term) });
      }
      return out;
    };
    const intent = q.intent || (q.filters.price || q.filters.hand || q.terms.some(t => /\d/.test(t)) ? 'putter' : null);
    if (!required.length && !q.hasFilter && !f.sort && q.intent) {
      // only question words ("upcoming releases", "what's next"): list that kind of content
      const today = iso((opts.now || new Date()).getFullYear(), (opts.now || new Date()).getMonth() + 1, (opts.now || new Date()).getDate());
      const nextDate = d => (d.dates || []).filter(x => x >= today).sort()[0] || '9999';
      results = this.docs.filter(d => d.type === q.intent && pass(d) && (q.intent !== 'guide' || d.level === 'guide'))
        .map(d => ({ d, score: 1, approx: false, terms: [] }));
      if (q.intent === 'release') results.sort((a, b) => nextDate(a.d).localeCompare(nextDate(b.d)));
      results.listed = true;
    } else if (required.length || q.hasFilter || f.sort) {
      results = build(false);
      // loose "closest match" fallback only for plain word searches; never when a price/date/hand filter was asked for
      if (!results.length && required.length > 1 && !q.hasFilter) { results = build(true); results.partial = true; }
    }
    // explicit sorts keep only strong matches (e.g. "newest phantom" = Phantom putters, not every description that mentions one)
    if (f.sort && required.length && results.length) { const top = Math.max(...results.map(x => x.score)); results = results.filter(x => x.score >= 0.35 * top); }
    const listed = !!results.listed;
    const byDate = (a, b) => ((b.d.dates && b.d.dates[0]) || '').localeCompare((a.d.dates && a.d.dates[0]) || '');
    if (f.sort === 'new') results.sort((a, b) => byDate(a, b) || b.score - a.score);
    else if (f.sort === 'old') results.sort((a, b) => -byDate(a, b) || b.score - a.score);
    else if (f.sort === 'price-asc') results.sort((a, b) => (a.d.price ?? 1e12) - (b.d.price ?? 1e12));
    else if (f.sort === 'price-desc') results.sort((a, b) => (b.d.price ?? -1) - (a.d.price ?? -1));
    else if (!listed) results.sort((a, b) => (b.score - a.score) || byDate(a, b) || a.d.title.localeCompare(b.d.title));
    const partial = !!results.partial;
    const res = { query: raw, terms: q.terms, filters: f, labels: f.labels, results, partial, corrections, intent, ms: 0 };
    // did-you-mean for empty searches
    if (!results.length && q.terms.length) res.didYouMean = this.didYouMean(q.terms);
    res.ms = now() - t0;
    return res;
  };

  Engine.prototype.didYouMean = function (terms) {
    const fixed = terms.map(t => {
      if (this.post.has(t) || /\d/.test(t) || t.length < 3) return t;
      let best = null, bd = 9;
      for (const v of this.vocab) { if (/\d/.test(v)) continue; const d = editDist(t, v, 2); if (d < bd || (d === bd && best && this.df(v) > this.df(best))) { bd = d; best = v; } }
      return bd <= 2 ? best : t;
    });
    const s = fixed.join(' ');
    return s !== terms.join(' ') ? s : null;
  };

  Engine.prototype.autocomplete = function (raw, limit) {
    limit = limit || 5;
    const q = tokens(raw);
    if (!q.length) return [];
    const key = q.join(' ');
    const typed = String(raw).trim().toLowerCase();
    const out = [];
    for (const s of this.suggest) {
      if (s.key === key) continue;
      if (s.key.startsWith(key) || s.text.toLowerCase().startsWith(typed) || (s.special && typed.length >= 2 && s.text.toLowerCase().replace(/[^a-z0-9]/g, '').startsWith(typed.replace(/[^a-z0-9]/g, '')))) out.push(s);
    }
    out.sort((a, b) => (b.start - a.start) || (b.n - a.n) || a.text.length - b.text.length);
    const seen = new Set(), res = [];
    for (const s of out) { const k = s.text.toLowerCase(); if (seen.has(k)) continue; seen.add(k); res.push(s.text); if (res.length >= limit) break; }
    return res;
  };

  // Words in a title that matched, for <mark> highlighting
  function matchesWord(word, termSet) { return tokens(word, true).some(t => termSet.has(t) || aliases(t).some(a => termSet.has(a))); }

  // ---------- Documents (public data only) ----------
  const price = s => { const m = String(s || '').replace(/[,$\s]/g, '').match(/\d+(\.\d+)?/); return m ? +m[0] : null; };
  const PRIVATE_SCREENS = new Set(['watch', 'login']);
  function buildDocs(src) {
    const docs = [];
    const push = d => { if (d.go && PRIVATE_SCREENS.has(d.go.screen)) return; docs.push(d); };
    const A = src.archive && src.archive.drops || [];
    A.forEach((drop, di) => drop.putters.forEach((p, pi) => {
      const lh = /left[\s-]*hand|\blh\b/i.test(p.name);
      push({ type: 'putter', key: di + ':' + pi, title: p.name, family: p.family, price: price(p.price), priceText: p.price || '',
        dates: [drop.date], lh, thumb: p.photos && p.photos[0] || '', go: { putter: [di, pi] }, boost: 1,
        fields: [{ text: p.name, w: 4 }, { text: p.family || '', w: 1.6 }, { text: p.desc || '', w: 1 }] });
    }));
    const S = src.spotted || {};
    (S.spotted || []).forEach((x, i) => push({ type: 'gallery', key: 'sight:' + i, title: x.name, price: price(x.price), priceText: x.price || '',
      dates: x.added ? [String(x.added).slice(0, 10)] : [], thumb: x.photo, tag: x.tag || '', go: { sight: i }, boost: 1.25,
      fields: [{ text: x.name, w: 4 }, { text: x.tag || '', w: 1.5 }, { text: 'in the gallery now spotted', w: 0.4 }] }));
    // Releases: one result per real-world release. The featured release, its Coming Soon card and its calendar row
    // are the same drop, so they merge into one result that keeps every source (and its dates and details).
    const F = src.featured, rel = [], byKey = new Map();
    const nameKey = n => tokens(n).filter(t => !/^(holiday|limited|putter|the)$/.test(t)).join(' ');
    const addRel = (d, keys) => { rel.push(d); for (const k of keys) if (k) byKey.set(k, d); return d; };
    const absorb = (into, d) => {
      into.sources.push(...d.sources); into.fields.push(...d.fields.map(x => ({ text: x.text, w: Math.min(x.w, 3) })));
      for (const x of d.dates) if (!into.dates.includes(x)) into.dates.push(x);
      if (d.y2025 && !into.y2025) into.y2025 = d.y2025; if (d.y2026 && !into.y2026) into.y2026 = d.y2026;
      if (d.when && !into.when) into.when = d.when; into.alsoKeys.push(d.key);
    };
    if (F && F.show) addRel({ type: 'release', key: 'featured', title: (F.name + ' ' + (F.subtitle || '')).trim(), price: price(F.price), priceText: F.price || '',
      dates: F.date ? [F.date] : [], thumb: F.images && F.images[0] || '', featured: true, go: { screen: 'h26' }, boost: 1.4, sources: ['Featured release'], alsoKeys: [],
      fields: [{ text: F.name + ' ' + (F.subtitle || ''), w: 4 }, { text: F.eyebrow || '', w: 1 },
        { text: [F.intro, (F.specs || []).map(s => s.join(' ')).join(' '), (F.fine || []).join(' ')].join(' '), w: 1 }] }, ['screen:h26', 'name:' + nameKey(F.name + ' ' + (F.subtitle || ''))]);
    (S.comingSoon || []).forEach((c, i) => {
      const d = { type: 'release', key: 'soon:' + i, title: c.name, dates: c.date ? [c.date] : [], when: c.when || '', sources: ['Coming soon'], alsoKeys: [],
        go: c.link ? { screen: c.link } : { screen: 'drops', el: 'tl-soon-' + i }, boost: 1.2,
        fields: [{ text: c.name, w: 4 }, { text: (c.when || '') + ' ' + (c.note || ''), w: 1 }, { text: 'coming soon upcoming release', w: 0.4 }] };
      const same = (c.link && byKey.get('screen:' + c.link)) || byKey.get('name:' + nameKey(c.name));
      if (same) absorb(same, d); else addRel(d, ['name:' + nameKey(c.name)]);
    });
    (src.releases && src.releases.releases || []).forEach((r, i) => {
      const d = { type: 'release', key: 'rel:' + i, title: r.name, dates: [r.y2025, r.y2026].filter(x => /^\d{4}-\d\d-\d\d$/.test(x || '')), sources: ['Release calendar'], alsoKeys: [],
        y2025: r.y2025, y2026: r.y2026, go: { screen: 'drops', el: 'tl-rel-' + i }, boost: 1.05,
        fields: [{ text: r.name, w: 4 }, { text: 'release calendar schedule', w: 0.4 }] };
      const same = (r.featured && F && F.show && byKey.get('screen:h26')) || byKey.get('name:' + nameKey(r.name));
      if (same) absorb(same, d); else addRel(d, ['name:' + nameKey(r.name)]);
    });
    rel.forEach(push);
    const D = src.drops || {};
    const fTok = F && F.show ? tokens(F.name)[0] : null;          // e.g. "h26"
    (D.annual || []).forEach((a, i) => {
      const d = { type: 'release', key: 'shop:' + i, title: a.name, dates: [], sources: ['At Titleist shops'], alsoKeys: [], meta: 'At Titleist shops · usually ' + (a.window || ''), go: { screen: 'drops', el: 'shop-' + i }, boost: 1,
        fields: [{ text: a.name, w: 4 }, { text: [a.window, a.lastYear, a.where, 'titleist shop'].join(' '), w: 1 }] };
      const feat = byKey.get('screen:h26');
      if (feat && fTok && tokens(a.lastYear + ' ' + a.window).includes(fTok)) absorb(feat, d);   // "This year: H26 drops…" is the same release
      else push(d);
    });
    (D.anytime || []).forEach((a, i) => push({ type: 'release', key: 'any:' + i, title: a.name, dates: [], sources: ['Any time'], meta: 'Any time · ' + (a.note || ''), go: { screen: 'drops', el: 'any-' + i }, boost: 1,
      fields: [{ text: a.name, w: 4 }, { text: a.note || '', w: 1 }] }));
    if (D.weekly) push({ type: 'release', key: 'weekly', title: 'Wednesday Gallery putter drawing', dates: [], meta: 'Most Wednesdays · live countdown on Releases', go: { screen: 'drops', el: 'drawCard' }, boost: 1,
      fields: [{ text: 'Wednesday Gallery putter drawing countdown', w: 3 }, { text: D.weekly.note || '', w: 1 }] });
    for (const g of src.guides || []) push(g);
    return docs;
  }

  // Guide documents from the guide screens in the page (browser only)
  function guideDocs(doc) {
    const out = [];
    const G = [['howto', 'Wednesday Drawing', 'icons/objects/runtime/drawing-ticket.webp'], ['circlet', 'Circle T Guide', 'icons/objects/runtime/magnifier.webp'],
      ['models', 'Putter Models', 'icons/objects/runtime/drafting-compass.webp'], ['food', 'Food & Drink', 'icons/objects/runtime/burger-and-soda.webp']];
    const txt = el => (el ? el.textContent : '').replace(/\s+/g, ' ').trim();
    for (const [id, name, icon] of G) {
      const sec = doc.getElementById(id); if (!sec) continue;
      const hero = sec.querySelector('.guide-hero');
      const card = doc.querySelector('#guides [data-guide="' + id + '"]');            // the guide's card on the Guides page
      out.push({ type: 'guide', level: 'guide', key: 'g:' + id, title: txt(hero && hero.querySelector('h2')) || name, guide: name, thumb: icon, go: { screen: id }, boost: 1.15,
        fields: [{ text: txt(hero && hero.querySelector('h2')) + ' ' + name, w: 3.5 }, { text: txt(hero && hero.querySelector('p')) + ' ' + txt(card), w: 1 }] });
      sec.querySelectorAll('.opt').forEach((opt, i) => {
        if (!opt.id) opt.id = id + '-s' + i;
        const h = opt.querySelector('h3'); const sTitle = txt(h).replace(/^\W+/, '') || txt(opt.querySelector('.lab')) || name;
        const items = opt.querySelectorAll('.terms li, .spots li, .steps2 > li, .rank li');
        if (items.length) {
          items.forEach((li, j) => {
            if (!li.id) li.id = opt.id + '-' + j;
            const k = li.querySelector('.k, .n b, b'); const kt = txt(k) || txt(li).slice(0, 60);
            const rest = txt(li).replace(kt, '').trim();
            const shown = kt.length <= 4 && rest ? kt + ' — ' + rest.replace(/\.$/, '').slice(0, 48) : kt;   // ".2" alone says nothing
            out.push({ type: 'guide', level: 'item', key: 'g:' + li.id, title: shown, snippet: rest.slice(0, 110), guide: name, section: sTitle, thumb: icon, go: { screen: id, el: li.id }, boost: 1,
              fields: [{ text: kt, w: 3 }, { text: txt(li).replace(kt, ''), w: 1 }, { text: sTitle + ' ' + name, w: 0.5 }] });
          });
          const tip = opt.querySelector('.tip, .warn');
          if (tip) out.push({ type: 'guide', level: 'item', key: 'g:' + opt.id + '-tip', title: txt(tip.querySelector('b')) + ' · ' + sTitle, guide: name, section: sTitle, thumb: icon,
            go: { screen: id, el: opt.id }, boost: 0.9, fields: [{ text: txt(tip), w: 1 }, { text: sTitle, w: 1 }] });
        } else {
          out.push({ type: 'guide', level: 'section', key: 'g:' + opt.id, title: sTitle, guide: name, section: sTitle, thumb: icon, go: { screen: id, el: opt.id }, boost: 1,
            fields: [{ text: sTitle, w: 3 }, { text: txt(opt).replace(txt(h), ''), w: 1 }] });
        }
      });
      sec.querySelectorAll(':scope > .warn').forEach((w, i) => {
        if (!w.id) w.id = id + '-w' + i;
        out.push({ type: 'guide', level: 'item', key: 'g:' + w.id, title: 'Heads up · ' + name, guide: name, section: 'Heads up', thumb: icon, go: { screen: id, el: w.id }, boost: 0.9,
          fields: [{ text: txt(w), w: 1.2 }] });
      });
    }
    return out;
  }

  const api = { Engine, buildDocs, guideDocs, parseQuery, tokens, aliases, prep, matchesWord, editDist };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.RLSearch = api;
})(typeof window !== 'undefined' ? window : globalThis);
