import { createHash, randomBytes } from "node:crypto";
import { REPORT_REASONS, REPORT_REASON_LABELS, checkQuery, newId, planPublishing } from "@purss/domain";
import type { PageItem, QueryNode, ReportReason, PublicationDTO, PublicationItemDTO, PublicationLayout, PublicationPreview, PublicationReportDTO, PublicationTarget, publicationSettingsSchema } from "@purss/domain";
import { copyOnlyPicture } from "@purss/connectors";
import type { z } from "zod";
import type { App, Principal } from "../app.ts";
import { audit, emit } from "../app.ts";
import { HttpError, addSeconds, badRequest, notFound, nowIso } from "../http.ts";
import { randomToken } from "../secrets.ts";
import { PUBLIC_VISIBLE_SOURCE, compileQuery } from "./item-view.ts";
import { planOf } from "./plans.ts";
import { CSS as PAGE_CSS, PRODUCT_NAME, pageShell, productHome, publicLink } from "./public-pages.ts";
import { MARK, checkCss, publicationStyle } from "./publication-style.ts";
import { escapeHtml, escapeXml, plainText, uuidFrom } from "./text-safety.ts";
import type { SqlParam } from "../db/database.ts";
import { server } from "@purss/translations/server";
import { shownTitle } from "./content.ts";

/*
 * Publishing: a basket or a collection can be published as a public page and an Atom feed of its own
 * items, live. Visitors see, per item, its title, original link, a short plain-text summary, source name
 * and date, plus the person's public note on it when they wrote one; never reading state, private notes
 * and highlights, saved text or anything else from the PURSS. Items from private sources and links
 * that carry a key never show. Filter collections whose rules use reading state can't be published.
 *
 * On hosted installations publishing is part of More (administrators always); self-hosted ones always have it.
 * Anyone can report a public page; an administrator can take it down, which pauses it and keeps it from
 * being published again or removed until restored. The owner is told why.
 *
 * Three kinds of stored text keep the word `share` because what already exists carries it: the audit log's
 * action names (`share_create`, `share_publish`, ...), the `shr` prefix of publication ids, and the seeds of the
 * identifiers feed readers know a page's feed and entries by (`share:<id>:<item id>`, `share:<slug>`), which must
 * stay the same for a page to keep its entries and not show them all as new.
 */

const PAGE_ITEMS = 200;
const FEED_ITEMS = 100;

export function publishStatement(listed: boolean): string {
  return server.api.publications.statementIntro +
    (listed ? server.api.publications.statementListed : server.api.publications.statementNotListed) +
    server.api.publications.statementOutro;
}
export const LISTING_STATEMENT = server.api.publications.listingStatement;
export const REVOCATION_NOTICE = server.api.publications.revocationNotice;
const takenDownBlocker = (app: App) => app.config.mode === "hosted"
  ? server.api.publications.takenDownHosted
  : server.api.publications.takenDownAdministrator;
const MORE_ONLY = server.api.publications.moreOnly;

type PublicationRow = {
  id: string; account_id: string; target_kind: PublicationTarget; target_id: string; slug: string; curator_name: string; description: string | null;
  status: "draft" | "published" | "paused"; listed: number; layout: PublicationLayout; custom_css: string | null; taken_down_at: string | null; takedown_reason: string | null;
  created_at: string; published_at: string | null; updated_at: string;
};

/** This installation's page for following a feed: a button target for any site, and for published pages. */
export const followUrl = (app: App, feed: string) => `${app.config.publicOrigin}/follow?url=${encodeURIComponent(feed)}`;
const urls = (app: App, slug: string) => {
  const feedUrl = `${app.config.publicOrigin}/p/${slug}/feed.atom`;
  return { publicUrl: `${app.config.publicOrigin}/p/${slug}`, feedUrl, followUrl: followUrl(app, feedUrl) };
};
const takenDown = (r: Pick<PublicationRow, "taken_down_at" | "takedown_reason">) => (r.taken_down_at ? { at: r.taken_down_at, reason: r.takedown_reason ?? "" } : null);

const SLUG_LETTERS = "abcdefghijkmnpqrstuvwxyz23456789"; // 32 letters that don't look alike: 5 bits each, no bias

/**
 * The page's address: the title, then 12 random letters (60 bits). Unlisted pages aren't access control,
 * but the address shouldn't be guessable either: at the public pages' rate limit nobody can walk 2^60.
 */
export function makeSlug(title: string): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "published";
  return `${base}-${[...randomBytes(12)].map((b) => SLUG_LETTERS[b % 32]).join("")}`;
}

// ---------- what may be published

/** Filter rules that read the person's reading state; a collection that uses one can't be published. */
const READING_STATE_FIELDS = new Set(["workflow", "new", "opened", "capture"]);
/** Filter rules that read the person's baskets: allowed, but the page then shows what they keep. */
const KEEPING_FIELDS = new Set(["basket", "kept"]);

function fields(node: QueryNode, out = new Set<string>()): Set<string> {
  if ("all" in node) node.all.forEach((n) => fields(n, out));
  else if ("any" in node) node.any.forEach((n) => fields(n, out));
  else if ("not" in node) fields(node.not, out);
  else out.add(node.field === "date" && node.which === "kept" ? "kept" : node.field);
  return out;
}

type Target = { kind: PublicationTarget; id: string; name: string; accountId: string; mode: "basket" | "sources" | "filter"; query: QueryNode | null };

