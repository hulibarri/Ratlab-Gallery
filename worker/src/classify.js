// Drop Watch v4.1: message evidence. Deterministic and explainable; no I/O.
//
// v4 gave every message ONE class. v4.1 reads every message clause by clause and reports independent dimensions:
//   relevance  the message talks about a release, the store or an order at all
//   temporal   present | future | past   (of the release-relevant clauses)
//   question   the relevant statement is a question
//   negated    a relevant statement is negated ("not live", "didn't get it", "no receipt", "missed")
//   confirm    a present, positive, non-question statement that the release is live
//   explicit   the confirmation says "live" in so many words ("drop is live", "it's live", "live now")
//   purchase   success | failed | none
//   lag        the store is slow / signing people out / not loading
//   hype       a short burst ("go", "lfg", "boom"). Context only: it is never proof of a release.
//   offtopic   gif | link | lottery | resale (these never count)
// Source authorization is NOT decided here. It comes from configuration (AUTHORIZED_SOURCES), never from text,
// @mentions or a channel's name. "@here" is a ping, not a confirmation.

const LINK = /https?:\/\/\S+|\[link:[^\]]*\]/i;
const GIF = /(tenor|klipy|giphy)\.com|\[link:(tenor|klipy|giphy)/i;
const QWORD = /^\W*(is|are|did|does|do|was|were|when|what|whats|what's|anyone|any ?one|will|has|have|can|could|should|would|how|why|where|which)\b/i;
const NEG = /\b(no|not|isn'?t|aren'?t|wasn'?t|didn'?t|don'?t|doesn'?t|won'?t|can'?t|cant|couldn'?t|never|nothing|nada|missed|fake|false alarm|not yet)\b/i;
const FUTURE = /\b(tomorrow|tonight|next (week|month|monday|tuesday|wednesday|thursday|friday|drop|release)|later (today|this)|this (afternoon|evening|week)|soon|upcoming|coming (out|up|soon)|will (be|drop|go|release)|going to (drop|be|go)|gonna (drop|be|go)|expected|scheduled|rumou?red|at \d{1,2}(:\d\d)?\s*(am|pm|pt|est|et)\b|on (mon|tue|wed|thu|fri|sat|sun)\w*|on \d{1,2}\/\d{1,2})\b/i;
const PAST = /\b(yesterday|last (week|year|time|month|drop|night|release)|earlier (today|this)|already (got|had|have)|ago|back in|remember when|was live|were live|went live (yesterday|last|earlier)|previous|used to)\b/i;
const RESALE = /\b(ebay|for sale|wts|wtb|selling|sold (it|mine|for)|resell|resale|flip(ped|ping)?|asking|obo|shipped|pm me|\d+\s?(bucks|dollars)|paid)\b|\$\s?\d|^\W*fs\b/i;
const LOTTERY = /\b(enter|entry|entries|raffle|drawing|lottery|lotto|winner|won the|selected)\b/i;
const LAG = /^\W*(s+l+o+w+\w*|slo+w+ing|lag+\w*|loading)\W*$|\b(site|it'?s|getting|super|very|so|holy|still|page|website|scotty|store) (is )?(s+l+o+w+\w*)\b|\bs+l+o+o+w+\b|\bslow (af|for|here|reload\w*)\b|\bslowing\b|\b(not|still|won'?t|taking forever to|can'?t|cant) ?(load|loading|refresh)\b|\bsigned (me )?out\b|\blogged (me )?out\b|\baccess denied\b|\btaking forever\b/i;
const CONFIRM = /\bdrop'?s? (is )?(live|up)\b|\blive (drop|now)\b|\b(it'?s|is|we'?re|now|went) live\b|^\W*(drop+|live|release|surprise drop)\W*$|\bdrop[ !.,-]*drop\b|\bnew covers\b|\b(surprise|random|holy) (drop|release)\b/i;
const EXPLICIT = /\bdrop'?s? (is )?(live|up)\b|\b(it'?s|is|we'?re) live\b|\blive now\b/i;
const PURCHASE = /\bgot (it|em|them|both|all|the (cover|covers|hc|headcover|bag|hat|towel|polo|coin|stein|shirt|pin|flag|bundle|set))\b|^\W*(done|ordered|purchased|bought it|got it all)\W*$|\brec(ie|ei)pt\b|\border #?\d{3,5}\b|^\W*#?\d{4}\W*$|#\d{4}\b|\b\d{4} (here|for)\b|\bcheck(ed)? ?out\b|\bi (bought|grabbed|ordered)\b|\b(grabbed|secured) (it|one|the)\b/i;
const FAILED = /\b(missed|sold out before|didn'?t (get|make|check)|couldn'?t (get|check)|no (luck|receipt|order|confirmation)|cart (got )?(emptied|cleared)|got (nothing|skunked)|failed|error at checkout|declined)\b/i;
const HYPE = /^\W*(go+!*|go go go|lfg+|let'?s go+|boom|banger|bang|in|up|it'?s up|here it is|here we go)\W*$/i;
const ORDER = /\border #?\d{3,5}\b|(^|\s)#?\d{4}(\s|$)/i;
const RELEVANT = /\b(drop|live|release|covers?|store|site|gallery|cart|checkout|order|receipt|bag|hc|headcover|coin|towel|polo|hat|slow|loading)\b|#?\d{4}\b/i;

// Clauses: split after , . ; ! ? and before but / though / although / except.
export const clauses = c => c.split(/(?<=[,.;!?])\s*|\s+(?=(?:but|though|although|except)\b)/i).map(x => x.trim()).filter(x => /\w/.test(x));
// A negation counts for a phrase only if it comes before it in the same clause ("got it no problem" is not negated).
const DENY = /\b(fake|false alarm|not real|troll(ing)?|jk|kidding|psych)\b/i;   // denies the whole clause wherever it appears
// v4.2 (GPT R3-2): a retraction or correction ANYWHERE in the message withdraws every confirmation and purchase in it
// ("It's live! Just kidding", "drop is live... nvm wrong tab"). It never broadens trust; it only removes evidence.
const RETRACT = /\b(just kidding|kidding|jk|j\/k|psych|nvm|never ?mind|scratch that|false alarm|not real|fake|troll(ing|ed)?|my bad|disregard|ignore (that|me|this)|correction|wrong (tab|site|chat|one)|i was wrong|actually not|not actually|nope)\b/i;
// Present-time markers that keep a purchase current even when the message also mentions the past ("got it just now, missed it yesterday")
const NOWISH = /\b(just now|right now|rn|now|just (got|bought|grabbed|ordered|checked out))\b/i;
// Quoted text is someone else's words: Discord quote lines ("> ...") and double-quoted spans are removed before reading.
const unquote = c => c.split('\n').filter(l => !/^\s*>/.test(l)).join('\n').replace(/[“"][^“”"]*[”"]/g, ' ').replace(/\s+/g, ' ').trim();
const negBefore = (cl, rx) => { if (DENY.test(cl)) return true; const n = cl.search(NEG), p = cl.search(rx); return n >= 0 && p >= 0 && n <= p; };

export function features(text) {
  const raw = String(text || '').trim();
  const c = unquote(raw);
  const f = { words: c.split(/\s+/).filter(Boolean).length, relevance: false, temporal: 'present', question: false, negated: false,
    confirm: false, explicit: false, purchase: 'none', strongPurchase: false, lag: false, hype: false, offtopic: '' };
  if (!c) { f.offtopic = raw ? 'quote' : 'empty'; return f; }
  if (GIF.test(c)) { f.offtopic = 'gif'; return f; }
  if (LINK.test(c)) f.offtopic = 'link';
  else if (LOTTERY.test(c)) f.offtopic = 'lottery';
  else if (RESALE.test(c)) f.offtopic = 'resale';
  f.relevance = RELEVANT.test(c) || HYPE.test(c) || LAG.test(c);
  let pos = false, posExplicit = false, buyOk = false, buyFail = false, negConf = false, q = false, fut = false, past = false;
  for (const cl of clauses(c)) {
    const isQ = /\?/.test(cl) || QWORD.test(cl), isF = FUTURE.test(cl), isP = PAST.test(cl);
    const conf = CONFIRM.test(cl), buy = PURCHASE.test(cl), fail = FAILED.test(cl);
    if (conf || buy || fail || RELEVANT.test(cl)) { if (isQ) q = true; if (isF) fut = true; if (isP) past = true; }
    if (conf) {
      if (isQ || negBefore(cl, CONFIRM) || isF || isP) negConf = negConf || negBefore(cl, CONFIRM);
      else { pos = true; if (EXPLICIT.test(cl)) posExplicit = true; }
    }
    if (fail || (buy && negBefore(cl, PURCHASE))) buyFail = true;
    else if (buy && !isQ && !isF && !isP) buyOk = true;                 // v4.2 (GPT R3-1): a past-tense purchase is not current
  }
  // A purchase in a message that also talks about the past counts only with a present-time marker.
  if (buyOk && PAST.test(c) && !NOWISH.test(c)) buyOk = false;
  const retracted = RETRACT.test(c);
  if (retracted) { pos = false; posExplicit = false; buyOk = false; negConf = true; }
  f.retracted = retracted;
  f.confirm = pos; f.explicit = posExplicit;
  f.purchase = buyOk ? 'success' : buyFail ? 'failed' : 'none';
  f.negated = negConf || (buyFail && !buyOk);
  f.question = q && !pos && !buyOk;
  f.temporal = pos || buyOk ? 'present' : fut ? 'future' : past ? 'past' : 'present';
  f.strongPurchase = f.purchase === 'success' && (ORDER.test(c) || !/^\W*(done|got it)\W*$/i.test(c));
  // v4.2: lag about something other than the store (Discord, the app, wifi, a phone) is not store lag — an outage elsewhere
  // must not corroborate a release (GPT round 3: correlated unrelated outages).
  f.lag = LAG.test(c) && f.words <= 10 && !QWORD.test(c) && !/\b(discord|app|wifi|wi-fi|internet|connection|phone|laptop|computer|server|game|stream|ebay|amazon|traffic)\b/i.test(c);
  f.hype = HYPE.test(c);
  // Real-time reports are short; long sentences are conversation about drops.
  if (f.confirm && f.words > 6 && !f.explicit) f.confirm = false;
  if (f.purchase === 'success' && f.words > 8 && !ORDER.test(c)) f.purchase = 'none';
  return f;
}

// A one-word summary for logs and tests. The engine reads the features, not this label.
export function classify(text) {
  const f = features(text);
  let cls = 'chatter', why = 'no release evidence';
  if (f.offtopic === 'empty' || f.offtopic === 'gif' || f.offtopic === 'quote') { cls = f.offtopic; why = f.offtopic === 'quote' ? 'only quoted text' : f.offtopic; }
  else if (f.offtopic) { cls = f.offtopic; why = 'off-topic: ' + f.offtopic; }
  else if (f.temporal === 'future' && f.relevance) { cls = 'future'; why = 'about a future release'; }
  else if (f.temporal === 'past' && f.relevance) { cls = 'past'; why = 'about an earlier release'; }
  else if (f.question) { cls = 'question'; why = 'question'; }
  else if (f.confirm) { cls = 'confirm'; why = f.explicit ? 'says the release is live now' : 'short release call'; }
  else if (f.purchase === 'success') { cls = 'purchase'; why = 'reports a successful purchase'; }
  else if (f.negated) { cls = 'negative'; why = f.purchase === 'failed' ? 'failed or negated purchase' : 'negated'; }
  else if (f.lag) { cls = 'slow'; why = 'store is lagging'; }
  else if (f.hype) { cls = 'hype'; why = 'short hype (context only, never proof)'; }
  return { cls, strong: cls === 'confirm' || (cls === 'purchase' && f.strongPurchase), why, f };
}
