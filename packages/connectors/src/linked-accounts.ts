import { registrableDomain } from "./hosts.ts";

/*
 * A page with no feed of its own often links to where its author does publish: a creator's site to their YouTube channel, a
 * band's site to its Instagram. Those links are read from the page and from its own scripts, as text, and only links to an
 * account (a channel, a profile, a publication, a show) on a service PURSS follows count; a single video or post never does, so
 * an embedded clip doesn't make its channel a suggestion.
 *
 * A site also links to accounts that aren't its own (a friend's channel, a sponsor, a label), and offering those as the site's
 * would mislead. An account is offered only when the page vouches for it (`rel="me"`, or the `sameAs` of the structured data
 * about the site itself) or its name is the site's: the account's handle or title and the site's domain or name, written without
 * spaces and signs, the same, or the one the other's first words (`hankgreen.com` and "Hank Green", `bbnomula.com` and "bbno$",
 * `kurzgesagt.org` and "Kurzgesagt – In a Nutshell"). A front page's title stands for the site's name when it gives none.
 */

export type AccountLink = { url: string; vouched: boolean };

/** How many account links are looked up, and how many are offered. */
export const LINKED_CHECKS = 8;
export const LINKED_OFFERED = 4;

/** An address written out in text, also as a script escapes it (`https:\/\/…`). */
const ABSOLUTE_URL = /https?:(?:\\?\/){2}(?:[^\s"'<>`\\)\]}]|\\\/)+/gi;

/** Words a page's title is often made of that say nothing about whose page it is. */
const GENERIC = new Set(["home", "homepage", "welcome", "official", "officialsite", "officialwebsite", "website", "site", "blog", "news", "index", "main", "page", "about", "music", "shop", "store"]);

const compact = (s: string): string => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The account a link names, written one way, or null for anything else (a video, a post, a page of the service, another site). */
export function accountUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.replace(/\\\//g, "/").replace(/&amp;/g, "&"));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const h = u.hostname.toLowerCase().replace(/^(?:www|m)\./, "");
  const s = u.pathname.split("/").filter(Boolean);
  const one = s.length === 1 ? s[0]! : null;
  const name = /^[A-Za-z0-9._-]{2,60}$/;
  if (h === "youtube.com") {
    if (one?.startsWith("@") && name.test(one.slice(1))) return `https://www.youtube.com/${one}`;
    if ((s[0] === "channel" && /^UC[\w-]{22}$/.test(s[1] ?? "")) || ((s[0] === "c" || s[0] === "user") && name.test(s[1] ?? ""))) return `https://www.youtube.com/${s[0]}/${s[1]}`;
    return null;
  }
  if (h.endsWith(".substack.com") && s.length === 0) return `https://${h}/`;
  if (h === "substack.com") return one?.startsWith("@") && name.test(one.slice(1)) ? `https://substack.com/${one}` : null;
  if (h === "bsky.app") return s[0] === "profile" && s.length === 2 && /^[a-z0-9.:-]{3,253}$/i.test(s[1]!) ? `https://bsky.app/profile/${s[1]!.toLowerCase()}` : null;
  if (h === "medium.com") return one?.startsWith("@") && name.test(one.slice(1)) ? `https://medium.com/${one}` : null;
  if (h.endsWith(".medium.com") || h.endsWith(".tumblr.com") || h.endsWith(".bandcamp.com")) return s.length === 0 && !/^(?:www|help|policy|blog|daily)\./.test(h) ? `https://${h}/` : null;
  if (h === "instagram.com") return one && name.test(one) && !INSTAGRAM_PAGES.has(one.toLowerCase()) ? `https://www.instagram.com/${one.toLowerCase()}/` : null;
  if (h === "t.me") return one && /^[A-Za-z][\w]{3,31}$/.test(one) ? `https://t.me/${one}` : null;
  if (h === "soundcloud.com") return one && name.test(one) && !SOUNDCLOUD_PAGES.has(one.toLowerCase()) ? `https://soundcloud.com/${one.toLowerCase()}` : null;
  if (h === "twitch.tv") return one && /^\w{3,25}$/.test(one) && !TWITCH_PAGES.has(one.toLowerCase()) ? `https://www.twitch.tv/${one.toLowerCase()}` : null;
  if (h === "podcasts.apple.com") {
    // A show (…/podcast/<name>/id<number>), not one of its episodes (?i=).
    const at = s.indexOf("podcast");
    return at >= 0 && /^id\d{3,15}$/.test(s[s.length - 1] ?? "") && s.length - at <= 3 && !u.searchParams.has("i") ? `https://podcasts.apple.com/${s.join("/")}` : null;
  }
  return null;
}

const INSTAGRAM_PAGES = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "about", "legal", "direct", "developer", "web"]);
const SOUNDCLOUD_PAGES = new Set(["discover", "search", "upload", "you", "stream", "pages", "charts", "mobile", "terms-of-use"]);
const TWITCH_PAGES = new Set(["directory", "videos", "search", "settings", "downloads", "jobs", "p", "store", "turbo"]);

