import { bridgeTargetForPage, hostnameVerdict, isBlockedPort, isForbiddenLiteralHost, mayBeCredentialParam, parseBridgeDescriptor } from "@purss/connectors";
import { initialsFor } from "@purss/domain";
import type { SendCardContent, SendKind } from "@purss/domain";
import type { App } from "../app.ts";
import { cleanText } from "./send-text.ts";
import { shownTitle } from "./content.ts";
import { canPublish, projection } from "./publications.ts";
import { publicLink } from "./public-pages.ts";
import { server } from "@purss/translations/server";

/*
 * What can be sent, and the card made of it. The card is projected on the server from the sender's own ids, from an explicit list
 * of public fields: the title, a short summary, the source's name and colour, the item's own address and the address that follows its
 * source. Nothing a person added privately (notes, reading state, readable copies, highlights) is ever in it. Private sources and
 * their items are refused, and so is every address that carries a key, names a local or reserved host, or is a `bridge:` descriptor.
 */

/** Names no public site has: special-use and reserved top-level names, and names for a local network. */
const NOT_PUBLIC_NAMES = ["local", "localhost", "localdomain", "internal", "intranet", "private", "lan", "corp", "home", "home.arpa", "arpa", "test", "example", "invalid", "onion", "alt"];
const notPublicName = (host: string) => { const h = host.toLowerCase().replace(/\.$/, ""); return !h.includes(".") || NOT_PUBLIC_NAMES.some((s) => h === s || h.endsWith(`.${s}`)); };

/** A path segment that is itself a credential's name: the one after it is the credential, whatever it looks like. */
const CREDENTIAL_SEGMENT = /^(?:private|secret|token|auth|authkey|passkey|apikey|api-key|api_key|access[-_]?token|password|passwd|pwd|passphrase|credentials?|signature|sig|session|sessionid|bearer|jwt)$/i;

/** Text decoded until it stops changing, within a few rounds; null when it can't be decoded or keeps changing (an address nobody writes honestly). */
function decodedFully(text: string): string | null {
  let t = text;
  for (let i = 0; i < 4; i++) {
    let d: string;
    try { d = decodeURIComponent(t); } catch { return null; }
    if (d === t) return t;
    t = d;
  }
  return null;
}

/**
 * Whether a path (or a nested address in a query value), decoded to a fixed point, names a credential: a `name=value` piece, however it is split off
 * (`/`, `;`, `,`, `&`, `?`), whatever the value's length, or a segment that is a credential's name with another after it. A path that can't be
 * decoded counts as one (`strict`); a query value that can't (it has been decoded once already) is read as it is.
 */