function target(app: App, kind: PublicationTarget, id: string, accountId: string): Target | null {
  if (kind === "basket") {
    const b = app.db.get<{ name: string }>("SELECT name FROM baskets WHERE id = ? AND account_id = ?", id, accountId);
    return b ? { kind, id, name: b.name, accountId, mode: "basket", query: null } : null;
  }
  const c = app.db.get<{ name: string; mode: string; query: string | null }>("SELECT name, mode, query FROM collections WHERE id = ? AND account_id = ?", id, accountId);
  if (!c) return null;
  if (c.mode === "sources") return { kind, id, name: c.name, accountId, mode: "sources", query: null };
  const q = checkQuery(JSON.parse(c.query ?? "null"));
  return { kind, id, name: c.name, accountId, mode: "filter", query: q.ok ? q.query : null };
}

/** Why this target can't be published right now, or null. */
function unpublishable(t: Target): string | null {
  if (t.mode !== "filter") return null;
  if (!t.query) return server.api.publications.rulesUnreadable;
  for (const f of fields(t.query)) if (READING_STATE_FIELDS.has(f)) return server.api.publications.usesReadingState;
  return null;
}

/** On hosted installations publishing is part of More and Even More; administrators and self-hosted installations always have it. */
export function canPublish(app: App, accountId: string): boolean {
  const plan = planOf(app, accountId);
  return plan === null || planPublishing(plan);
}

// ---------- the live projection

type Row = {
  id: string; title: string; url: string | null; excerpt: string | null; published_at: string | null; discovered_at: string; source_title: string | null; source_kind: string | null; note: string | null;
  kind: string; image_url: string | null; duration_seconds: number | null; icon: string | null;
};

/**
 * Exactly what visitors can see now, newest first by the publication date the page shows (not by when the items reached the owner's
 * lists); null when the target is gone or can no longer be published. A published collection shows what its owner's list of it shows, except
 * what only the person's highlights and notes keep there (item-view.ts PUBLIC_VISIBLE_SOURCE): Ignored items, which include the backlog
 * of a source followed from now, are not in it. A basket shows everything kept in it, as its owner's list of it does.
 */
