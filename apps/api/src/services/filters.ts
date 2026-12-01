import { newId } from "@purss/domain";
import type { AiFilterScope, FilterKind, WhenUnsure, WorkflowState } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { HttpError, badRequest, notFound, nowIso } from "../http.ts";
import { enqueue } from "./jobs.ts";
import { setWorkflowByFilter } from "./state.ts";
import { server } from "@purss/translations/server";

/*
 * What Smart filters (ai-filters.ts) and Basic filters (basic-filters.ts) share. A filter belongs to a source, or to every source in a
 * collection, and each has at most one of a kind. What a filter decides about a post is kept as its verdict. A post a filter drops is
 * marked Ignored if it is still Undecided and nobody has opened or kept it. A changed or newly added filter re-checks the recent
 * Undecided posts, and gives back the posts it dropped earlier that it would now keep, unless they were touched since. The kinds
 * differ in who judges: Jev in the background (Smart), or the server itself as posts arrive (Basic).
 */

export type Owner = Pick<Principal, "accountId">;
export type FilterRow = {
  id: string; account_id: string; kind: FilterKind; source_id: string | null; collection_id: string | null; keep_text: string | null; drop_text: string | null;
  when_unsure: WhenUnsure; conditions: string | null; enabled: number; version: number; created_at: string; updated_at: string;
};

/** Posts per filter.judge job. */
const JUDGE_BATCH = 20;
/** A filter that is added or changed re-checks the Undecided posts of this many days, at most RECHECK_MAX of them. */
const RECHECK_DAYS = 30;
const RECHECK_MAX = 500;

// ---------- filters ----------

type Scope = { column: "source_id" | "collection_id"; id: string };

function scopeOf(app: App, p: Owner, scope: AiFilterScope): Scope {
  const found = findScope(app, p, scope);
  if (found instanceof HttpError) throw found;
  return found;
}

function findScope(app: App, p: Owner, scope: AiFilterScope): Scope | HttpError {
  if ("sourceId" in scope) {
    if (!app.db.get("SELECT 1 FROM sources WHERE id = ? AND account_id = ? AND kind <> 'manual'", scope.sourceId, p.accountId)) return notFound(server.api.shared.thatSource);
    return { column: "source_id", id: scope.sourceId };
  }
  const c = app.db.get<{ mode: string }>("SELECT mode FROM collections WHERE id = ? AND account_id = ?", scope.collectionId, p.accountId);
  if (!c) return notFound(server.api.shared.thatCollection);
  if (c.mode !== "sources") return badRequest(server.api.filters.onlySourcesCollection, "not_sources");
  return { column: "collection_id", id: scope.collectionId };
}

/** Whether a source or collection can have a filter of this kind and has none. */
export function canAddFilter(app: App, p: Owner, kind: FilterKind, scope: AiFilterScope): boolean {
  return !(findScope(app, p, scope) instanceof HttpError) && !filterRow(app, p, kind, scope);
}

export function filterRow(app: App, p: Owner, kind: FilterKind, scope: AiFilterScope): FilterRow | undefined {
  const s = scopeOf(app, p, scope);
  return app.db.get<FilterRow>(`SELECT * FROM filters WHERE ${s.column} = ? AND kind = ? AND account_id = ?`, s.id, kind, p.accountId);
}

/** What every filter's DTO tells besides its rule. */
export function filterBasics(app: App, r: FilterRow) {
  const counts = app.db.get<{ judged: number; dropped: number }>(
    `SELECT COUNT(*) AS judged, COALESCE(SUM(v.dropped = 1 AND st.workflow = 'ignored' AND ${UNTOUCHED}), 0) AS dropped
     FROM filter_verdicts v JOIN item_state st ON st.item_id = v.item_id WHERE v.filter_id = ?`, r.id)!;
  return {
    id: r.id,
    scope: r.source_id ? { sourceId: r.source_id } : { collectionId: r.collection_id! },
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    judgedCount: counts.judged,
    droppedCount: counts.dropped,
  };
}

