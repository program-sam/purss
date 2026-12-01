/*
 * Text that someone else chose, on its way into a Send: the sender's name and note, and the title, summary and source name of
 * what is sent (written by a publisher). Every such string is cleaned before it is stored: control, line-break and
 * direction characters go, whitespace is collapsed and the length is bounded. A note that holds a web address is refused,
 * as an extra and not as the boundary: the email also breaks every address-like word in third-party text so no mail
 * program turns it into a link (`breakLinks`).
 */

/**
 * Direction controls (marks, embeddings, overrides, isolates), zero-width spaces, word joiners and invisible operators, the byte order mark,
 * the soft hyphen, blank fillers and tag characters. The zero-width joiners are kept: Persian and emoji need them.
 */
const INVISIBLE = /[\u00AD\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFEFF\uFFA0\u{E0000}-\u{E007F}]/gu;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** One line of plain text of at most `max` characters, with nothing a person can't see and nothing that reorders what they can. */
export function cleanText(text: string | null | undefined, max: number): string {
  if (!text) return "";
  const clean = text.replace(LONE_SURROGATE, "\uFFFD").replace(INVISIBLE, "").replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
  const chars = [...clean];
  if (chars.length <= max) return clean;
  const cut = chars.slice(0, max - 1).join("");
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/** Whether text holds something a mail program or a person would take for a web address: a scheme, `www.`, or a name with a top-level domain. */
export function containsWebAddress(text: string): boolean {
  const t = text.normalize("NFKC");
  return /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b)/i.test(t);
}

const ZWSP = "\u200B";
/** Schemes taken off a word that starts with one: nothing in an email is meant to be opened by its scheme. Another `word:` keeps its letters and is broken. */
const SCHEMES = /^(?:https?|ftps?|sftp|mailto|tel|sms|javascript|vbscript|data|file|blob|wss?|ssh|git|magnet|intent|about|view-source|irc|news|nntp|gopher|chrome|moz-extension|ms-[a-z-]+|x-[a-z-]+):(?:\/\/)?/i;
/** What a word has to hold to be read as an address: a scheme, `www.`, an email address, a host name with a top-level domain, a bare IPv4 address or a bracketed host. */
const ADDRESSY = [
  /^[a-z][a-z0-9+.-]*:/i, /^www\d*\./i, /@/, /[\p{L}\p{N}-]\.\p{L}{2,}/u, /\d{1,3}(?:\.\d{1,3}){3}/, /\[[0-9a-f:.]*:[0-9a-f:.]*\]/i,
  // A bare IPv6 address: eight groups, or `::` between hex groups. A time (12:30), a ratio (3:1) or a clock with seconds (10:30:15) has neither.
  /(?:^|[^0-9a-f:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){0,6}:(?::?[0-9a-f]{1,4}){0,6})(?![0-9a-f:])/i,
];
/** A character as it would be read once compatibility forms are folded (full-width dots and colons, the ideographic full stops browsers treat as dots). */
const canonical = (ch: string) => ch.normalize("NFKC").replace(/[\u3002\uFF61]/g, ".");

/**
 * Break every word that could be read as an address with zero-width spaces, so no mail program makes a link of it, and drop a recognised scheme
 * (`https://`, `mailto:`, `javascript:` …) from the front. What a word reads as and where it is broken are decided on the same folded characters
 * (NFKC, with the ideographic full stops read as dots), after any leading punctuation, so a full-width or bracketed address is neither missed nor left whole.
 * Words stay readable. For third-party text in an email's two parts only: never the two buttons, the source link or the sender's own address.
 */
export function breakLinks(text: string): string {
  return text.replace(/\S+/g, (word) => {
    const chars = [...word];
    const canon = chars.map(canonical);
    let start = 0;
    while (start < chars.length && !/[\p{L}\p{N}]/u.test(canon[start]!)) start++; // opening punctuation, brackets and quotes included, comes before a scheme
    const rest = canon.slice(start).join("");
    if (!ADDRESSY.some((re) => re.test(rest) || re.test(canon.join("")))) return word;
    const scheme = SCHEMES.exec(rest);
    let dropped = 0;
    for (let seen = 0; scheme && seen < scheme[0].length && start + dropped < chars.length; dropped++) seen += canon[start + dropped]!.length;
    return chars.map((ch, i) => (i >= start && i < start + dropped ? "" : /[.:/@?#&=[\]]/.test(canon[i]!) ? ch + ZWSP : ch)).join("");
  });
}

/** An email address typed by a person: trimmed, one address, no spaces, brackets or control characters. Null when it isn't one. */
export function parseAddress(raw: string): string | null {
  const a = raw.trim();
  if (a.length < 3 || a.length > 254 || /[\s<>()[\],;:\\"\u0000-\u001F\u007F-\u009F]/.test(a)) return null;
  const at = a.lastIndexOf("@");
  if (at < 1 || at !== a.indexOf("@") || at > 64) return null;
  const domain = a.slice(at + 1);
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) return null;
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(a.slice(0, at)) || a.startsWith(".") || a.includes("..") || a.slice(0, at).endsWith(".")) return null;
  return a;
}
