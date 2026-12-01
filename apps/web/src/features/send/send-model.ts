import type { NotificationDTO, SendCardContent, SendKind, SendPersonDTO, SendStatusDTO, SendabilityDTO } from "@purss/domain";

/*
 * Send's rules that need no page: which options Share offers and why one isn't available, the request id of one pressing of Send,
 * the suggestions under the address box, what a card offers its receiver, and how the page a link in an email opens reads its token.
 */

/** What Send is opened for: an item, a source, or a published page (`id` is the publication's). `copyUrl` is the address Copy link copies. */
export type SendTarget = { kind: SendKind; id: string; name: string; copyUrl: string | null; iconUrl: string | null };

/** What Share… is opened for: an item or a source, or a basket or collection (whose published page is what Send sends). */
export type ShareTarget =
  | { kind: "item" | "source"; id: string; name: string; copyUrl: string | null; iconUrl: string | null }
  | { kind: "basket" | "collection"; id: string; name: string };

// ---------- Share: what to offer, and why not

export type WhyKey = "off" | "noMail" | "hold" | "unconfirmed" | "paused" | "private" | "noPublicLink" | "notPublished" | "gone" | "offline";

const UNAVAILABLE: Record<NonNullable<SendStatusDTO["unavailable"]>, WhyKey> = { off: "off", no_mail: "noMail", hold: "hold", unconfirmed: "unconfirmed", paused: "paused" };
const BLOCKED: Record<NonNullable<SendabilityDTO["blocked"]>, WhyKey> = { private: "private", no_public_link: "noPublicLink", not_published: "notPublished", gone: "gone" };

export type SendOffer = { state: "loading" } | { state: "failed" } | { state: "ready" } | { state: "why"; why: WhyKey };

/**
 * Whether Send can be offered. `sendability` is null when there is nothing to ask about (a basket or collection that isn't published),
 * undefined while it is on its way. Offline comes first: nothing is queued to send later.
 */
export function sendOffer(i: { online: boolean; status: SendStatusDTO | undefined; sendability: SendabilityDTO | null | undefined; failed: boolean }): SendOffer {
  if (!i.online) return { state: "why", why: "offline" };
  if (i.failed) return { state: "failed" };
  if (!i.status) return { state: "loading" };
  if (i.status.unavailable) return { state: "why", why: UNAVAILABLE[i.status.unavailable] };
  if (i.sendability === null) return { state: "why", why: "notPublished" };
  if (!i.sendability) return { state: "loading" };
  if (!i.sendability.sendable) return { state: "why", why: i.sendability.blocked ? BLOCKED[i.sendability.blocked] : "gone" };
  return { state: "ready" };
}

/** The address Copy link copies, as long as it is a web address; null when there is none to offer. */
export function copyableLink(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === "http:" || u.protocol === "https:" ? u.href : null; } catch { return null; }
}

// ---------- the Send dialog

/** One id for one pressing of Send: base64url of 16 random bytes, the shape the server asks for. */
export function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What makes two requests the same send. The server compares its own cleaned copy, so this only has to change when the person changes something. */
export function sendFingerprint(i: { kind: SendKind; targetId: string; address: string; note: string }): string {
  return JSON.stringify([i.kind, i.targetId, i.address.trim().toLowerCase(), i.note.trim()]);
}

/**
 * The request id to send with. A double tap, or a retry of what failed, keeps it (so it is one send); a changed address or note starts
 * another, because the server refuses a changed request under an id it has already seen.
 */
export function requestIdFor(prev: { id: string; fingerprint: string } | null, fingerprint: string, make: () => string = newRequestId): { id: string; fingerprint: string } {
  return prev && prev.fingerprint === fingerprint ? prev : { id: make(), fingerprint };
}

const PART = String.raw`[^\s@<>(),;:"\\\[\]]`;
const ADDRESS = new RegExp(`^${PART}{1,64}@${PART}+\\.${PART}{2,}$`);

