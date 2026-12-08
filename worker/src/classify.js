// Drop Watch v4: message classifier.
// Deterministic and explainable: every message gets ONE class plus the reason, before any counting happens.
// Classes that can support an alert: confirm (someone says the drop is live now), purchase (someone bought / has an order),
// weak (short hype like "go", "lfg"), slow (the store is lagging). Everything else is recorded but never counts:
// question, negative, past, resale, lottery, link (shared titles / links), gif, chatter.

const LINK = /https?:\/\/\S+|\[link:[^\]]*\]/i;
const GIF = /(tenor|klipy|giphy)\.com|\[link:(tenor|klipy|giphy)/i;
const QUESTION = /\?\s*$|^\W*(is|are|did|does|do|was|were|when|what|whats|what's|anyone|any|will|has|have|can|could|should|would|how|why|where|which)\b/i;
const NEGATIVE = /\b(no|not|isn'?t|aren'?t|wasn'?t|nothing|nada|didn'?t|won'?t|never|fake|false alarm|no-drop|not yet)\b/i;
const PAST = /\b(yesterday|last (week|year|time|month|drop|night)|earlier (today|this)|already (got|had|have)|ago|back in|remember|was live|went live (yesterday|last)|previous)\b/i;
const RESALE = /\b(ebay|for sale|wts|wtb|selling|sold (it|mine|for)|resell|resale|flip(ped|ping)?|asking|obo|shipped|pm me|\$\s?\d|\d+\s?(bucks|dollars)|paid)\b|^\W*fs\b/i;
const LOTTERY = /\b(enter|entry|entries|raffle|drawing|lottery|lotto|winner|won the|selected)\b/i;
const SLOW = /^\W*(s+l+o+w+\w*|slo+w+ing|lag+|loading|lagging)\W*$|\b(site|it'?s|getting|super|very|so|holy|still|page|website|scotty) (is )?(s+l+o+w+\w*)\b|\bs+l+o+o+w+\b|\bslow (af|for|here|reload\w*)\b|\bslowing\b|\b(not|still|won'?t|taking forever to|can'?t|cant) ?(load|loading|refresh)\b|\bsigned (me )?out\b|\blogged (me )?out\b|\baccess denied\b|\btaking forever\b/i;
// "the drop is live now": explicit, present tense
const CONFIRM = /\bdrop'?s? (is )?(live|up)\b|\blive (drop|now)\b|\b(it'?s|is|we'?re|now|went) live\b|^\W*(drop+|live|release|surprise drop)[\W]*$|^\W*drop[!]+|\bdrop[ !.,-]*drop\b|\bnew covers\b|\b(surprise|random|holy) (drop|release)\b|@here/i;
// "I bought it": purchase evidence
const PURCHASE = /\bgot (it|em|them|both|all|the (cover|hc|headcover|bag|hat|towel|polo|coin|stein|shirt|pin|flag|bundle))\b|^\W*(done|ordered|purchased|bought it|got it all)\W*$|\brec(ie|ei)pt\b|\border #?\d{3,5}\b|^\W*#?\d{4}\W*$|#\d{4}\b|\b\d{4} (here|for)\b|\bcheck(ed)? ?out\b|\bi (bought|grabbed|ordered)\b|\b(grabbed|secured) (it|one|the)\b/i;
const WEAK = /^\W*(go+!*|go go go|gooo+|lfg|let'?s go+|boom|banger|bang!*|in|up|it'?s up|it sup|here it is|here we go)\W*$/i;
const NUMBERED = /#?\d{4}/;
const EXPLICIT = /\bdrop'?s? (is )?(live|up)\b|\b(it'?s|is|we'?re) live\b|\blive now\b/i;
const ORDER = /\border #?\d{3,5}\b|(^|\s)#?\d{4}(\s|$)/i;

export function classify(text) {
  const c = String(text || '').trim();
  if (!c) return { cls: 'empty', why: 'no text' };
  if (GIF.test(c)) return { cls: 'gif', why: 'gif link' };
  const conf = CONFIRM.test(c), buy = PURCHASE.test(c), weak = WEAK.test(c), slow = SLOW.test(c);
  // Context that cancels a live/purchase reading. Order matters: the first match explains the decision.
  if (LINK.test(c) && !buy) return { cls: 'link', why: 'shared link or title, not a first-hand report' };
  if (QUESTION.test(c) && !slow) return { cls: 'question', why: 'question' };
  if (LOTTERY.test(c)) return { cls: 'lottery', why: 'drawing / raffle talk' };
  if (RESALE.test(c)) return { cls: 'resale', why: 'resale or price talk' };
  if (PAST.test(c)) return { cls: 'past', why: 'about an earlier release' };
  if (NEGATIVE.test(c) && (conf || weak) && !buy) return { cls: 'negative', why: 'negated' };
  // Real-time reports during a drop are short ("live", "got it", "8444"). Long sentences are conversation about drops.
  const words = c.split(/\s+/).filter(Boolean).length;
  if (conf && words > 6 && !EXPLICIT.test(c)) return { cls: 'chatter', why: 'long sentence mentioning a drop' };
  if (buy && !conf && words > 8 && !ORDER.test(c)) return { cls: 'chatter', why: 'long sentence mentioning buying' };
  if (slow && !conf && !buy && words > 10) return { cls: 'chatter', why: 'long sentence mentioning the site' };
  if (conf) return { cls: 'confirm', strong: true, why: 'says the drop is live' };
  if (buy) return { cls: 'purchase', strong: NUMBERED.test(c) || !/^\W*(done|got it)\W*$/i.test(c), why: 'reports buying' };
  if (slow) return { cls: 'slow', why: 'store is lagging' };
  if (weak) return { cls: 'weak', why: 'short hype' };
  return { cls: 'chatter', why: 'no drop signal' };
}

export const SUPPORTS = new Set(['confirm', 'purchase', 'weak', 'slow']);
