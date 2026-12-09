import { AI_FILTER_PREVIEW_POSTS, dropsPost, judgeQuestionKey, parseJudgeQuestionKey } from "@purss/domain";
import type { AiFilterDTO, AiFilterPreview, AiFilterRule, AiFilterScope, AiJudgeInput, AiJudgeRequest, AiJudgeResult, JobPayload } from "@purss/domain";
import { askJevEach, jevKeyFingerprint, JevError } from "@purss/connectors";
import type { App, Principal } from "../app.ts";
import { emit } from "../app.ts";
import { HttpError } from "../http.ts";
import { aiSettings, keyFor, markKeyRejected, recordUsage, serverKeyReady } from "./ai-access.ts";
import { judgeBasic, settleBasic } from "./basic-filters.ts";
import { applyFilters, droppedBefore, filterBasics, filterRow, filteredItem, filteredSources, filtersBySource, latestPosts, queueJudging, recheckItems, recordVerdict, saveFilterRow } from "./filters.ts";
import type { FilterRow, LatestPost, Owner } from "./filters.ts";
import { enqueue } from "./jobs.ts";
import { notifyArrivals } from "./notifications.ts";
import { server } from "@purss/translations/server";

/*
 * Smart filters. A filter holds the person's words for which posts of a source, or of every source in a collection, to
 * keep (filters.ts has what it shares with a Basic filter). New posts of those sources are judged in the background (job
 * filter.judge): the worker asks Jev, and what it answers is applied here. Filters run on the server's Jev key, which an
 * administrator sets (hosted: for accounts on Even More); without it, posts simply stay as they are.
 */

/** How many Jev requests a preview runs at once. */
const PREVIEW_CONCURRENCY = 5;

// ---------- filters ----------

function toDTO(app: App, r: FilterRow): AiFilterDTO {
  return { ...filterBasics(app, r), keep: r.keep_text!, drop: r.drop_text, whenUnsure: r.when_unsure };
}

export function getFilter(app: App, p: Principal, scope: AiFilterScope): AiFilterDTO | null {
  const r = filterRow(app, p, "smart", scope);
  return r ? toDTO(app, r) : null;
}

/** Every Smart filter of the PURSS, for the source and collection lists. */
export function listFilters(app: App, p: Principal): AiFilterDTO[] {
  return app.db.all<FilterRow>("SELECT * FROM filters WHERE account_id = ? AND kind = 'smart' ORDER BY created_at", p.accountId).map((r) => toDTO(app, r));
}

/** Add or change the Smart filter of a source or collection. New words, or turning it on, re-check the recent posts. */
export function saveFilter(app: App, p: Principal, scope: AiFilterScope, rule: AiFilterRule & { enabled: boolean }): AiFilterDTO {
  const saved = app.db.tx(() => {
    const { filter, recheck } = saveFilterRow(app, p, "smart", scope, { keep_text: rule.keep, drop_text: rule.drop, when_unsure: rule.whenUnsure, conditions: null }, rule.enabled);
    if (recheck && keyFor(app, p)) queueJudging(app, p, recheckItems(app, p, filter.id));
    return filter;
  });
  emit(app, p.accountId, { type: "jobs" });
  return toDTO(app, saved);
}

/**
 * Called by a sync batch, in its transaction, with the posts it created: the new ones (not a source's backlog) of filtered
 * sources are queued for judging. Returns the sources whose arrivals the judging will announce instead of the sync (so a post a
 * filter drops never shows up as a notification).
 */
export function queueNewPosts(app: App, owner: Owner, created: readonly { itemId: string; sourceId: string }[]): Set<string> {
  if (!created.length) return new Set();
  const covered = filteredSources(app, owner.accountId, "smart");
  if (!covered.size || !keyFor(app, owner)) return new Set();
  const mine = created.filter((c) => covered.has(c.sourceId));
  queueJudging(app, owner, mine.map((c) => c.itemId), { announce: true });
  return new Set(mine.map((c) => c.sourceId));
}

