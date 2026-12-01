import { AI_FILTER_PREVIEW_POSTS, BASIC_FILTER_VALUE_MAX, caselessKey, isEmptyRule, nameOfSpellings } from "@purss/domain";
import type { AiFilterScope, BasicFilterCondition, BasicFilterDTO, BasicFilterPreview, BasicFilterRule, BasicFilterValues, FilterValue } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { emit } from "../app.ts";
import { badRequest } from "../http.ts";
import { fullTextAvailable, queueAutoCapture } from "./captures.ts";
import { NO_TITLE, authorNames, displayTitle, toText } from "./content.ts";
import { applyFilters, filterBasics, filterRow, filteredItem, filtersBySource, droppedBefore, latestPosts, queueJudging, recheckItems, recordVerdict, saveFilterRow, scopeSources } from "./filters.ts";
import type { FilterRow, FilteredItem, Owner } from "./filters.ts";
import { Haystack, hasPhrase } from "./text-match.ts";
import { server } from "@purss/translations/server";

/*
 * Basic filters: words, authors and categories a person lists for a source or a source collection (filters.ts has what they share
 * with Smart filters). They are judged here, without an AI model: a new post as the sync stores it, and the recent posts a new or changed
 * filter looks at again in filter.judge jobs marked `basic`, which the worker reports back at once.
 */

// ---------- filters ----------

const ruleOf = (r: FilterRow) => JSON.parse(r.conditions!) as BasicFilterRule;

function toDTO(app: App, r: FilterRow): BasicFilterDTO {
  return { ...filterBasics(app, r), ...ruleOf(r) };
}

export function getBasicFilter(app: App, p: Principal, scope: AiFilterScope): BasicFilterDTO | null {
  const r = filterRow(app, p, "basic", scope);
  return r ? toDTO(app, r) : null;
}

/** The columns that store a Basic filter's rule. */
export const basicColumns = (rule: BasicFilterRule) => ({ keep_text: null, drop_text: null, when_unsure: "keep" as const, conditions: JSON.stringify({ keep: rule.keep, drop: rule.drop }) });

/** Add or change the Basic filter of a source or collection. New conditions, or turning it on, re-check the recent posts. */
export function saveBasicFilter(app: App, p: Principal, scope: AiFilterScope, { enabled, ...rule }: BasicFilterRule & { enabled: boolean }): BasicFilterDTO {
  if (isEmptyRule(rule)) throw badRequest(server.api.filters.nothingToFilter, "empty_rule");
  const saved = app.db.tx(() => {
    const { filter, recheck } = saveFilterRow(app, p, "basic", scope, basicColumns(rule), enabled);
    if (recheck) queueJudging(app, p, recheckItems(app, p, filter.id), { basic: true });
    return filter;
  });
  emit(app, p.accountId, { type: "jobs" });
  return toDTO(app, saved);
}

// ---------- judging ----------

/** What the conditions look at in a post. Its text is read from the stored markup only when a condition asks for it. */
type Post = { title: Haystack; authors: Haystack[]; text: () => Haystack; categories: ReadonlySet<string> };

function postOf(app: App, itemId: string): Post {
  const r = app.db.get<{ title: string; author: string | null; categories: string | null }>("SELECT title, author, categories FROM items WHERE id = ?", itemId)!;
  let text: Haystack | undefined;
  return {
    title: new Haystack(r.title === NO_TITLE ? "" : displayTitle(r.title)),
    authors: authorNames(r.author ?? "").map((name) => new Haystack(name)),
    text: () => {
      if (text) return text;
      const v = app.db.get<{ html: string | null }>("SELECT COALESCE(v.content_html, v.summary_html) AS html FROM items i JOIN item_versions v ON v.id = i.current_version_id WHERE i.id = ?", itemId);
      return (text = new Haystack(toText(v?.html)));
    },
    categories: new Set((r.categories ? (JSON.parse(r.categories) as string[]) : []).map(caselessKey)),
  };
}

function matches(post: Post, c: BasicFilterCondition): boolean {
  switch (c.field) {
    case "category": return post.categories.has(caselessKey(c.value));
    // Some feeds run several authors together in one name, so it is looked for inside it.
    case "author": return post.authors.some((name) => hasPhrase(name, { value: c.value, wholeWords: true, matchCase: false }));
    case "title": return hasPhrase(post.title, c);
    case "text": return hasPhrase(post.title, c) || hasPhrase(post.text(), c);
  }
}

function drops(rule: BasicFilterRule, post: Post): boolean {
  return rule.drop.some((c) => matches(post, c)) || (rule.keep.length > 0 && !rule.keep.some((c) => matches(post, c)));
}

/** Whether a filter drops a post, and whether one that dropped it now keeps it. `record` stores it, once it has been acted on. */
type Judgement = { dropping: boolean; loosened: boolean; record: () => void };

/** What these filters decide about a post. Null with no filters. */
function judge(app: App, itemId: string, filters: readonly FilterRow[]): Judgement | null {
  if (!filters.length) return null;
  const post = postOf(app, itemId);
  const verdicts = filters.map((f) => ({ f, dropped: drops(ruleOf(f), post) }));
  return {
    dropping: verdicts.some((v) => v.dropped),
    loosened: verdicts.some((v) => !v.dropped && droppedBefore(app, v.f, itemId)),
    record: () => { for (const v of verdicts) recordVerdict(app, v.f, itemId, v.dropped, null); },
  };
}

