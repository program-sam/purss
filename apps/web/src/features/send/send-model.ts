import type { NotificationDTO, SendBlockDTO, SendCardContent, SendKind, SendPeopleDTO, SendPersonDTO, SendStatusDTO, SendabilityDTO } from "@purss/domain";

/*
 * Send's rules that need no page: which options Share offers and why one isn't available, the request id of one pressing of Send,
 * the suggestions under the address box, what a card offers its receiver, and how the page a link in an email opens reads its token.
 */

/** What Send is opened for: an item or a source. `copyUrl` is the address Copy link copies. */
export type SendTarget = { kind: SendKind; id: string; name: string; copyUrl: string | null; iconUrl: string | null };

/** What Share is opened for: an item or a source (Send and Copy original link), or a basket or collection (Publish and Copy published link). */
export type ShareTarget =
  | { kind: "item" | "source"; id: string; name: string; copyUrl: string | null; iconUrl: string | null }
  | { kind: "basket" | "collection"; id: string; name: string };

// ---------- Share: what to offer, and why not

export type WhyKey = "off" | "noMail" | "hold" | "unconfirmed" | "paused" | "private" | "noPublicLink" | "gone" | "offline";

const UNAVAILABLE: Record<NonNullable<SendStatusDTO["unavailable"]>, WhyKey> = { off: "off", no_mail: "noMail", hold: "hold", unconfirmed: "unconfirmed", paused: "paused" };
const BLOCKED: Record<NonNullable<SendabilityDTO["blocked"]>, WhyKey> = { private: "private", no_public_link: "noPublicLink", gone: "gone" };

export type SendOffer = { state: "loading" } | { state: "failed" } | { state: "ready" } | { state: "why"; why: WhyKey };

/** Whether Send can be offered. `sendability` is undefined while it is on its way. Offline comes first: nothing is queued to send later. */
export function sendOffer(i: { online: boolean; status: SendStatusDTO | undefined; sendability: SendabilityDTO | undefined; failed: boolean }): SendOffer {
  if (!i.online) return { state: "why", why: "offline" };
  if (i.failed) return { state: "failed" };
  if (!i.status) return { state: "loading" };
  if (i.status.unavailable) return { state: "why", why: UNAVAILABLE[i.status.unavailable] };
  if (!i.sendability) return { state: "loading" };
  if (!i.sendability.sendable) return { state: "why", why: i.sendability.blocked ? BLOCKED[i.sendability.blocked] : "gone" };
  return { state: "ready" };
}

/** The address Copy link copies, as long as it is a web address; null when there is none to offer. */
export function copyableLink(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === "http:" || u.protocol === "https:" ? u.href : null; } catch { return null; }
}

/**
 * The Copy row of Share. An item or a source always has one: when it has no address to copy (an episode whose feed gives only its audio file,
 * a source with no site) the row stays and its button is unavailable, with the reason. A basket or collection has one once it is published.
 */