// ---------- judging ----------

type PostRow = Pick<LatestPost, "id" | "source_id" | "title" | "author" | "excerpt" | "source_title">;

function postState(r: PostRow): AiJudgeRequest["state"] {
  return { source: r.source_title, title: r.title.slice(0, 500), author: r.author?.slice(0, 200) ?? null, summary: r.excerpt?.slice(0, 1500) ?? null };
}

/** The yes/no question Jev answers for one filter: "true" is a post the person keeps. */
export function questionFor(rule: Pick<AiFilterRule, "keep" | "drop">): AiJudgeRequest["questions"][string] {
  return {
    type: "noul",
    instructions: "A reader filters the posts of a feed. Following the reader's description below, should this post stay in their feed?",
    criteria: {
      true: `The reader keeps posts that: ${rule.keep}`,
      false: rule.drop ? `The reader drops posts that: ${rule.drop}` : "The post is not what the reader asked to keep.",
    },
  };
}

/** What the worker asks Jev for a filter.judge job, as the filters are now. */
export function judgeInput(app: App, job: { account_id: string | null; payload: string }): AiJudgeInput {
  const model = app.config.jev.model;
  const { itemIds, basic } = JSON.parse(job.payload) as JobPayload<"filter.judge">;
  const owner = job.account_id ? { accountId: job.account_id } : null;
  // The Basic filters' posts are judged here when the job is reported: there is nothing to ask.
  if (!owner || basic || !keyFor(app, owner)) return { route: null, model, requests: [] };
  const posts = app.db.all<PostRow>(
    `SELECT i.id, i.source_id, i.title, i.author, i.excerpt, s.title AS source_title FROM json_each(?) j JOIN items i ON i.id = j.value
     LEFT JOIN sources s ON s.id = i.source_id WHERE i.account_id = ?`, JSON.stringify(itemIds), owner.accountId);
  const filters = filtersBySource(app, owner.accountId, "smart", posts.map((r) => r.source_id).filter((s): s is string => !!s));
  const requests: AiJudgeRequest[] = [];
  for (const post of posts) {
    const applying = post.source_id ? filters.get(post.source_id) ?? [] : [];
    // A post a Basic filter drops is not sent.
    if (!applying.length || judgeBasic(app, owner, post)?.dropping) continue;
    const questions: AiJudgeRequest["questions"] = {};
    for (const f of applying) questions[judgeQuestionKey(f.id, f.version)] = questionFor({ keep: f.keep_text!, drop: f.drop_text });
    requests.push({ itemId: post.id, state: postState(post), questions });
  }
  return { route: "server", model, requests };
}

/**
 * The worker's answers for a filter.judge job. Answers to a filter's older words are left out. Then each post is marked Ignored
 * when a filter drops it and it is still Undecided, unopened and unkept; or given back (Undecided) when no filter drops it any
 * more and it is still as a filter left it. The posts that stay are announced, like a sync announces new posts.
 */
