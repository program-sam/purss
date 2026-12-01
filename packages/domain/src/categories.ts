/*
 * The categories a feed gives its posts, as people see and compare them. Feeds write one category in several ways ("BOOK REVIEW",
 * "Book Review"), so spellings that differ only in case are one category, shown in one standard form.
 */

/** A text without its case. By way of capitals: "ı" and "ß" then compare as the "I" and "SS" they are written with there, and "ẞ" as "ß". */
export const foldCase = (text: string): string => text.toLowerCase().toUpperCase().toLowerCase();

/** A value as it is compared: case, Unicode form and runs of spaces don't count. */
export function caselessKey(value: string): string {
  return foldCase(value.normalize("NFC").replace(/\s+/g, " ").trim()).normalize("NFC");
}

/** Joining words that stay lowercase inside a name: English, Dutch, German, French, Spanish, Italian and Portuguese. */
const JOINING = new Set(("a an and as at by for from in of on or the to vs with de den der des di du e el en et het la las le les los met "
  + "o op os te um und van von voor y").split(" "));
/** Scripts in which every small letter has one capital; others (Georgian, for one) are left as they are. */
const SMALL = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}]$/u;
const WORD = /[\p{L}\p{M}\p{N}'’.]+/gu;

function capitalised(word: string): string {
  const first = [...word][0]!;
  const upper = SMALL.test(first) ? first.toUpperCase() : first;
  return [...upper].length === 1 ? upper + word.slice(first.length) : word;
}

const isAllCapitals = (s: string) => /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
const isOneShortWord = (s: string) => /^[\p{L}\p{N}]{1,4}$/u.test(s);

/** A category in its standard form: each word starts with a capital. Names written with capitals inside (iPhone, cs.AI) and short acronyms (NASA) stay. */
export function categoryName(value: string): string {
  let text = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (isAllCapitals(text) && !isOneShortWord(text)) text = text.toLowerCase();
  return text.replace(WORD, (word, at: number) => {
    if (/\p{Lu}/u.test(word)) return word;
    return at > 0 && JOINING.has(word) && text[at - 1] === " " ? word : capitalised(word);
  });
}

/** How much a spelling says about a category's capitals: some, only an acronym's, none. */
function spelled(value: string): number {
  if (isAllCapitals(value)) return isOneShortWord(value) ? 1 : 0;
  return /\p{Lu}/u.test(value) ? 2 : 0;
}

/** The name shown for spellings of one category, each with how often it is used. */
export function nameOfSpellings(spellings: ReadonlyMap<string, number>): string {
  const best = [...spellings].sort(([a, n], [b, m]) => spelled(b) - spelled(a) || m - n || (a < b ? -1 : 1))[0]!;
  return categoryName(best[0]);
}