/** A fediverse profile a page vouches for with `rel="me"` (`https://server/@name`); other sites' profiles aren't read. */
function vouchedProfileUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    const s = u.pathname.split("/").filter(Boolean);
    return u.protocol === "https:" && s.length === 1 && /^@\w{1,30}$/.test(s[0]!) ? `https://${u.hostname.toLowerCase()}/${s[0]}` : null;
  } catch {
    return null;
  }
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
};

/**
 * The `sameAs` addresses of the structured data (JSON-LD) about the site itself: a top-level entity, and in a `@graph` the
 * website and the entities it names as its publisher, author or owner. Any other entity (an article's author, an event's
 * performer, inline or as a node of the graph) is someone else, and its accounts aren't vouched for.
 */
function sameAs(html: string): string[] {
  const out: string[] = [];
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const take = (node: Record<string, unknown> | null) => {
    for (const a of list(node?.sameAs)) if (typeof a === "string" && out.length < 50) out.push(a);
  };
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      data = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    for (const top of list(data).map(obj)) {
      if (!top) continue;
      take(top);
      const graph = list(top["@graph"]).map(obj).filter((n) => n !== null);
      const sites = graph.filter((n) => list(n["@type"]).some((t) => typeof t === "string" && /^(?:https?:\/\/schema\.org\/)?WebSite$/.test(t)));
      const owners = new Set<string>();
      for (const site of sites) {
        take(site);
        for (const key of ["publisher", "author", "creator", "copyrightHolder", "about"]) {
          for (const ref of list(site[key])) {
            const id = typeof ref === "string" ? ref : obj(ref)?.["@id"];
            if (typeof id === "string") owners.add(id);
            else take(obj(ref));
          }
        }
      }
      for (const n of graph) if (typeof n["@id"] === "string" && owners.has(n["@id"]) && !sites.includes(n)) take(n);
    }
  }
  return out;
}