export function completeJudging(app: App, job: { accountId: string | null; payload: JobPayload<"filter.judge"> }, result: AiJudgeResult): void {
  if (!job.accountId) return;
  const owner = { accountId: job.accountId };
  const { itemIds } = job.payload;
  if (job.payload.basic) {
    const { changed, unanswered } = settleBasic(app, owner, itemIds);
    if (keyFor(app, owner)) queueJudging(app, owner, unanswered);
    if (changed) emit(app, owner.accountId, { type: "items", sourceIds: [], count: 0 });
    return;
  }
  if (result.keyRejected && result.route) {
    markKeyRejected(app, result.keyFingerprint);
    console.warn("[api] Jev refused the server's Jev key (Admin → Smart filters); filters that use it are waiting");
  }
  // Posts Jev couldn't be asked about are asked again a minute later (the worker reports some only when others got answers).
  const unfinished = result.unfinished.filter((id) => itemIds.includes(id));
  const announce = job.payload.announce === true;
  if (unfinished.length && !result.keyRejected) {
    enqueue(app, "filter.judge", { itemIds: unfinished, announce }, { accountId: owner.accountId, maxAttempts: 4, runAfter: new Date(Date.now() + 60_000).toISOString() });
  }
  if (result.route) recordUsage(app, owner.accountId, result.verdicts.reduce((n, v) => n + v.inputTokens, 0), result.verdicts.length);

  const filters = new Map(app.db.all<FilterRow>("SELECT * FROM filters WHERE account_id = ? AND kind = 'smart'", owner.accountId).map((f) => [f.id, f]));
  // Posts that a filter dropped until this answer, which keeps them.
  const loosened = new Set<string>();
  for (const v of result.verdicts) {
    if (!itemIds.includes(v.itemId) || !filteredItem(app, owner, v.itemId)) continue; // deleted while Jev was asked
    for (const [key, p] of Object.entries(v.answers)) {
      const k = parseJudgeQuestionKey(key);
      const f = k && filters.get(k.filterId);
      if (!f || f.version !== k.version || !f.enabled) continue;
      const dropped = dropsPost(p, f.when_unsure);
      if (!dropped && droppedBefore(app, f, v.itemId)) loosened.add(v.itemId);
      recordVerdict(app, f, v.itemId, dropped, p);
    }
  }

  const kept = new Map<string, number>();
  const keptIds: string[] = [];
  const keep = (sourceId: string | null, itemId: string) => {
    if (!sourceId) return;
    kept.set(sourceId, (kept.get(sourceId) ?? 0) + 1);
    keptIds.push(itemId);
  };
  // No key to ask with: the posts stay as they are and are announced as a sync would have.
  const unjudged = result.route === null || result.keyRejected === true;
  let changed = false;
  const unasked: string[] = [];
  for (const itemId of itemIds) {
    if (unfinished.includes(itemId) && !result.keyRejected) continue;
    const item = filteredItem(app, owner, itemId);
    if (!item) continue;
    // A Basic filter changed while the post waited for Jev drops it, whatever Jev says or doesn't.
    const basic = judgeBasic(app, owner, item);
    if (basic?.dropping) {
      basic.record();
      if (applyFilters(app, owner, item, true, false)) changed = true;
      continue;
    }
    const fresh = item.workflow === "undecided" && item.is_new === 1;
    if (unjudged) {
      if (fresh) keep(item.source_id, itemId);
      continue;
    }
    const applying = item.source_id ? filtersBySource(app, owner.accountId, "smart", [item.source_id]).get(item.source_id) ?? [] : [];
    const verdicts = app.db.all<{ filter_id: string; version: number; dropped: number }>("SELECT filter_id, version, dropped FROM filter_verdicts WHERE item_id = ?", itemId);
    const current = verdicts.filter((x) => applying.some((f) => f.id === x.filter_id && f.version === x.version));
    if (!applying.length) {
      // The filter was turned off or removed meanwhile.
      if (fresh) keep(item.source_id, itemId);
      continue;
    }
    // Left out of what Jev was asked, because of a Basic filter that has since been changed or turned off.
    if (!result.verdicts.some((v) => v.itemId === itemId) && (item.workflow === "undecided" || applying.some((f) => droppedBefore(app, f, itemId)))) {
      unasked.push(itemId);
      continue;
    }
    // Decided once every filter that applies has answered as it is now; a filter changed meanwhile has queued its own re-check.
    if (current.length < applying.length) continue;
    const dropping = current.some((x) => x.dropped === 1);
    basic?.record();
    if (applyFilters(app, owner, item, dropping, loosened.has(itemId) || basic?.loosened === true)) changed = true;
    else if (!dropping && fresh) keep(item.source_id, itemId);
  }
  queueJudging(app, owner, unasked, { announce });
  // The preview title is one of the posts that stayed, never one a later job may still drop.
  if (announce && kept.size) notifyArrivals(app, owner.accountId, [...kept.entries()], undefined, keptIds);
  if (changed) emit(app, owner.accountId, { type: "items", sourceIds: [], count: 0 });
}

