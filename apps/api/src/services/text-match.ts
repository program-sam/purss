import { caselessKey } from "@purss/domain";
import { foldForSearch } from "./search-text.ts";

/*
 * Whether a piece of text holds the words a person typed into a Basic filter. Case and Latin accents don't count and Arabic is folded
 * as search folds it (search-text.ts), unless the person asked to match case. The words are looked for as typed, so symbols
 * and emoji are found too ("C++"); a space between them stands for anything that isn't a letter or digit ("bake off" finds "bake-off").
 */

/** Combining marks dropped from inside a word (U+0300-0331, the ones the search index treats as diacritics). */
const DROPPED_MARKS = "\\u0300-\\u0304\\u0306-\\u030c\\u030f\\u0311\\u031b\\u0323-\\u0328\\u032d\\u032e\\u0330\\u0331";
/** Letters that lowercasing leaves and that are written as another: the micro sign, long s, final sigma, the Greek letter variants and the iota sign. */
const WRITTEN_AS: Record<string, string> = {
  "\u00b5": "\u03bc", "\u017f": "s", "\u03c2": "\u03c3", "\u03d0": "\u03b2", "\u03d1": "\u03b8", "\u03d5": "\u03c6", "\u03d6": "\u03c0", "\u03f0": "\u03ba", "\u03f1": "\u03c1", "\u03f5": "\u03b5", "\u1fbe": "\u03b9",
};
const WRITTEN_AS_RE = /[\u00b5\u017f\u03c2\u03d0\u03d1\u03d5\u03d6\u03f0\u03f1\u03f5\u1fbe]/g;
/** Latin letters with an accent, as one character. Five are kept whole: a with dot and macron, ae and ezh with macron, ae and o-stroke with acute. */
const ACCENTED = /[\p{Script=Latin}--[\x00-\x7f]--[\u01e1\u01e3\u01ef\u01fd\u01ff]]/gv;
const MARKS = /\p{M}/gu;
const INNER_MARKS = new RegExp(`(?<=[\\p{L}\\p{N}])[${DROPPED_MARKS}]+`, "gu");
/**
 * Whether lowercasing is all a text needs: nothing in it is Arabic-script, an accented Latin letter, a dropped mark or a letter
 * written as another. Most text, even with curly quotes, dashes and non-Latin scripts, is like that.
 */
const NEEDS_FOLD = new RegExp(`[\\u00b5\\u00c0-\\u024f${DROPPED_MARKS}\\u03c2\\u03d0\\u03d1\\u03d5\\u03d6\\u03f0\\u03f1\\u03f5\\u0600-\\u06ff\\u0750-\\u077f\\u08a0-\\u08ff\\u1e00-\\u1eff\\u1fbe\\ufb50-\\ufdff\\ufe70-\\ufeff]`);

const withoutAccent = new Map<string, string>();
function bareLetter(c: string): string {
  let b = withoutAccent.get(c);
  if (b === undefined) {
    b = c.normalize("NFD").replace(MARKS, "");
    withoutAccent.set(c, b);
  }
  return b;
}

/** The text as search compares it: lowercase, Arabic folded, Latin accents gone. */
function folded(text: string): string {
  const lower = caselessKey(text);
  if (!NEEDS_FOLD.test(lower)) return lower;
  return foldForSearch(lower).replace(ACCENTED, bareLetter).replace(WRITTEN_AS_RE, (c) => WRITTEN_AS[c]!).replace(INNER_MARKS, "");
}

/** Differences people don't type: curly quotes, the emoji-style selector, and any run of white space. */
const asTyped = (text: string) => text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\ufe0f/g, "").replace(/\s+/g, " ").trim();

/** How much of a text is looked in: some 30,000 words, so one enormous post can't hold everything up. */
const TEXT_MAX = 200_000;

/** A text to look in, with each form made once and only when it is needed. */
export class Haystack {
  readonly #text: string;
  #exact?: string;
  #folded?: string;
  constructor(text: string) { this.#text = text.slice(0, TEXT_MAX); }
  get exact(): string { return (this.#exact ??= asTyped(this.#text).normalize("NFC")); }
  get folded(): string { return (this.#folded ??= folded(asTyped(this.#text))); }
}

const WORD_CHAR = /^[\p{L}\p{N}\p{M}]$/u;
/** Scripts written without spaces between words, or with endings attached to them: a neighbouring letter doesn't make it another word. */
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}ー]$/u;
const isWord = (c: string) => WORD_CHAR.test(c);
const isBounded = (c: string) => WORD_CHAR.test(c) && !UNSPACED.test(c);

/** The character that starts at index i, or that ends just before it. */
const charAt = (t: string, i: number) => (i < t.length ? String.fromCodePoint(t.codePointAt(i)!) : "");
function charBefore(t: string, i: number): string {
  if (i <= 0) return "";
  const low = t.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && i >= 2 ? t.slice(i - 2, i) : t[i - 1]!;
}

/** The most characters other than letters and digits between a phrase's words. */
const GAP_MAX = 20;

/** Where the part after a space starts, given where the part before it ended; -1 when they aren't apart. */
function afterGap(t: string, end: number, part: string): number {
  if (!isWord(charAt(part, 0))) return t[end] === " " ? end + 1 : -1;
  let i = end;
  for (let c = charAt(t, i); c && !isWord(c) && i - end < GAP_MAX; c = charAt(t, i)) i += c.length;
  return i > end && isWord(charAt(t, i)) ? i : -1;
}

export type Phrase = { value: string; wholeWords: boolean; matchCase: boolean };

/** Whether the text holds the phrase. Whole words: the phrase isn't part of a longer word. */
export function hasPhrase(hay: Haystack, p: Phrase): boolean {
  const t = p.matchCase ? hay.exact : hay.folded;
  const needle = p.matchCase ? asTyped(p.value).normalize("NFC") : folded(asTyped(p.value));
  if (!needle) return false;
  const parts = needle.split(" ");
  const first = parts[0]!;
  const startsWord = p.wholeWords && isBounded(charAt(first, 0));
  const endsWord = p.wholeWords && isBounded(charBefore(needle, needle.length));
  for (let from = t.indexOf(first); from >= 0; from = t.indexOf(first, from + 1)) {
    if (startsWord && isBounded(charBefore(t, from))) continue;
    let end = from + first.length;
    for (let k = 1; end >= 0 && k < parts.length; k++) {
      const start = afterGap(t, end, parts[k]!);
      end = start >= 0 && t.startsWith(parts[k]!, start) ? start + parts[k]!.length : -1;
    }
    if (end >= 0 && !(endsWord && isBounded(charAt(t, end)))) return true;
  }
  return false;
}
