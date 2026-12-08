// Scotty Cameron email -> instant push. Parses only headers; the body is never stored.

// Decode RFC 2047 encoded-words ("=?UTF-8?Q?...?=" / "=?UTF-8?B?...?=").
export function decodeWords(s = '') {
  return s.replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    try {
      const bytes = enc.toUpperCase() === 'B'
        ? Uint8Array.from(atob(txt), c => c.charCodeAt(0))
        : Uint8Array.from(txt.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), c => c.charCodeAt(0));
      return new TextDecoder(cs).decode(bytes);
    } catch { return txt; }
  }).replace(/\?=\s+=\?/g, '');
}

export const DEFAULT_SENDERS = ['scottycameron.com', 'acushnet.com', 'titleist.com'];

const domainOf = addr => (String(addr).match(/@([^>\s]+)/)?.[1] || '').toLowerCase();
const endsWithAny = (d, list) => list.some(x => d === x || d.endsWith('.' + x));

// True when a receiving server recorded a DKIM pass for one of the allowed domains.
// Stops a stranger from triggering alerts by mailing the address with a fake From.
export function dkimPassFor(authResults, senders) {
  const re = /dkim=pass[^;]*?header\.(?:d|i)=@?([a-z0-9.-]+)/gi;
  for (const m of String(authResults || '').matchAll(re)) if (endsWithAny(m[1].toLowerCase(), senders)) return true;
  return false;
}

// What kind of email this is. Only "drawing-win" and "release" push.
export function classify(subject) {
  const s = subject.toLowerCase();
  if (/(you('| ha)ve been selected|you were selected|congratulations|you('re| are) a winner|purchase link|link to purchase)/.test(s)) return 'drawing-win';
  if (/(now available|available now|now live|is live|just released|new release|release|drop|gallery|club cameron|headcover|limited)/.test(s)) return 'release';
  return 'other';
}

// headers: a Headers-like object with get(). now: receive time (ms).
export function inspect(headers, now, senders = DEFAULT_SENDERS) {
  const from = decodeWords(headers.get('from') || '');
  const subject = decodeWords(headers.get('subject') || '').trim();
  const sentAt = Date.parse(headers.get('date') || '');
  const fromOk = endsWithAny(domainOf(from), senders);
  const dkimOk = dkimPassFor([headers.get('authentication-results'), headers.get('arc-authentication-results')].join(';'), senders);
  const kind = fromOk ? classify(subject) : 'not-scotty';
  return {
    from, subject, kind, fromOk, dkimOk,
    sentAt: Number.isFinite(sentAt) ? sentAt : null,
    lagSec: Number.isFinite(sentAt) ? Math.round((now - sentAt) / 1000) : null,
  };
}
