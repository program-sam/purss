import { registrableDomain } from "./hosts.ts";

/*
 * A page with no feed of its own often links to where its author does publish: a creator's site to their YouTube channel, a
 * band's site to its Instagram. Those links are read from the page and from its own scripts, as text, and only links to an
 * account (a channel, a profile, a publication, a show) on a service PURSS follows count; a single video or post never does, so
 * an embedded clip doesn't make its channel a suggestion.
 *
 * A site also links to accounts that aren't its own (a friend's channel, a sponsor, a label), and offering those as the site's
 * would mislead. An account is offered only when the page vouches for it (`rel="me"`, or the `sameAs` of its structured data)
 * or its name is the site's: the account's handle or title and the site's domain, name or title, written without spaces and
 * signs, the one containing the other (`hankgreen.com` and "Hank Green", `bbnomula.com` and "bbno$").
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
 * The `sameAs` addresses of the page's structured data (JSON-LD) about itself: its top-level entities and those of its
 * `@graph`. A nested entity (an article's author, an event's performer) is someone else, and its accounts aren't vouched for.
 */
function sameAs(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      data = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    const tops = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
    for (const top of tops(data)) {
      if (!top || typeof top !== "object") continue;
      const graph = (top as Record<string, unknown>)["@graph"];
      for (const node of [top, ...(graph ? tops(graph) : [])]) {
        const x = node && typeof node === "object" ? (node as Record<string, unknown>).sameAs : undefined;
        for (const a of tops(x)) if (typeof a === "string" && out.length < 50) out.push(a);
      }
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

/** What a page says it is called: its site name and the parts of its title. */
export function siteNames(html: string): string[] {
  const names: string[] = [];
  const title = /<title\b[^>]*>([^<]{1,300})<\/title>/i.exec(html)?.[1];
  if (title) names.push(...decode(title).split(/\s+[|·•–—:-]\s+/));
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const key = (attr(m[0], "property") ?? attr(m[0], "name") ?? "").toLowerCase();
    if (key === "og:site_name" || key === "application-name") names.push(decode(attr(m[0], "content") ?? ""));
  }
  return names;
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

/** Whether an account is the site's own by name: its handle or title and one of the site's keys, the one containing the other. */
export function namedLikeSite(accountUrl: string, accountTitle: string, keys: readonly string[]): boolean {
  const names = [compact(accountTitle), compact(handleOf(accountUrl) ?? "")].filter((n) => n.length >= 4 && !GENERIC.has(n));
  return names.some((n) => keys.some((k) => n.includes(k) || k.includes(n)));
}