const filtersOf = (app: App, owner: Owner, sourceId: string | null) => (sourceId ? filtersBySource(app, owner.accountId, "basic", [sourceId]).get(sourceId) ?? [] : []);

/** What the Basic filters that apply to a post decide, as they are now. */
export function judgeBasic(app: App, owner: Owner, item: Pick<FilteredItem, "id" | "source_id">): Judgement | null {
  return judge(app, item.id, filtersOf(app, owner, item.source_id));
}

/**
 * Judges the new posts of one sync batch as they are stored, in its transaction: true when a Basic filter marked the post
 * Ignored, so nothing else is done for it. Each source's filters are read once.
 */
export function arrivalFilter(app: App, owner: Owner): (itemId: string, sourceId: string) => boolean {
  const bySource = new Map<string, FilterRow[]>();
  return (itemId, sourceId) => {
    let filters = bySource.get(sourceId);
    if (!filters) bySource.set(sourceId, (filters = filtersOf(app, owner, sourceId)));
    const j = judge(app, itemId, filters);
    j?.record();
    if (!j?.dropping) return false;
    return applyFilters(app, owner, filteredItem(app, owner, itemId)!, true, false) === "ignored";
  };
}

/**
 * Judge the posts of a `basic` job: mark Ignored what a Basic filter drops, and give back what no filter drops any more. `unanswered`:
 * posts given back that a Smart filter covers and hasn't judged as it is now (a post a Basic filter drops on arrival is never asked about).
 */
export function settleBasic(app: App, owner: Owner, itemIds: readonly string[]): { changed: boolean; unanswered: string[] } {
  let changed = false;
  const unanswered: string[] = [];
  for (const itemId of itemIds) {
    const item = filteredItem(app, owner, itemId);
    const basic = item && judgeBasic(app, owner, item);
    if (!item || !basic) continue; // the filter was turned off or removed meanwhile
    basic.record();
    const smart = item.source_id ? filtersBySource(app, owner.accountId, "smart", [item.source_id]).get(item.source_id) ?? [] : [];
    const answers = smart.map((f) => app.db.get<{ dropped: number }>("SELECT dropped FROM filter_verdicts WHERE filter_id = ? AND item_id = ? AND version = ?", f.id, itemId, f.version));
    const to = applyFilters(app, owner, item, basic.dropping || answers.some((a) => a?.dropped === 1), basic.loosened);
    if (to) changed = true;
    if (to !== "undecided") continue;
    if (answers.some((a) => !a)) unanswered.push(itemId);
    // Dropped on arrival, it had no readable copy made by itself.
    const source = app.db.get<{ url: string | null; full_text: number; kind: string; is_private: number }>("SELECT i.url, s.full_text, s.kind, s.is_private FROM items i JOIN sources s ON s.id = i.source_id WHERE i.id = ?", itemId);
    if (source?.full_text && fullTextAvailable(source)) queueAutoCapture(app, { accountId: owner.accountId, itemId, url: source.url });
  }
  return { changed, unanswered };
}

// ---------- the dialog ----------

/** Try conditions that aren't saved yet on the latest posts. Nothing about the posts changes. */
export function previewBasicFilter(app: App, p: Principal, scope: AiFilterScope, rule: BasicFilterRule): BasicFilterPreview {
  return {
    posts: latestPosts(app, p, scope, AI_FILTER_PREVIEW_POSTS).map((post) => (
      { itemId: post.id, title: post.title, sourceTitle: post.source_title, publishedAt: post.published_at, dropped: drops(rule, postOf(app, post.id)) })),
  };
}

/** The values posts carry, spellings that differ only in case counted as one, the most used first. `perPost` gives each post's values. */
function tally(perPost: Iterable<{ values: readonly string[]; posts: number }>, name: (spellings: ReadonlyMap<string, number>) => string): FilterValue[] {
  const seen = new Map<string, { count: number; spellings: Map<string, number> }>();
  for (const { values, posts } of perPost) {
    for (const [key, value] of new Map(values.map((v) => [caselessKey(v), v]))) {
      if (!key || value.length > BASIC_FILTER_VALUE_MAX) continue;
      let s = seen.get(key);
      if (!s) seen.set(key, (s = { count: 0, spellings: new Map() }));
      s.count += posts;
      s.spellings.set(value, (s.spellings.get(value) ?? 0) + posts);
    }
  }
  return [...seen.values()].map((s) => ({ name: name(s.spellings), count: s.count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

const mostUsed = (spellings: ReadonlyMap<string, number>) => [...spellings].sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1))[0]![0];

/** The categories and authors of a source's or collection's posts, and how many of its posts have each. */
export function filterValues(app: App, p: Principal, scope: AiFilterScope): BasicFilterValues {
  const { sql, id } = scopeSources(app, p, scope);
  const values = (column: "categories" | "author") => app.db.all<{ value: string; posts: number }>(
    `SELECT ${column} AS value, COUNT(*) AS posts FROM items WHERE account_id = ? AND source_id IN (${sql}) AND ${column} IS NOT NULL GROUP BY ${column}`, p.accountId, id);
  return {
    categories: tally(values("categories").map((r) => ({ values: JSON.parse(r.value) as string[], posts: r.posts })), nameOfSpellings),
    authors: tally(values("author").map((r) => ({ values: authorNames(r.value), posts: r.posts })), mostUsed),
  };
}