/** A filter.judge job that failed for good: its posts stay as they are, and new ones are announced as a sync would have. */
export function failJudging(app: App, { announce, itemIds }: JobPayload<"filter.judge">): void {
  if (announce !== true) return;
  const rows = app.db.all<{ id: string; account_id: string; source_id: string }>(
    `SELECT i.id, i.account_id, i.source_id FROM json_each(?) j JOIN items i ON i.id = j.value JOIN item_state st ON st.item_id = i.id
     WHERE i.source_id IS NOT NULL AND st.is_new = 1 AND st.workflow = 'undecided'`, JSON.stringify(itemIds))
    // One a Basic filter drops is about to be marked Ignored by its re-check.
    .filter((r) => !judgeBasic(app, { accountId: r.account_id }, r)?.dropping);
  for (const accountId of new Set(rows.map((r) => r.account_id))) {
    const mine = rows.filter((r) => r.account_id === accountId);
    const kept = new Map<string, number>();
    for (const r of mine) kept.set(r.source_id, (kept.get(r.source_id) ?? 0) + 1);
    notifyArrivals(app, accountId, [...kept.entries()], undefined, mine.map((r) => r.id));
  }
}

// ---------- preview ----------

/**
 * Judge the latest posts of a source or collection with words that aren't saved yet, so the person can see what a filter would
 * do before turning it on. Nothing about the posts changes; the tokens count like any other use of the key.
 */
export async function previewFilter(app: App, p: Principal, scope: AiFilterScope, rule: AiFilterRule): Promise<AiFilterPreview> {
  filterRow(app, p, "smart", scope); // a scope that isn't there is said first
  const key = keyFor(app, p);
  if (!key) {
    const hosted = app.config.mode === "hosted";
    throw new HttpError(409, "ai_unavailable", !serverKeyReady(app)
      ? hosted ? server.api.aiFilters.unavailableHosted : server.api.aiFilters.notSetUp
      : aiSettings(app, p).allowanceUsedUp
        ? hosted ? server.api.aiFilters.allowanceUsedHosted : server.api.aiFilters.allowanceUsedSelfHosted
        : server.api.aiFilters.includedInEvenMore);
  }
  const posts = latestPosts(app, p, scope, AI_FILTER_PREVIEW_POSTS);
  const question = questionFor(rule);
  const results = await askJevEach(app.config.jev, key, posts.map((post) => ({ state: postState(post), questions: { keep: question } })), { concurrency: PREVIEW_CONCURRENCY });
  // What Jev answered is billed even when another request failed, so it is counted first.
  const answered = results.filter((r): r is Exclude<typeof r, JevError> => !(r instanceof JevError));
  const inputTokens = answered.reduce((n, a) => n + a.inputTokens, 0);
  recordUsage(app, p.accountId, inputTokens, answered.length);
  const err = results.find((r): r is JevError => r instanceof JevError);
  if (err) {
    if (err.failure === "key_rejected") markKeyRejected(app, jevKeyFingerprint(key));
    throw new HttpError(err.failure === "key_rejected" ? 409 : 502, `ai_${err.failure}`, err.failure === "key_rejected"
      ? app.config.mode === "hosted" ? server.api.aiFilters.unavailableHosted : server.api.aiFilters.providerRejectedKey
      : err.failure === "busy" ? server.api.aiFilters.providerBusy : server.api.aiFilters.providerUnreachable);
  }
  const answers = answered;
  return {
    inputTokens,
    posts: posts.map((post, i) => {
      const keepProbability = answers[i]!.answers.keep!;
      return { itemId: post.id, title: post.title, sourceTitle: post.source_title, publishedAt: post.published_at, keepProbability, dropped: dropsPost(keepProbability, rule.whenUnsure) };
    }),
  };
}