/** The columns that hold a filter's rule. */
type RuleColumns = Pick<FilterRow, "keep_text" | "drop_text" | "when_unsure" | "conditions">;

/**
 * Add or change the filter of a source or collection, in the caller's transaction. `recheck`: its rule is new or it was turned
 * on, so the recent posts are to be looked at again (`recheckItems`).
 */
export function saveFilterRow(app: App, p: Owner, kind: FilterKind, scope: AiFilterScope, rule: RuleColumns, enabled: boolean): { filter: FilterRow; recheck: boolean } {
  const before = filterRow(app, p, kind, scope);
  const now = nowIso();
  let id: string;
  let recheck = enabled;
  if (!before) {
    const s = scopeOf(app, p, scope);
    id = newId("aif");
    app.db.run(`INSERT INTO filters (id, account_id, kind, ${s.column}, keep_text, drop_text, when_unsure, conditions, enabled, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id, p.accountId, kind, s.id, rule.keep_text, rule.drop_text, rule.when_unsure, rule.conditions, enabled ? 1 : 0, now, now);
  } else {
    id = before.id;
    const changed = before.keep_text !== rule.keep_text || before.drop_text !== rule.drop_text || before.when_unsure !== rule.when_unsure || before.conditions !== rule.conditions;
    app.db.run("UPDATE filters SET keep_text = ?, drop_text = ?, when_unsure = ?, conditions = ?, enabled = ?, version = version + ?, updated_at = ? WHERE id = ?",
      rule.keep_text, rule.drop_text, rule.when_unsure, rule.conditions, enabled ? 1 : 0, changed ? 1 : 0, now, id);
    recheck = enabled && (changed || before.enabled === 0);
  }
  return { filter: app.db.get<FilterRow>("SELECT * FROM filters WHERE id = ?", id)!, recheck };
}

/** Remove a filter. The posts it marked Ignored stay Ignored; the person can change them back there. */
export function deleteFilter(app: App, p: Owner, kind: FilterKind, scope: AiFilterScope): void {
  app.db.tx(() => {
    const r = filterRow(app, p, kind, scope);
    if (!r) throw notFound(server.api.filters.thatFilter);
    app.db.run("DELETE FROM filter_verdicts WHERE filter_id = ?", r.id);
    app.db.run("DELETE FROM filters WHERE id = ?", r.id);
  });
}

/**
 * SQL over `item_state st`: nobody but a filter has changed the post's workflow or progress. The revision moves with every such
 * change; a filter's own change records the revision it left (applied_revision, on all the post's verdicts), so the post is
 * untouched while its revision is still that, or still 0 when no filter has changed it.
 */
const UNTOUCHED = `st.revision = COALESCE((SELECT MAX(v2.applied_revision) FROM filter_verdicts v2 WHERE v2.item_id = st.item_id), 0)`;

/** SQL over `item_state st`: a filter dropped the post to Ignored and its workflow is still the filter's doing (what a filter's droppedCount counts). */
export const FILTERED_OUT = `(st.workflow = 'ignored' AND EXISTS (SELECT 1 FROM filter_verdicts v3 WHERE v3.item_id = st.item_id AND v3.dropped = 1) AND ${UNTOUCHED})`;

/** The posts a filter that is new, changed or turned on looks at again. */
export function recheckItems(app: App, owner: Owner, filterId: string): string[] {
  const since = new Date(Date.now() - RECHECK_DAYS * 86_400_000).toISOString();
  const undecided = app.db.all<{ id: string }>(
    `SELECT i.id FROM items i JOIN item_state st ON st.item_id = i.id
     WHERE i.account_id = ? AND st.workflow = 'undecided' AND st.opened_at IS NULL AND ${UNTOUCHED}
       AND i.source_id IN (SELECT f.source_id FROM filters f WHERE f.id = ? AND f.source_id IS NOT NULL
                           UNION SELECT cs.source_id FROM filters f JOIN collection_sources cs ON cs.collection_id = f.collection_id WHERE f.id = ?)
       AND i.discovered_at >= ? AND NOT EXISTS (SELECT 1 FROM basket_items b WHERE b.item_id = i.id)
     ORDER BY i.discovered_at DESC LIMIT ${RECHECK_MAX}`, owner.accountId, filterId, filterId, since).map((r) => r.id);
  // What this filter dropped and nobody has touched since: a looser filter gives it back.
  const dropped = app.db.all<{ id: string }>(
    `SELECT v.item_id AS id FROM filter_verdicts v JOIN item_state st ON st.item_id = v.item_id
     WHERE v.filter_id = ? AND v.dropped = 1 AND st.workflow = 'ignored' AND st.opened_at IS NULL AND ${UNTOUCHED}
       AND NOT EXISTS (SELECT 1 FROM basket_items b WHERE b.item_id = v.item_id) ORDER BY v.judged_at DESC LIMIT ${RECHECK_MAX}`, filterId).map((r) => r.id);
  return [...new Set([...undecided, ...dropped])];
}

/**
 * Queue judging for these posts, in jobs of JUDGE_BATCH. `announce`: they arrived just now, and the posts that stay are announced.
 * `basic`: only the Basic filters judge them.
 */
export function queueJudging(app: App, owner: Owner, itemIds: readonly string[], opts: { announce?: boolean; basic?: boolean } = {}): void {
  for (let i = 0; i < itemIds.length; i += JUDGE_BATCH) {
    enqueue(app, "filter.judge", { itemIds: itemIds.slice(i, i + JUDGE_BATCH), announce: opts.announce === true, ...(opts.basic ? { basic: true } : {}) }, { accountId: owner.accountId, maxAttempts: 4 });
  }
}

/** Sources of the PURSS that an enabled filter of this kind covers. */
export function filteredSources(app: App, accountId: string, kind: FilterKind): Set<string> {
  return new Set(app.db.all<{ source_id: string }>(
    `SELECT source_id FROM filters WHERE account_id = ? AND kind = ? AND enabled = 1 AND source_id IS NOT NULL
     UNION SELECT cs.source_id FROM filters f JOIN collection_sources cs ON cs.collection_id = f.collection_id WHERE f.account_id = ? AND f.kind = ? AND f.enabled = 1`,
    accountId, kind, accountId, kind).map((r) => r.source_id));
}

/** Enabled filters of this kind per source, for these sources. */
export function filtersBySource(app: App, accountId: string, kind: FilterKind, sourceIds: readonly string[]): Map<string, FilterRow[]> {
  const out = new Map<string, FilterRow[]>();
  if (!sourceIds.length) return out;
  const rows = app.db.all<FilterRow & { covered: string }>(
    `SELECT f.*, j.value AS covered FROM json_each(?) j JOIN filters f ON f.account_id = ? AND f.kind = ? AND f.enabled = 1
       AND (f.source_id = j.value OR f.collection_id IN (SELECT collection_id FROM collection_sources WHERE source_id = j.value))`,
    JSON.stringify([...new Set(sourceIds)]), accountId, kind);
  for (const r of rows) out.set(r.covered, [...(out.get(r.covered) ?? []), r]);
  return out;
}

// ---------- posts ----------

export type FilteredItem = { id: string; source_id: string | null; workflow: WorkflowState; revision: number; is_new: number; opened_at: string | null; kept: number; applied_revision: number | null };

export function filteredItem(app: App, owner: Owner, itemId: string): FilteredItem | undefined {
  return app.db.get<FilteredItem>(
    `SELECT i.id, i.source_id, st.workflow, st.revision, st.is_new, st.opened_at, EXISTS (SELECT 1 FROM basket_items b WHERE b.item_id = i.id) AS kept,
       (SELECT MAX(v.applied_revision) FROM filter_verdicts v WHERE v.item_id = i.id) AS applied_revision
     FROM items i JOIN item_state st ON st.item_id = i.id WHERE i.id = ? AND i.account_id = ?`, itemId, owner.accountId);
}

/** Whether a filter's last verdict on a post was to drop it. */
export function droppedBefore(app: App, f: FilterRow, itemId: string): boolean {
  return !!app.db.get("SELECT 1 FROM filter_verdicts WHERE filter_id = ? AND item_id = ? AND dropped = 1", f.id, itemId);
}

/**
 * Record what a filter decides about a post. A filter's first verdict takes over the
 * revision the other filters left, so the post stays untouched when one of them is removed.
 */
export function recordVerdict(app: App, f: FilterRow, itemId: string, dropped: boolean, keepProbability: number | null): void {
  app.db.run(
    `INSERT INTO filter_verdicts (filter_id, item_id, account_id, version, keep_probability, dropped, applied_revision, judged_at)
     VALUES (?, ?, ?, ?, ?, ?, (SELECT MAX(applied_revision) FROM filter_verdicts WHERE item_id = ?), ?)
     ON CONFLICT(filter_id, item_id) DO UPDATE SET version = excluded.version, keep_probability = excluded.keep_probability, dropped = excluded.dropped, judged_at = excluded.judged_at`,
    f.id, itemId, f.account_id, f.version, keepProbability, dropped ? 1 : 0, itemId, nowIso());
}

/**
 * Mark a post Ignored when a filter drops it and it is still Undecided, or give it back (Undecided) when none drops it and it is still
 * as a filter left it. Only a filter that dropped it and now keeps it gives it back (`loosened`): what a filter that has since been
 * turned off dropped stays Ignored. The person's own change to a post is their last word on it, and opening or keeping one is their touch
 * all the same, though it doesn't move its revision: such a post stays as it is. Returns what it became, or null.
 */
export function applyFilters(app: App, owner: Owner, item: FilteredItem, dropping: boolean, loosened: boolean): WorkflowState | null {
  if (item.revision !== (item.applied_revision ?? 0) || item.opened_at || item.kept) return null;
  const to = dropping && item.workflow === "undecided" ? "ignored" : !dropping && loosened && item.workflow === "ignored" && item.applied_revision !== null ? "undecided" : null;
  if (!to) return null;
  const revision = setWorkflowByFilter(app, owner, item.id, item.workflow, to);
  app.db.run("UPDATE filter_verdicts SET applied_revision = ? WHERE item_id = ?", revision, item.id);
  return to;
}

export type LatestPost = { id: string; source_id: string | null; title: string; author: string | null; excerpt: string | null; source_title: string | null; published_at: string | null };

/** The latest posts of a source or collection, to try a filter on. */
export function latestPosts(app: App, p: Owner, scope: AiFilterScope, limit: number): LatestPost[] {
  const sources = scopeSources(app, p, scope);
  const posts = app.db.all<LatestPost>(
    `SELECT i.id, i.source_id, i.title, i.author, i.excerpt, i.published_at, src.title AS source_title FROM items i LEFT JOIN sources src ON src.id = i.source_id
     WHERE i.account_id = ? AND i.source_id IN (${sources.sql}) ORDER BY i.discovered_at DESC, i.id DESC LIMIT ?`, p.accountId, sources.id, limit);
  if (!posts.length) throw badRequest(server.api.filters.noPostsToTry, "no_posts");
  return posts;
}

/** The sources a filter of this scope covers, as SQL with the scope's id as its parameter. */
export function scopeSources(app: App, p: Owner, scope: AiFilterScope): { sql: string; id: string } {
  const s = scopeOf(app, p, scope);
  return { sql: s.column === "source_id" ? "SELECT ?" : "SELECT source_id FROM collection_sources WHERE collection_id = ?", id: s.id };
}