function namesCredential(text: string, strict = true): boolean {
  const t = decodedFully(text) ?? (strict ? null : text);
  if (t === null) return true;
  const segments = t.split("/");
  return segments.some((segment, i) =>
    (CREDENTIAL_SEGMENT.test(segment) && (segments[i + 1] ?? "") !== "")
    || segment.split(/[;,&?#]/).some((piece) => { const eq = piece.indexOf("="); return eq > 0 && mayBeCredentialParam(piece.slice(0, eq), piece.slice(eq + 1)); }));
}

/**
 * A web address fit to send: http or https with no credential in it (no user name or password, no query or path piece that names a
 * credential, whatever its length, and nothing publicLink takes for one), passing the fetcher's lexical host rules (no local or special-use
 * name, no private, reserved or internal address, no port of a non-web service), and without a fragment (it could carry a key, or be an
 * app's route). The check is on the address's text: nothing is looked up, so a name that merely points at a private address isn't caught.
 */
export function sendableLink(raw: string | null | undefined): string | null {
  const href = publicLink(raw ?? null);
  if (!href) return null;
  const url = new URL(href);
  if (url.port && isBlockedPort(Number(url.port))) return null;
  if (isForbiddenLiteralHost(url.hostname) || !hostnameVerdict(url.hostname).ok || notPublicName(url.hostname)) return null;
  if (namesCredential(url.pathname) || [...url.searchParams].some(([name, value]) => mayBeCredentialParam(name, value) || namesCredential(value, false))) return null;
  url.hash = "";
  return url.href;
}

export type Sendable = { ok: true; card: SendCardContent; sourceId: string | null } | { ok: false; blocked: "private" | "no_public_link" | "not_published" | "gone" };
const no = (blocked: Extract<Sendable, { ok: false }>["blocked"]): Sendable => ({ ok: false, blocked });

/**
 * What a source is followed from: its public http(s) feed address; or, for a bridged source (its descriptor is never an address), its public page
 * when the connectors' own page reading (offline) maps that page to the same descriptor. Otherwise nothing: no guess from the site.
 */
function followAddressOf(feedUrl: string | null, siteUrl: string | null): string | null {
  if (feedUrl && !feedUrl.startsWith("bridge:")) return sendableLink(feedUrl);
  const target = feedUrl ? parseBridgeDescriptor(feedUrl) : null;
  const page = sendableLink(siteUrl);
  const found = target && page ? bridgeTargetForPage(new URL(page)) : null;
  return found && target && found.service.id === target.service.id && found.key === target.key ? page : null;
}

/** A source's Open original: its site, else its safe public feed address (a bridged source's descriptor is never one). */
function originalOf(feedUrl: string | null, siteUrl: string | null): string | null {
  return sendableLink(siteUrl) ?? (feedUrl && !feedUrl.startsWith("bridge:") ? sendableLink(feedUrl) : null);
}

const sourceOf = (title: string, hue: number): NonNullable<SendCardContent["source"]> => {
  const t = cleanText(title, 120) || server.api.shared.untitled;
  return { title: t, hue, initials: initialsFor(t) };
};

/** Whether the person's own item, source or published page can be sent now, and the card it would make. */
export function sendability(app: App, accountId: string, kind: SendKind, id: string): Sendable {
  if (kind === "item") {
    const r = app.db.get<{ kind: string; title: string; url: string | null; excerpt: string | null; published_at: string | null; source_id: string | null; source_title: string | null; source_kind: string | null; is_private: number | null; hue: number | null; feed_url: string | null; site_url: string | null }>(
      `SELECT i.kind, i.title, i.url, i.excerpt, i.published_at, s.id AS source_id, s.title AS source_title, s.kind AS source_kind, s.is_private, s.hue, s.feed_url, s.site_url
       FROM items i LEFT JOIN sources s ON s.id = i.source_id WHERE i.id = ? AND i.account_id = ?`, id, accountId);
    if (!r) return no("gone");
    if (r.is_private === 1) return no("private");
    const url = sendableLink(r.url);
    if (!url) return no("no_public_link");
    const bySource = r.source_id !== null && r.source_kind !== "manual" && r.source_title !== null;
    return {
      ok: true, sourceId: bySource ? r.source_id : null,
      card: {
        kind, title: cleanText(shownTitle(r.title), 200) || server.api.shared.untitled, summary: cleanText(r.excerpt, 280) || null, itemKind: r.kind,
        url, host: new URL(url).host, source: bySource ? sourceOf(r.source_title!, r.hue ?? 210) : null,
        followAddress: bySource ? followAddressOf(r.feed_url, r.site_url) : null, publishedAt: r.published_at, curator: null, targetKind: null,
      },
    };
  }
  if (kind === "source") {
    const r = app.db.get<{ kind: string; title: string; feed_url: string | null; site_url: string | null; hue: number; is_private: number }>(
      "SELECT kind, title, feed_url, site_url, hue, is_private FROM sources WHERE id = ? AND account_id = ?", id, accountId);
    if (!r) return no("gone");
    if (r.is_private === 1) return no("private");
    if (r.kind === "manual") return no("no_public_link");
    const url = originalOf(r.feed_url, r.site_url);
    const follow = followAddressOf(r.feed_url, r.site_url);
    if (!url && !follow) return no("no_public_link");
    const source = sourceOf(r.title, r.hue);
    return {
      ok: true, sourceId: id,
      card: { kind, title: source.title, summary: null, itemKind: null, url, host: url ? new URL(url).host : null, source, followAddress: follow, publishedAt: null, curator: null, targetKind: null },
    };
  }
  const r = app.db.get<{ id: string; account_id: string; target_kind: "basket" | "collection"; target_id: string; slug: string; curator_name: string; description: string | null; status: string; taken_down_at: string | null }>(
    "SELECT id, account_id, target_kind, target_id, slug, curator_name, description, status, taken_down_at FROM publications WHERE id = ? AND account_id = ?", id, accountId);
  if (!r) return no("gone");
  // The page is live now (what visitors can open), not merely set up: published, not taken down, its target still publishable, its plan still including publishing.
  if (r.status !== "published" || r.taken_down_at || !canPublish(app, accountId) || projection(app, { ...r, id: r.id }, 1) === null) return no("not_published");
  const name = app.db.get<{ name: string }>(`SELECT name FROM ${r.target_kind === "basket" ? "baskets" : "collections"} WHERE id = ? AND account_id = ?`, r.target_id, accountId)?.name;
  if (!name) return no("gone");
  const url = sendableLink(`${app.config.publicOrigin}/p/${r.slug}`);
  if (!url) return no("no_public_link");
  return {
    ok: true, sourceId: null,
    card: {
      kind, title: cleanText(name, 200), summary: cleanText(r.description, 280) || null, itemKind: null, url, host: new URL(url).host, source: null,
      followAddress: sendableLink(`${app.config.publicOrigin}/p/${r.slug}/feed.atom`), publishedAt: null, curator: cleanText(r.curator_name, 60) || null, targetKind: r.target_kind,
    },
  };
}