export function copyRow(i: { own: boolean; ownUrl: string | null | undefined; pageUrl: string | null | undefined; live: boolean }): { kind: "original" | "published"; url: string | null } | null {
  if (i.own) return { kind: "original", url: copyableLink(i.ownUrl) };
  const url = i.live ? copyableLink(i.pageUrl) : null;
  return url ? { kind: "published", url } : null;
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

/** Remembered addresses that fit what is typed, those that start with it first; the one typed in full isn't offered back, and nothing typed offers nothing. */
export function suggestionsFor(people: readonly SendPersonDTO[], typed: string, limit = 6): SendPersonDTO[] {
  const q = typed.trim().toLowerCase();
  if (!q) return [];
  const fits = people.filter((p) => p.address.includes(q) && p.address !== q);
  return [...fits.filter((p) => p.address.startsWith(q)), ...fits.filter((p) => !p.address.startsWith(q))].slice(0, limit);
}

/** Where the highlight goes after an arrow key in the suggestions: none moves to the first (Down) or the last (Up), and it wraps. */
export function stepActive(active: number, count: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  if (active < 0 || active >= count) return step === 1 ? 0 : count - 1;
  return (active + step + count) % count;
}

/** Where the highlight is in the suggestions: a remembered address (by its id, so a list that changes under it keeps the highlight on the same address), and in its row the address (0) or its remove button (1). */
export type Highlight = { id: string; cell: 0 | 1 } | null;

/** The row the highlight is on, or -1 when there is none or its address is no longer listed. */
export function highlightedRow(rows: readonly { id: string }[], highlight: Highlight): number {
  return highlight ? rows.findIndex((r) => r.id === highlight.id) : -1;
}

/**
 * Where an arrow key takes the highlight. Up and Down move between rows (and wrap), landing on the address; Right reaches the row's remove
 * button and Left goes back. With nothing highlighted (or its address gone) only Up and Down start it, so Left and Right still move the caret in the field.
 */
export function moveHighlight(rows: readonly { id: string }[], highlight: Highlight, key: "ArrowDown" | "ArrowUp" | "ArrowRight" | "ArrowLeft"): Highlight {
  if (!rows.length) return null;
  const at = highlightedRow(rows, highlight);
  if (key === "ArrowDown" || key === "ArrowUp") return { id: rows[stepActive(at, rows.length, key === "ArrowDown" ? 1 : -1)]!.id, cell: 0 };
  return at < 0 ? null : { id: rows[at]!.id, cell: key === "ArrowRight" ? 1 : 0 };
}

/** The people left once one is removed (`id`), or all of them (`null`): what the list shows at once, before it is asked for again. */
export function withoutPerson(data: SendPeopleDTO | undefined, id: string | null): SendPeopleDTO | undefined {
  return data && { ...data, people: id === null ? [] : data.people.filter((p) => p.id !== id) };
}
/** The blocked senders left once one is unblocked. */
export function withoutBlock(blocks: SendBlockDTO[] | undefined, id: string): SendBlockDTO[] | undefined {
  return blocks?.filter((b) => b.id !== id);
}

/** How many characters of a note are left, only in its last `from`. */
export function charactersLeft(used: number, max: number, from = 20): number | null {
  const left = max - used;
  return left <= from ? Math.max(0, left) : null;
}

// ---------- what a card offers

/** What the main button of a card does: keep it (an item), follow it (a source), or nothing (nothing to act on). */
export function cardAction(card: Pick<SendCardContent, "kind" | "url" | "followAddress">): "keep" | "follow" | null {
  if (card.kind === "source") return card.followAddress ? "follow" : null;
  return card.url ? "keep" : null;
}

/** What a button of a card opens, as the popup the app already has: Keep this page, or Add source with the lookup started. Made from the card as it is in memory. */
export type CardOpens =
  | { kind: "keep-page"; url: string; title: string }
  | { kind: "add-source"; url: string; entry: "shared-link"; lookup: true };

/**
 * The popup the card's main button opens (`main`), or the one its source's name opens (`source`, for an item that can be followed); null when
 * there is nothing to open. Nothing of the card is put in an address: the dialogs are opened from memory, so no length or sign-in can lose it.
 */
export function cardOpens(card: Pick<SendCardContent, "kind" | "title" | "url" | "followAddress">, which: "main" | "source"): CardOpens | null {
  const follow = (url: string): CardOpens => ({ kind: "add-source", url, entry: "shared-link", lookup: true });
  if (which === "source") return card.kind === "item" && card.followAddress ? follow(card.followAddress) : null;
  const action = cardAction(card);
  if (action === "follow") return follow(card.followAddress!);
  if (action === "keep") return { kind: "keep-page", url: card.url!, title: card.title.slice(0, 300) };
  return null;
}

/**
 * Which parts of the Send section of Settings show. Where this PURSS has no Send (off, or no email set up) the switches go, but the addresses
 * already remembered and the senders already blocked stay with their Forget and Unblock for as long as there are any: they are the person's
 * data, kept whether or not Send runs.
 */
export function settingsParts(i: { unavailable: SendStatusDTO["unavailable"] | undefined; remember: boolean; people: number; blocks: number }): { toggles: boolean; addresses: boolean; blocked: boolean } {
  const here = i.unavailable !== "off" && i.unavailable !== "no_mail";
  return { toggles: here, addresses: here ? i.remember : i.people > 0, blocked: here || i.blocks > 0 };
}

/** What the page a link in an email opens offers, and how each action goes: as a popup on Home (signed in) or through plain sign-in (signed out). */
export type PageActions = { main: { action: "keep" | "follow"; how: "dialog" | "sign-in" } | null; source: "dialog" | "sign-in" | null };

/** The main action of a card and, for an item that can be followed, its second: following the source. A signed-out visitor loses neither; both lead to signing in. */
export function pageActions(card: Pick<SendCardContent, "kind" | "title" | "url" | "followAddress">, signedIn: boolean): PageActions {
  const how = signedIn ? "dialog" : "sign-in";
  const action = cardAction(card);
  return { main: action ? { action, how } : null, source: cardOpens(card, "source") ? how : null };
}

/** The bell lists cards that wait for a look first, in the order they came, then everything else in its order. */
export function pinnedFirst<T extends Pick<NotificationDTO, "pinned">>(list: readonly T[]): { pinned: T[]; rest: T[] } {
  return { pinned: list.filter((n) => n.pinned), rest: list.filter((n) => !n.pinned) };
}