export function projection(app: App, publication: Pick<PublicationRow, "id" | "target_kind" | "target_id" | "account_id">, limit = PAGE_ITEMS): (PageItem & { itemId: string; ownLink: boolean })[] | null {
  const t = target(app, publication.target_kind, publication.target_id, publication.account_id);
  if (!t || unpublishable(t)) return null;
  const params: SqlParam[] = [publication.id, publication.account_id];
  let scope: string;
  let order = "COALESCE(i.published_at, i.discovered_at) DESC, i.id";
  if (t.mode === "basket") {
    params.push(t.id);
    scope = "EXISTS (SELECT 1 FROM basket_items b WHERE b.item_id = i.id AND b.basket_id = ?)";
    order = "(SELECT b.kept_at FROM basket_items b WHERE b.item_id = i.id AND b.basket_id = ?) DESC, i.id";
  } else if (t.mode === "sources") {
    params.push(t.id);
    scope = "s.followed = 1 AND i.source_id IN (SELECT source_id FROM collection_sources WHERE collection_id = ?)";
  } else {
    scope = `${PUBLIC_VISIBLE_SOURCE} AND ${compileQuery(t.query!, params, publication.account_id, { itemTextOnly: true })}`;
  }
  if (t.mode === "basket") params.push(t.id);
  // Read a margin past the limit: links that carry a key (in the query or the path) are dropped below, after the query.
  const rows = app.db.all<Row>(
    `SELECT i.id, i.title, i.url, i.excerpt, i.published_at, i.discovered_at, s.title AS source_title, s.kind AS source_kind, n.note,
            i.kind, i.image_url, i.duration_seconds, (SELECT ic.digest FROM source_icons ic WHERE ic.source_id = i.source_id) AS icon
     FROM items i JOIN item_state st ON st.item_id = i.id LEFT JOIN sources s ON s.id = i.source_id LEFT JOIN publication_notes n ON n.publication_id = ? AND n.item_id = i.id
     WHERE i.account_id = ? AND COALESCE(s.is_private, 0) = 0 AND i.url IS NOT NULL AND ${t.mode === "basket" ? "1" : "st.workflow <> 'ignored'"} AND ${scope}
     ORDER BY ${order} LIMIT ${Math.ceil(limit * 1.5) + 20}`, ...params);
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const out: (PageItem & { itemId: string; ownLink: boolean })[] = [];
  for (const r of rows) {
    const href = publicLink(r.url);
    if (!href) continue;
    // Cards show an item's picture from its publisher, over https; one that may only be shown from a stored copy (Instagram's) is left out.
    const picture = publicLink(r.image_url);
    out.push({
      itemId: r.id, ownLink: r.source_kind === "manual" || r.source_kind === null,
      publicId: `urn:uuid:${uuidFrom(`share:${publication.id}:${r.id}`, sha)}`,
      title: plainText(shownTitle(r.title), 200) || server.api.shared.untitled, url: href, summary: plainText(r.excerpt, 280) || null, note: r.note,
      sourceTitle: r.source_kind === "manual" ? null : plainText(r.source_title, 120) || null, publishedAt: r.published_at, addedAt: r.discovered_at,
      kind: r.kind, durationSeconds: r.duration_seconds, picture: picture?.startsWith("https:") && !copyOnlyPicture(picture) ? picture : null, icon: r.source_kind === "manual" ? null : r.icon,
    });
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- owner-facing

function toDTO(app: App, r: PublicationRow): PublicationDTO {
  const t = target(app, r.target_kind, r.target_id, r.account_id);
  return {
    id: r.id, slug: r.slug, targetKind: r.target_kind, targetId: r.target_id, title: t?.name ?? "", description: r.description, curatorName: r.curator_name,
    status: r.status, listed: r.listed === 1, layout: r.layout, customCss: r.custom_css, takenDown: takenDown(r), ...urls(app, r.slug), publishedAt: r.published_at,
    noteCount: app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_notes WHERE publication_id = ?", r.id)!.n,
    problem: !t ? "gone" : unpublishable(t) ? "rules" : !canPublish(app, r.account_id) ? "plan" : null,
  };
}

function own(app: App, p: Principal, id: string): PublicationRow {
  const r = app.db.get<PublicationRow>("SELECT * FROM publications WHERE id = ? AND account_id = ?", id, p.accountId);
  if (!r) throw notFound(server.api.publications.thatPublishedPage);
  return r;
}

/** Everything this PURSS publishes or has prepared to publish: the Published pages overview. */
export function listPublications(app: App, p: Principal): PublicationDTO[] {
  return app.db.all<PublicationRow>("SELECT * FROM publications WHERE account_id = ? ORDER BY created_at, id", p.accountId).map((r) => toDTO(app, r));
}

/** A basket's or collection's publication if any, and whether it can be published (with why not). */
export function publicationFor(app: App, p: Principal, kind: PublicationTarget, id: string): { publication: PublicationDTO | null; blocked: string | null } {
  const t = target(app, kind, id, p.accountId);
  if (!t) throw notFound(kind === "basket" ? server.api.shared.thatBasket : server.api.shared.thatCollection);
  const r = app.db.get<PublicationRow>("SELECT * FROM publications WHERE target_kind = ? AND target_id = ? AND account_id = ?", kind, id, p.accountId);
  return { publication: r ? toDTO(app, r) : null, blocked: !canPublish(app, p.accountId) ? MORE_ONLY : unpublishable(t) };
}

/** Set up or change a basket's or collection's publication settings. A new one starts as a draft: nothing is public until published. */
export function savePublication(app: App, p: Principal, kind: PublicationTarget, id: string, input: z.infer<typeof publicationSettingsSchema>): PublicationDTO {
  const t = target(app, kind, id, p.accountId);
  if (!t) throw notFound(kind === "basket" ? server.api.shared.thatBasket : server.api.shared.thatCollection);
  const cur = app.db.get<PublicationRow>("SELECT * FROM publications WHERE target_kind = ? AND target_id = ? AND account_id = ?", kind, id, p.accountId);
  const now = nowIso();
  const css = input.customCss === undefined ? cur?.custom_css ?? null : input.customCss?.trim() || null;
  const cssProblem = css === null ? null : checkCss(css);
  if (cssProblem) throw badRequest(cssProblem, "custom_css");
  const layout = input.layout ?? cur?.layout ?? "list";
  if (!cur) {
    if (!canPublish(app, p.accountId)) throw new HttpError(403, "plan_publishing", MORE_ONLY);
    const sid = newId("shr");
    // The name shown is whatever the person typed; it is never defaulted from account data.
    app.db.run("INSERT INTO publications (id, account_id, target_kind, target_id, slug, curator_name, description, listed, layout, custom_css, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      sid, p.accountId, kind, id, makeSlug(t.name), input.curatorName, input.description ?? null, input.listed ? 1 : 0, layout, css, now, now);
    audit(app, p.accountId, "share_create", sid, "success");
    return toDTO(app, own(app, p, sid));
  }
  // Letting search engines list a page that is already public widens who reaches it: that takes its own confirmation.
  if (input.listed && cur.listed === 0 && cur.status === "published" && input.confirmListed !== true) throw badRequest(LISTING_STATEMENT, "confirm");
  app.db.run("UPDATE publications SET curator_name = ?, description = ?, listed = ?, layout = ?, custom_css = ?, updated_at = ? WHERE id = ?",
    input.curatorName, input.description ?? null, input.listed ? 1 : 0, layout, css, now, cur.id);
  return toDTO(app, own(app, p, cur.id));
}

/** The items a publication shows now, with the person's public notes, for writing notes. */
export function publicationItems(app: App, p: Principal, id: string): PublicationItemDTO[] {
  const r = own(app, p, id);
  return (projection(app, r) ?? []).map((i) => ({ itemId: i.itemId, title: i.title, sourceTitle: i.sourceTitle, publishedAt: i.publishedAt, note: i.note, ownLink: i.ownLink }));
}

/** Write, change or remove the public note on one item of a publication. On a public page it shows at once. */
export function setPublicationNote(app: App, p: Principal, id: string, itemId: string, note: string | null): { note: string | null; notice: string | null } {
  const r = own(app, p, id);
  if (!(projection(app, r, 100_000) ?? []).some((i) => i.itemId === itemId)) throw notFound(server.api.publications.thatItemOnPage);
  const text = plainText(note, 500) || null;
  app.db.tx(() => {
    if (text) app.db.run("INSERT INTO publication_notes (publication_id, item_id, note, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (publication_id, item_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at", id, itemId, text, nowIso());
    else app.db.run("DELETE FROM publication_notes WHERE publication_id = ? AND item_id = ?", id, itemId);
    app.db.run("UPDATE publications SET updated_at = ? WHERE id = ?", nowIso(), id);
  });
  return { note: text, notice: r.status === "published" ? server.api.publications.notePublic : null };
}

/** What publishing would make visible that the person added themselves, so they are told before they publish. */
function warnings(app: App, r: PublicationRow, t: Target, items: { ownLink: boolean; note: string | null }[]): string[] {
  const out: string[] = [];
  if (t.mode === "basket") out.push(server.api.publications.basketShows(t.name));
  if (t.mode === "filter" && t.query && [...fields(t.query)].some((f) => KEEPING_FIELDS.has(f))) out.push(server.api.publications.collectionUsesBaskets);
  if (t.mode !== "basket") out.push(server.api.publications.newItemsShow);
  const own = items.filter((i) => i.ownLink).length;
  if (own) out.push(server.api.publications.ownLinksPublic(own));
  const notes = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_notes WHERE publication_id = ?", r.id)!.n;
  if (notes) out.push(server.api.publications.publicNotesShow(notes));
  return out;
}

/** What a confirmation covers: the settings that were reviewed. The items are live, so new ones don't void it. */
function confirmHash(r: PublicationRow): string {
  return createHash("sha256").update(JSON.stringify([r.target_kind, r.target_id, r.curator_name, r.description, r.listed, r.layout, r.custom_css])).digest("hex");
}

export function previewPublication(app: App, p: Principal, id: string): PublicationPreview {
  const r = own(app, p, id);
  const t = target(app, r.target_kind, r.target_id, r.account_id);
  const items = projection(app, r) ?? [];
  const blockers: string[] = [];
  if (!t) blockers.push(server.api.publications.noLongerExists);
  else {
    const why = unpublishable(t);
    if (why) blockers.push(why);
  }
  if (!canPublish(app, p.accountId)) blockers.push(MORE_ONLY);
  if (r.taken_down_at) blockers.push(takenDownBlocker(app));
  let confirmation: PublicationPreview["confirmation"] = null;
  if (!blockers.length && r.status !== "published") {
    const token = randomToken(18);
    app.db.run("INSERT INTO confirm_tokens (token, account_id, purpose, data, expires_at) VALUES (?, ?, 'publication-publish', ?, ?)",
      token, p.accountId, JSON.stringify({ id, hash: confirmHash(r) }), addSeconds(600));
    confirmation = { token, statement: publishStatement(r.listed === 1) };
  }
  return {
    publication: toDTO(app, r),
    itemCount: items.length,
    html: renderPage(app, head(app, r), items),
    isPublic: r.status === "published" && !r.taken_down_at,
    warnings: t ? warnings(app, r, t, items) : [],
    blockers,
    confirmation,
  };
}

export function publish(app: App, p: Principal, id: string, confirmToken: string): PublicationDTO {
  return app.db.tx(() => {
    const r = own(app, p, id);
    if (r.taken_down_at) throw new HttpError(403, "taken_down", takenDownBlocker(app));
    if (!canPublish(app, p.accountId)) throw new HttpError(403, "plan_publishing", MORE_ONLY);
    const t = target(app, r.target_kind, r.target_id, r.account_id);
    const why = t ? unpublishable(t) : server.api.publications.noLongerExists;
    if (why) throw badRequest(why, "unpublishable");
    const tok = app.db.get<{ data: string }>("SELECT data FROM confirm_tokens WHERE token = ? AND account_id = ? AND purpose = 'publication-publish' AND expires_at > ?", confirmToken, p.accountId, nowIso());
    if (!tok) throw badRequest(server.api.publications.reviewVisitors, "confirm");
    const planned = JSON.parse(tok.data) as { id: string; hash: string };
    if (planned.id !== id || planned.hash !== confirmHash(r)) throw badRequest(server.api.publications.settingsChanged, "confirm");
    app.db.run("DELETE FROM confirm_tokens WHERE token = ?", confirmToken);
    app.db.run("UPDATE publications SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?", nowIso(), nowIso(), id);
    audit(app, p.accountId, "share_publish", id, "success");
    return toDTO(app, own(app, p, id));
  });
}

export function pausePublication(app: App, p: Principal, id: string): { publication: PublicationDTO; notice: string } {
  const r = own(app, p, id);
  if (r.status !== "published") throw badRequest(server.api.publications.onlyPublicPaused, "not_published");
  app.db.run("UPDATE publications SET status = 'paused', updated_at = ? WHERE id = ?", nowIso(), id);
  audit(app, p.accountId, "share_pause", id, "success");
  return { publication: toDTO(app, own(app, p, id)), notice: REVOCATION_NOTICE };
}

/** Stop publishing: the page, its address and its public notes go. A page an administrator took down stays until restored. */
export function stopPublishing(app: App, p: Principal, id: string): { ok: true; notice: string } {
  const r = own(app, p, id);
  if (r.taken_down_at) throw badRequest(app.config.mode === "hosted"
    ? server.api.publications.takenDownStaysOffHosted
    : server.api.publications.takenDownStaysOffAdministrator, "taken_down");
  app.db.run("DELETE FROM publications WHERE id = ?", id);
  audit(app, p.accountId, "share_stop", id, "success");
  return { ok: true, notice: r.status === "published" ? REVOCATION_NOTICE : server.api.publications.stopped };
}

/** A basket or collection is deleted: its publication goes with it. */
export function deletePublicationsOf(app: App, kind: PublicationTarget, id: string): void {
  app.db.run("DELETE FROM publications WHERE target_kind = ? AND target_id = ?", kind, id);
}

/** Suspension or account removal ends public pages; copies already fetched are not recalled. */
export function pauseAllPublications(app: App, accountId: string): number {
  return app.db.run("UPDATE publications SET status = 'paused', updated_at = ? WHERE account_id = ? AND status = 'published'", nowIso(), accountId).changes;
}

// ---------- rendering

function shortDate(iso: string | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : new Date(t).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
}

export type PublicationHead = { slug: string; title: string; description: string | null; curatorName: string; listed: boolean; accountId: string; layout: PublicationLayout; customCss: string | null };
const head = (app: App, r: PublicationRow): PublicationHead => ({
  slug: r.slug, title: target(app, r.target_kind, r.target_id, r.account_id)?.name ?? "", description: r.description, curatorName: r.curator_name, listed: r.listed === 1,
  accountId: r.account_id, layout: r.layout, customCss: r.custom_css,
});

/** A source's colour and initials where it has no icon: the same as the app's cards. */
function hueOf(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}
function initialsOf(s: string): string {
  const words = s.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words.length > 1 ? words[1]![0]! : words[0]?.[1] ?? "")).toUpperCase();
}
function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

/** Source icons a cards page draws, at most: each is a few kilobytes, written into the page itself (the page loads nothing from this server). */
const PAGE_ICONS = 24;

/** Cards, as the app's Cards view draws them: the picture (a video's or episode's dark tile without one; a text-only item leads with its summary), title, summary, note, source and date. */
function cards(app: App, pub: PublicationHead, items: PageItem[], curator: string): { list: string; css: string } {
  const icons = new Map<string, number>();
  const css: string[] = [];
  for (const d of new Set(items.map((i) => i.icon))) {
    if (!d || icons.size >= PAGE_ICONS) continue;
    const row = app.db.get<{ bytes: Uint8Array }>("SELECT bytes FROM source_icons WHERE account_id = ? AND digest = ? LIMIT 1", pub.accountId, d);
    if (!row) continue;
    css.push(`.av.i${icons.size}{background-image:url(data:image/webp;base64,${Buffer.from(row.bytes).toString("base64")})}`);
    icons.set(d, icons.size);
  }
  const list = items.map((i) => {
    const e = escapeHtml;
    const name = i.sourceTitle ?? "";
    const hue = hueOf(name || i.title);
    const timed = i.kind === "video" || i.kind === "podcast";
    const icon = i.icon ? icons.get(i.icon) : undefined;
    // An episode's own picture is often the publisher's full-size file; it shows its show's art instead, as the app's lists do.
    const picture = i.kind === "podcast" ? null : i.picture;
    const cover = i.kind === "podcast" && icon !== undefined;
    const length = timed && i.durationSeconds ? `<span class="badge">${e(clock(i.durationSeconds))}</span>` : "";
    const art = picture
      ? `<span class="art${timed ? " vid" : ""}" aria-hidden="true"><img src="${e(picture)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">${length}</span>`
      : cover ? `<span class="art vid cover" aria-hidden="true"><span class="av bg i${icon}"></span><span class="av i${icon}"></span>${length}</span>`
        : timed ? `<span class="art vid" aria-hidden="true">${length}</span>` : "";
    const date = shortDate(i.publishedAt);
    const avatar = icon !== undefined ? `<span class="av i${icon}" aria-hidden="true"></span>` : name ? `<span class="av" aria-hidden="true">${e(initialsOf(name))}</span>` : "";
    const meta = name || date ? `<p class="meta">${avatar}${name ? `<span class="sn">${e(name)}</span>` : ""}${date ? `<time datetime="${e(i.publishedAt!)}">${e(date)}</time>` : ""}</p>` : "";
    return `<li${art ? "" : ` class="text"`} style="--ah:${hue}"><article>${art}<h2><a href="${e(i.url)}" rel="noopener noreferrer nofollow">${e(i.title)}</a></h2>${i.note ? `<p class="note"><b>${curator}:</b> ${e(i.note)}</p>` : ""}${i.summary ? `<p class="sum">${e(i.summary)}</p>` : ""}${meta}</article></li>`;
  }).join("");
  return { list: `<ol class="cards">${list}</ol>`, css: css.join("\n") };
}

/** The cards layout, after the app's Cards view: at most four a row, each at least 280px wide. */
const CARDS_CSS = `.wrap:has(.cards){max-width:76rem}
ol.cards{grid-template-columns:repeat(auto-fill,minmax(min(100%,max(280px,calc((100% - 48px) / 4))),1fr));gap:16px;align-items:stretch}
.cards li{position:relative;padding:8px 8px 10px;border-radius:12px;transition:background-color .15s}
.cards li:hover{background:var(--tint)}
.cards article{display:flex;flex-direction:column;gap:10px;height:100%}
.cards article>:not(.art){margin:0;padding:0 6px}
.cards h2{font-size:.95rem;line-height:1.35;font-weight:800;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.cards h2 a{color:var(--ink);text-decoration:none}.cards h2 a::after{content:"";position:absolute;inset:0;border-radius:12px}
.cards li:hover h2 a,.cards h2 a:focus-visible{text-decoration:underline;text-underline-offset:3px}
.cards .sum{font-size:.875rem;line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cards li.text .sum{-webkit-line-clamp:7}
.cards .note{font-size:.875rem;margin-left:6px}
.cards .meta{display:flex;align-items:center;gap:8px;margin-top:auto;font-size:.8rem;font-weight:600;color:var(--ink2)}
.cards .meta .sn{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.cards .meta time{margin-left:auto;color:var(--ink3);white-space:nowrap}
.av{flex:none;display:grid;place-items:center;width:20px;height:20px;border-radius:50%;font-size:.6rem;font-weight:800;background:hsl(var(--ah) 62% 88%) center/cover no-repeat;color:hsl(var(--ah) 45% 28%)}
.art{position:relative;display:block;aspect-ratio:12/5;border-radius:8px;overflow:hidden;border:1px solid hsl(var(--ah) 40% 80%);background:radial-gradient(120% 90% at 18% 0%,hsl(var(--ah) 85% 93%),transparent 62%),linear-gradient(hsl(var(--ah) 60% 89%),hsl(var(--ah) 52% 80%))}
.art.vid{border-color:hsl(var(--ah) 30% 18%);background:radial-gradient(70% 90% at 78% 12%,hsl(var(--ah) 55% 46%),transparent 62%),radial-gradient(90% 90% at 8% 100%,hsl(calc(var(--ah) - 24) 40% 24%),transparent 70%),linear-gradient(hsl(var(--ah) 30% 22%),hsl(var(--ah) 32% 14%))}
.art img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.art.cover .av{position:absolute;inset:0;width:auto;height:auto;border-radius:0;background-size:contain;background-color:transparent}
.art.cover .av.bg{inset:-24px;background-size:cover;filter:blur(16px) saturate(1.4) brightness(.8)}
.art .badge{position:absolute;right:7px;bottom:7px;padding:2px 7px;border-radius:6px;font-size:.72rem;font-weight:800;background:hsl(215 44% 7% / .72);color:#fff}
@media (prefers-color-scheme:dark){.art{border-color:hsl(var(--ah) 20% 24%)}.av{background-color:hsl(var(--ah) 30% 26%);color:hsl(var(--ah) 60% 82%)}}`;

/** The public page: server-rendered, no scripts, no internal identifiers; a cards page loads pictures from their publishers, nothing else. */
export function renderPage(app: App, pub: PublicationHead, items: PageItem[]): string {
  const { publicUrl, feedUrl, followUrl: follow } = urls(app, pub.slug);
  const curator = escapeHtml(pub.curatorName);
  const shown = items.slice(0, PAGE_ITEMS);
  const asCards = pub.layout === "cards" && shown.length ? cards(app, pub, shown, curator) : null;
  const list = asCards ? asCards.list : shown.length
    ? `<ol>${shown.map((i) => {
      const date = shortDate(i.publishedAt);
      const meta = [i.sourceTitle ? escapeHtml(i.sourceTitle) : null, date ? `<time datetime="${escapeHtml(i.publishedAt!)}">${escapeHtml(date)}</time>` : null].filter(Boolean).join(" · ");
      return `<li><article><h2><a href="${escapeHtml(i.url)}" rel="noopener noreferrer nofollow">${escapeHtml(i.title)}</a></h2>${meta ? `<p class="meta">${meta}</p>` : ""}${i.note ? `<p class="note"><b>${curator}:</b> ${escapeHtml(i.note)}</p>` : ""}${i.summary ? `<p class="sum">${escapeHtml(i.summary)}</p>` : ""}</article></li>`;
    }).join("")}</ol>`
    : server.api.publications.nothingHereYet;
  const home = productHome(app);
  return pageShell({
    title: server.api.publications.pageTitle(pub.title, pub.curatorName),
    indexable: pub.listed,
    head: `<link rel="alternate" type="application/atom+xml" title="${escapeHtml(pub.title)}" href="${escapeHtml(feedUrl)}">
<link rel="canonical" href="${escapeHtml(publicUrl)}">
`,
    style: publicationStyle(`${PAGE_CSS}\n${asCards ? CARDS_CSS + asCards.css : ""}`, pub.customCss),
    body: server.api.publications.pageBody(escapeHtml(pub.title), curator, pub.description ? `<p class="about">${escapeHtml(pub.description)}</p>` : "", escapeHtml(follow), escapeHtml(feedUrl), list),
    after: server.api.publications.pageFooter(curator, home ? server.api.publications.madeWith(escapeHtml(home), MARK, PRODUCT_NAME) : "", escapeHtml(`${publicUrl}/report`)),
  });
}

/** Atom 1.0 with stable public identifiers; the author is the chosen name and never carries an email address. */
export function renderAtom(app: App, pub: PublicationHead & { updatedAt: string }, items: PageItem[]): string {
  const { publicUrl, feedUrl } = urls(app, pub.slug);
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  // With a note, the entry's content is the note followed by the summary, so readers that show content show both.
  const content = (i: PageItem) => i.note
    ? `    <content type="html">${escapeXml(`<p><b>${escapeHtml(pub.curatorName)}:</b> ${escapeHtml(i.note)}</p>${i.summary ? `<p>${escapeHtml(i.summary)}</p>` : ""}`)}</content>\n`
    : "";
  const entries = items.slice(0, FEED_ITEMS).map((i) => `  <entry>
    <id>${escapeXml(i.publicId)}</id>
    <title>${escapeXml(i.title)}</title>
    <link rel="alternate" type="text/html" href="${escapeXml(i.url)}"/>
${i.publishedAt ? `    <published>${escapeXml(i.publishedAt)}</published>\n` : ""}    <updated>${escapeXml(i.publishedAt ?? i.addedAt)}</updated>
${i.summary ? `    <summary type="text">${escapeXml(i.summary)}</summary>\n` : ""}${content(i)}${i.sourceTitle ? `    <source><title>${escapeXml(i.sourceTitle)}</title></source>\n` : ""}  </entry>`).join("\n");
  const newest = items.reduce((m, i) => ((i.publishedAt ?? i.addedAt) > m ? (i.publishedAt ?? i.addedAt) : m), pub.updatedAt);
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:uuid:${uuidFrom(`share:${pub.slug}`, sha)}</id>
  <title>${escapeXml(pub.title)}</title>
${pub.description ? `  <subtitle>${escapeXml(pub.description)}</subtitle>\n` : ""}  <updated>${escapeXml(newest)}</updated>
  <link rel="self" type="application/atom+xml" href="${escapeXml(feedUrl)}"/>
  <link rel="alternate" type="text/html" href="${escapeXml(publicUrl)}"/>
  <author><name>${escapeXml(pub.curatorName)}</name></author>
  <generator>${PRODUCT_NAME}</generator>
${entries}
</feed>
`;
}

// ---------- public reads

export type PublishedPage = PublicationHead & { id: string; updatedAt: string; items: PageItem[] };

/**
 * A public page by its address, with what it shows, or null. Drafts, paused and taken-down pages, pages whose
 * basket or collection is gone or can no longer be published, and pages of accounts whose plan no longer includes
 * publishing are indistinguishable to visitors from addresses that never existed.
 */
export function findPublished(app: App, slug: string): PublishedPage | null {
  if (!/^[a-z0-9-]{3,80}$/.test(slug)) return null;
  const r = app.db.get<PublicationRow & { account_status: string }>(
    `SELECT sh.*, a.status AS account_status FROM publications sh JOIN accounts a ON a.id = sh.account_id
     WHERE sh.slug = ? AND sh.status = 'published' AND sh.taken_down_at IS NULL`, slug);
  if (!r || r.account_status !== "active" || !canPublish(app, r.account_id)) return null;
  const items = projection(app, r);
  return items ? { ...head(app, r), id: r.id, updatedAt: r.updated_at, items } : null;
}

/** A per-address counter over a window, kept in memory only and swept every window, so no address stays longer than two windows. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  const sweep = () => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); };
  setInterval(sweep, windowMs).unref();
  const hit = (address: string | undefined): boolean => {
    const now = Date.now();
    if (hits.size > 5000) sweep();
    const key = address ?? "unknown";
    const e = hits.get(key);
    if (!e || e.reset < now) { hits.set(key, { n: 1, reset: now + windowMs }); return true; }
    return ++e.n <= max;
  };
  return { hit, reset: () => hits.clear() };
}
const reads = limiter(120, 60_000);
const reports = limiter(5, 3600_000);

/** Simple per-address limit for the public pages, feeds and follow page. */
export function limitPublicRead(address: string | undefined): void {
  if (!reads.hit(address)) throw new HttpError(429, "slow_down", server.api.publications.tooManyRequests);
}
export const resetPublicReadLimit = () => { reads.reset(); reports.reset(); };

// ---------- reports and takedowns

/** Open reports kept per page; past this, further reports are thanked but not stored, so a flood can't fill the database. */
const OPEN_REPORTS_PER_PAGE = 50;

export type ReportInput = { reason: string; details: string; contact: string };
export type ReportOutcome = { ok: true } | { ok: false; status: 400 | 429; error: string };

/** A visitor's report about a public page. Only what they typed is stored; administrators are told in their bell. */
export function reportPublication(app: App, pub: PublishedPage, input: ReportInput, address: string | undefined): ReportOutcome {
  const reason = (REPORT_REASONS as readonly string[]).includes(input.reason) ? input.reason as ReportReason : null;
  const details = input.details.trim().slice(0, 2000);
  const contact = plainText(input.contact, 200) || null;
  if (!reason) return { ok: false, status: 400, error: server.api.publications.chooseWhatsWrong };
  if (details.length < 10) return { ok: false, status: 400, error: server.api.publications.sayMore };
  if (!reports.hit(address)) return { ok: false, status: 429, error: server.api.publications.tooManyReports };
  const open = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_reports WHERE publication_id = ? AND resolved_at IS NULL", pub.id)!.n;
  if (open >= OPEN_REPORTS_PER_PAGE) return { ok: true };
  const now = nowIso();
  const told = app.db.tx(() => {
    app.db.run("INSERT INTO publication_reports (id, publication_id, reason, details, contact, created_at) VALUES (?, ?, ?, ?, ?, ?)", newId("rpt"), pub.id, reason, details, contact, now);
    const admins = app.db.all<{ id: string }>("SELECT account_id AS id FROM role_grants WHERE role = 'admin'");
    const title = server.api.publications.reportedTitle(plainText(pub.title, 80));
    const body = server.api.publications.reportedBody(REPORT_REASON_LABELS[reason]);
    for (const a of admins) {
      app.db.run(`INSERT INTO notifications (id, account_id, kind, title, body, dedup_key, created_at) VALUES (?, ?, 'system', ?, ?, ?, ?)
        ON CONFLICT (account_id, dedup_key) DO UPDATE SET title = excluded.title, body = excluded.body, seen_at = NULL`,
      newId("ntf"), a.id, title, body, `publication-report:${pub.id}:${now.slice(0, 10)}`, now);
    }
    return admins.map((a) => a.id);
  });
  for (const accountId of told) emit(app, accountId, { type: "notification" });
  audit(app, null, "share_report", pub.id, "success", reason);
  return { ok: true };
}

/** A report joined with its page's row (`sh.*`); the report's own columns are aliased so they don't collide. */
type ReportRow = PublicationRow & { report_id: string; reason: ReportReason; details: string; contact: string | null; reported_at: string; resolved_at: string | null; resolution: "taken_down" | "dismissed" | null; open_reports: number };

/**
 * Reports for administrators, newest first: every open one (at most 50 per page are kept open), the latest 200 of
 * all, or one per page that is taken down now (its latest report), so every takedown stays reachable for restoring.
 */
export function listReports(app: App, which: "open" | "all" | "taken_down"): PublicationReportDTO[] {
  const rows = app.db.all<ReportRow>(
    `SELECT r.id AS report_id, r.reason, r.details, r.contact, r.created_at AS reported_at, r.resolved_at, r.resolution, sh.*,
       (SELECT COUNT(*) FROM publication_reports o WHERE o.publication_id = sh.id AND o.resolved_at IS NULL) AS open_reports
     FROM publication_reports r JOIN publications sh ON sh.id = r.publication_id
     ${which === "open" ? "WHERE r.resolved_at IS NULL"
    : which === "taken_down" ? "WHERE sh.taken_down_at IS NOT NULL AND r.id = (SELECT l.id FROM publication_reports l WHERE l.publication_id = sh.id ORDER BY l.created_at DESC, l.id DESC LIMIT 1)" : ""}
     ORDER BY r.created_at DESC, r.id ${which === "all" ? "LIMIT 200" : ""}`);
  return rows.map((r) => ({
    id: r.report_id, reason: r.reason, details: r.details, contact: r.contact, createdAt: r.reported_at, resolvedAt: r.resolved_at, resolution: r.resolution,
    publication: { id: r.id, title: head(app, r).title, curatorName: r.curator_name, status: r.status, publicUrl: urls(app, r.slug).publicUrl, takenDown: takenDown(r), openReports: r.open_reports },
  }));
}

function reportedPublication(app: App, id: string): PublicationRow {
  const r = app.db.get<PublicationRow>("SELECT * FROM publications WHERE id = ? AND id IN (SELECT publication_id FROM publication_reports)", id);
  if (!r) throw notFound(server.api.publications.thatReportedPage);
  return r;
}

/** The page as visitors see it, for an administrator reviewing a report, whether it is public now or not. */
export function reportedPage(app: App, id: string): { html: string } {
  const r = reportedPublication(app, id);
  return { html: renderPage(app, head(app, r), projection(app, r) ?? []) };
}

function tellOwner(app: App, r: PublicationRow, title: string, body: string, key: string): void {
  app.db.run("INSERT OR IGNORE INTO notifications (id, account_id, kind, title, body, dedup_key, created_at) VALUES (?, ?, 'system', ?, ?, ?, ?)",
    newId("ntf"), r.account_id, title, body, key, nowIso());
}

/** Take a reported page down: it stops showing at once, its open reports are closed, and its owner is told why. */
export function takeDownPublication(app: App, admin: Principal, id: string, reason: string): { ok: true } {
  const text = plainText(reason, 500);
  if (text.length < 5) throw badRequest(server.api.publications.writeReason, "reason");
  const r = app.db.tx(() => {
    const cur = reportedPublication(app, id);
    if (cur.taken_down_at) throw badRequest(server.api.publications.alreadyTakenDown, "already");
    const now = nowIso();
    app.db.run("UPDATE publications SET taken_down_at = ?, takedown_reason = ?, status = CASE WHEN status = 'published' THEN 'paused' ELSE status END, updated_at = ? WHERE id = ?", now, text, now, id);
    app.db.run("UPDATE publication_reports SET resolved_at = ?, resolution = 'taken_down', resolved_by = ? WHERE publication_id = ? AND resolved_at IS NULL", now, admin.accountId, id);
    tellOwner(app, cur, server.api.publications.takenDownTitle(plainText(head(app, cur).title, 80)),
      server.api.publications.takenDownBody(app.config.mode, text), `publication-takedown:${id}:${now}`);
    return cur;
  });
  emit(app, r.account_id, { type: "notification" });
  audit(app, admin.accountId, "share_takedown", id, "success");
  return { ok: true };
}

/** Lift a takedown. The page stays paused; its owner can publish it again after reviewing it. */
export function restorePublication(app: App, admin: Principal, id: string): { ok: true } {
  const r = app.db.tx(() => {
    const cur = reportedPublication(app, id);
    if (!cur.taken_down_at) throw badRequest(server.api.publications.notTakenDown, "not_taken_down");
    app.db.run("UPDATE publications SET taken_down_at = NULL, takedown_reason = NULL, updated_at = ? WHERE id = ?", nowIso(), id);
    tellOwner(app, cur, server.api.publications.canPublishAgainTitle(plainText(head(app, cur).title, 80)),
      server.api.publications.canPublishAgainBody(app.config.mode), `publication-restore:${id}:${nowIso()}`);
    return cur;
  });
  emit(app, r.account_id, { type: "notification" });
  audit(app, admin.accountId, "share_restore", id, "success");
  return { ok: true };
}

/** Close a report without action. */
export function dismissReport(app: App, admin: Principal, reportId: string): { ok: true } {
  const n = app.db.run("UPDATE publication_reports SET resolved_at = ?, resolution = 'dismissed', resolved_by = ? WHERE id = ? AND resolved_at IS NULL", nowIso(), admin.accountId, reportId).changes;
  if (!n) throw notFound(server.api.publications.thatOpenReport);
  audit(app, admin.accountId, "share_report_dismiss", reportId, "success");
  return { ok: true };
}