/** One email address, in shape. The server decides whether it is good; this only keeps Send shut until there is something that could be. */
export function looksLikeAddress(raw: string): boolean {
  const a = raw.trim();
  return a.length <= 254 && ADDRESS.test(a) && !a.includes("..");
}

/** Remembered addresses that fit what is typed, those that start with it first; the one typed in full isn't offered back. */
export function suggestionsFor(people: readonly SendPersonDTO[], typed: string, limit = 6): SendPersonDTO[] {
  const q = typed.trim().toLowerCase();
  if (!q) return people.slice(0, limit);
  const fits = people.filter((p) => p.address.includes(q) && p.address !== q);
  return [...fits.filter((p) => p.address.startsWith(q)), ...fits.filter((p) => !p.address.startsWith(q))].slice(0, limit);
}

/** Where the highlight goes after an arrow key in the suggestions: none moves to the first (Down) or the last (Up), and it wraps. */
export function stepActive(active: number, count: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  if (active < 0 || active >= count) return step === 1 ? 0 : count - 1;
  return (active + step + count) % count;
}

/** How many characters of a note are left, only once that is worth saying. */
export function charactersLeft(used: number, max: number, from = 40): number | null {
  const left = max - used;
  return left <= from ? Math.max(0, left) : null;
}

// ---------- what a card offers

/** What the main button of a card does: keep it (an item or a published page), follow it (a source), or nothing (nothing to act on). */
export function cardAction(card: Pick<SendCardContent, "kind" | "url" | "followAddress">): "keep" | "follow" | null {
  if (card.kind === "source") return card.followAddress ? "follow" : null;
  return card.url ? "keep" : null;
}

/** The deep link that opens the ordinary Keep or Add source dialog for this card, with nothing of the send in it. */
export function cardDeepLink(card: Pick<SendCardContent, "kind" | "title" | "url" | "followAddress">): { dialog: "keep" | "add"; url: string; title?: string } | null {
  const action = cardAction(card);
  if (action === "follow") return { dialog: "add", url: card.followAddress! };
  if (action === "keep") return { dialog: "keep", url: card.url!, title: card.title.slice(0, 300) };
  return null;
}

/** The path to come back to after signing in: Home with that dialog open. Null when it would be too long to carry. */
export function deepLinkPath(link: { dialog: string; url: string; title?: string }): string | null {
  const q = new URLSearchParams({ dialog: link.dialog, url: link.url });
  if (link.title) q.set("title", link.title);
  const path = `/?${q.toString()}`;
  return path.length <= 3900 ? path : null;
}

/** The bell lists cards that wait for a look first, in the order they came, then everything else in its order. */
export function pinnedFirst<T extends Pick<NotificationDTO, "pinned">>(list: readonly T[]): { pinned: T[]; rest: T[] } {
  return { pinned: list.filter((n) => n.pinned), rest: list.filter((n) => !n.pinned) };
}

// ---------- /app/sent: the link in an email

/** What the server issues: 32 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** The token in an address's fragment, or null when it holds none. */
export function tokenFromHash(hash: string): string | null {
  const t = hash.startsWith("#") ? hash.slice(1) : hash;
  return TOKEN.test(t) ? t : null;
}

export type SentLocation = { pathname: string; search: string; hash: string };

/**
 * Read the token out of the fragment of /sent and remove the whole fragment from the address before anything else runs, so the token
 * is never in the history, in a bookmark, in `next` or in a reload. Returns the token (null when there was none or this isn't that page);
 * the caller keeps it in memory and nowhere else.
 */
export function captureFragment(at: SentLocation, replace: (url: string) => void, isSentPath: (pathname: string) => boolean): string | null {
  if (!isSentPath(at.pathname) || !at.hash) return null;
  const token = tokenFromHash(at.hash);
  replace(`${at.pathname}${at.search}`);
  return token;
}