/** The account links of a page and its scripts, those it vouches for first, then in the order they appear; each once. */
export function accountLinks(html: string, scriptTexts: readonly string[], pageUrl: string): AccountLink[] {
  const found = new Map<string, AccountLink>();
  const add = (raw: string, vouched: boolean) => {
    let abs: string;
    try {
      abs = new URL(raw.replace(/\\\//g, "/").replace(/&amp;/g, "&"), pageUrl).href;
    } catch {
      return;
    }
    const url = accountUrl(abs) ?? (vouched ? vouchedProfileUrl(abs) : null);
    if (!url) return;
    const known = found.get(url);
    if (!known) found.set(url, { url, vouched });
    else if (vouched) known.vouched = true;
  };
  for (const m of html.matchAll(/<(?:a|link)\b[^>]*>/gi)) {
    const href = attr(m[0], "href");
    if (!href) continue;
    add(href, /(?:^|\s)me(?:\s|$)/i.test(attr(m[0], "rel") ?? ""));
  }
  for (const a of sameAs(html)) add(a, true);
  for (const text of [html, ...scriptTexts]) for (const m of text.matchAll(ABSOLUTE_URL)) add(m[0], false);
  const all = [...found.values()];
  return [...all.filter((a) => a.vouched), ...all.filter((a) => !a.vouched)];
}

/**
 * What a site says it is called: the site name its page gives (`og:site_name`, `application-name`), or, when it gives none and
 * the page is the front page (no query but tracking parameters), the parts of its title. A title deeper in a site names that page (an event, a guest), not the site.
 */
export function siteNames(html: string, pageUrl: string): string[] {
  const names: string[] = [];
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const key = (attr(m[0], "property") ?? attr(m[0], "name") ?? "").toLowerCase();
    if (key === "og:site_name" || key === "application-name") names.push(decode(attr(m[0], "content") ?? ""));
  }
  if (names.some((n) => n.trim())) return names;
  let front = false;
  try {
    // A front page chosen by a query (`/?p=123`) is another page; only tracking parameters leave it the front page.
    const u = new URL(pageUrl);
    front = /^\/(?:index\.\w+)?$/.test(u.pathname) && [...u.searchParams.keys()].every((k) => /^(?:utm_\w+|fbclid|gclid|ref)$/i.test(k));
  } catch {
    // An address that isn't one has no front page.
  }
  const title = /<title\b[^>]*>([^<]{1,300})<\/title>/i.exec(html)?.[1];
  return front && title ? decode(title).split(/\s+[|·•–—:-]\s+/) : [];
}

const decode = (s: string): string => s.replace(/&amp;/g, "&").replace(/&#0*36;|&dollar;/g, "$").replace(/&#x?[0-9a-f]+;|&[a-z]+;/gi, " ");

/** The forms of a site's name an account's name is compared with: its domain's own label and the names it gives itself. */
export function siteKeys(pageUrl: string, names: readonly string[]): string[] {
  const keys = new Set<string>();
  try {
    const host = new URL(pageUrl).hostname;
    const label = (registrableDomain(host) ?? host).split(".")[0] ?? "";
    keys.add(compact(label));
  } catch {
    // An address that isn't one has no domain to compare.
  }
  for (const n of names) keys.add(compact(n));
  return [...keys].filter((k) => k.length >= 4 && !GENERIC.has(k));
}

/** The handle an account's address carries (`@hankschannel`, `bbnomula`, `name.bsky.social`), or null. */
function handleOf(url: string): string | null {
  const u = new URL(url);
  const s = u.pathname.split("/").filter(Boolean);
  if (u.hostname.endsWith(".substack.com") || u.hostname.endsWith(".medium.com") || u.hostname.endsWith(".tumblr.com") || u.hostname.endsWith(".bandcamp.com")) return u.hostname.split(".")[0]!;
  if (u.hostname === "bsky.app") return (s[1] ?? "").replace(/\.bsky\.social$/, "");
  if (u.hostname === "podcasts.apple.com") return s[s.length - 2] ?? null;
  if (s[0] === "channel") return null;
  return (s[s.length - 1] ?? "").replace(/^@/, "") || null;
}

/** A name written without spaces and signs, and its first words likewise ("Kurzgesagt – In a Nutshell": `kurzgesagt`, `kurzgesagtin`, …). */
function leadingForms(name: string): string[] {
  const words = name.split(/\s+/).map(compact).filter(Boolean);
  return words.map((_, i) => words.slice(0, i + 1).join(""));
}

/**
 * Whether an account is the site's own by name: its handle or title is one of the site's keys, or its title's first words are, or
 * a site name's first words are its handle or title. Never a part of a word: "Time" isn't "The New York Times".
 */
export function namedLikeSite(accountUrl: string, accountTitle: string, keys: readonly string[], names: readonly string[] = []): boolean {
  const ok = (n: string) => n.length >= 4 && !GENERIC.has(n);
  const account = [compact(accountTitle), compact(handleOf(accountUrl) ?? "")].filter(ok);
  const accountLeads = leadingForms(accountTitle).filter(ok);
  const siteLeads = names.flatMap(leadingForms).filter(ok);
  return accountLeads.some((n) => keys.includes(n)) || account.some((n) => keys.includes(n) || siteLeads.includes(n));
}
