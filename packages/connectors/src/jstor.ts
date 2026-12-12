import { normalIssn } from "./journals.ts";
import { hostOf, segmentsOf } from "./services.ts";

/*
 * JSTOR: its pages answer automated readers with a challenge, and it publishes no feeds. A journal's address carries only JSTOR's
 * own code for it (`/journal/jamerfolk`), so the journal's ISSNs come from JSTOR's public title list (KBART), which names each
 * journal's address, ISSNs and publisher. An article's address (`/stable/541471`) is its DOI under JSTOR's prefix 10.2307
 * (journals.ts), or carries the DOI itself (`/stable/10.1086/…`).
 */

export const JSTOR_TITLES_URL = "https://www.jstor.org/kbart/collections/all-archive-titles";
/** The list is about 2.5 MB. */
export const JSTOR_TITLES_MAX_BYTES = 8 * 1024 * 1024;

const CODE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isJstorHost(h: string): boolean {
  return h === "jstor.org" || h === "www.jstor.org";
}

/** JSTOR's code for the journal a journal page is about (`/journal/jamerfolk`), or null. */
export function jstorJournalCode(url: URL): string | null {
  if (!isJstorHost(hostOf(url))) return null;
  const s = segmentsOf(url);
  const code = s[0] === "journal" ? (s[1] ?? "").toLowerCase() : "";
  return CODE.test(code) ? code : null;
}

export type JstorJournal = { title: string; publisher: string | null; issns: string[] };

/** Read JSTOR's title list (tab-separated, KBART): each journal by its code, with its ISSNs, print first. */
export function readJstorTitles(text: string): Map<string, JstorJournal> {
  const titles = new Map<string, JstorJournal>();
  const lines = text.split(/\r?\n/);
  const head = (lines[0] ?? "").split("\t");
  const col = (name: string) => head.indexOf(name);
  const [title, print, online, url, publisher] = [col("publication_title"), col("print_identifier"), col("online_identifier"), col("title_url"), col("publisher_name")];
  if (title < 0 || print < 0 || online < 0 || url < 0) return titles;
  for (const line of lines.slice(1)) {
    const f = line.split("\t");
    const code = /^https?:\/\/(?:www\.)?jstor\.org\/journal\/([^/?#\s]+)\/?$/i.exec(f[url] ?? "")?.[1]?.toLowerCase();
    if (!code || !CODE.test(code)) continue;
    const issns = [f[print], f[online]].map((v) => normalIssn(v ?? "")).filter((v): v is string => !!v);
    const known = titles.get(code);
    if (known) {
      for (const issn of issns) if (!known.issns.includes(issn)) known.issns.push(issn);
      continue;
    }
    const name = (f[title] ?? "").trim().slice(0, 300);
    if (name) titles.set(code, { title: name, publisher: publisher >= 0 ? (f[publisher] ?? "").trim().slice(0, 200) || null : null, issns });
  }
  return titles;
}

/** How long the list is kept once read, and how long a failure to read it stops it being asked for again. */
const KEEP_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

type Held = { at: number; titles: Map<string, JstorJournal> | null; pending?: Promise<Map<string, JstorJournal> | null> };

/** Kept per fetcher, so that a test's fetcher never sees another's list. */
const held = new WeakMap<object, Held>();

/** JSTOR's title list, read once a day; null while it can't be read. `read` fetches and parses it. */
export async function jstorTitles(key: object, read: () => Promise<Map<string, JstorJournal> | null>, now = Date.now()): Promise<Map<string, JstorJournal> | null> {
  const h = held.get(key);
  if (h?.pending) return (await h.pending) ?? h.titles;
  if (h && now - h.at < KEEP_MS) return h.titles;
  const pending = read().catch(() => null);
  held.set(key, { at: now, titles: h?.titles ?? null, pending });
  const titles = await pending;
  // A list that can't be read now keeps the one read before, and is asked for again after RETRY_MS.
  held.set(key, titles ? { at: now, titles } : { at: now - KEEP_MS + RETRY_MS, titles: h?.titles ?? null });
  return titles ?? h?.titles ?? null;
}
