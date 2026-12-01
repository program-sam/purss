import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { server as copy } from "@purss/translations/server";
import { basicFilterSaveSchema } from "@purss/domain";
import type { AiFilterScope, AiJudgeResult } from "@purss/domain";
import { Database, migrate } from "../db/database.ts";
import type { App, Principal } from "../app.ts";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../testing.ts";
import { call, signIn, startTestServer } from "../features-testing.ts";
import { publicRouter } from "../routes/public.ts";
import { extraRouters } from "../routes/index.ts";
import { judgeInput, saveFilter } from "./ai-filters.ts";
import { getBasicFilter, saveBasicFilter } from "./basic-filters.ts";
import { createBasket, createCollection, deleteCollection, listCollections } from "./collections.ts";
import { deleteFilter } from "./filters.ts";
import { deleteItemNow } from "./item-store.ts";
import { cancelJob, completeLeasedJob, failLeasedJob, leaseJobs } from "./jobs.ts";
import { parseArchive } from "./archive-format.ts";
import { applyImport, stageImport, streamExport } from "./portability.ts";
import { listSources } from "./sources.ts";
import { changeState, keepItem } from "./state.ts";
import { setPreferences } from "./preferences.ts";
import { sourceStats } from "./statistics.ts";
import { applySyncBatch } from "./sync.ts";

/* Basic filters: what a sync stores is judged as it arrives, and a saved filter's recent posts in jobs that ask no AI model. */

const save = (app: App, p: Principal, scope: AiFilterScope, rule: object) => saveBasicFilter(app, p, scope, basicFilterSaveSchema.parse(rule));
const word = (value: string, over: object = {}) => ({ field: "text", value, ...over });
const fresh = (streamId: string, title: string, over: object = {}) =>
  entry(streamId, { title, summaryHtml: "<p>Nothing to see.</p>", crawledAt: new Date().toISOString(), publishedAt: new Date().toISOString(), ...over });
const sync = (app: App, p: Principal & { engineUserId: string }, ...entries: ReturnType<typeof entry>[]) => applySyncBatch(app, p.engineUserId, batch(entries));
const post = (app: App, title: string) => app.db.get<{ id: string; workflow: string; is_new: number; revision: number }>(
  "SELECT i.id, st.workflow, st.is_new, st.revision FROM items i JOIN item_state st ON st.item_id = i.id WHERE i.title = ?", title)!;
const states = (app: App) => Object.fromEntries(app.db.all<{ title: string; workflow: string }>("SELECT i.title, st.workflow FROM items i JOIN item_state st ON st.item_id = i.id").map((r) => [r.title, r.workflow]));
const jobs = (app: App, kind: string) => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND status = 'queued'", kind)!.n;

/** Run the waiting filter.judge jobs as the worker does; `smart` answers a Smart filter's questions (the chance of "keep"), none means there is no route. */
function runJudging(app: App, smart: (title: string) => number = () => 1): { asked: string[] } {
  const asked: string[] = [];
  for (;;) {
    const job = leaseJobs(app, ["filter.judge"], 1)[0];
    if (!job) return { asked };
    const input = judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!);
    const result: AiJudgeResult = { route: input.route, model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: input.requests.map((r) => {
      asked.push(r.state.title);
      return { itemId: r.itemId, inputTokens: 1, answers: Object.fromEntries(Object.keys(r.questions).map((k) => [k, smart(r.state.title)])) };
    }) };
    assert.equal(completeLeasedJob(app, job.id, job.leaseId, result), true);
  }
}

function setup(t: { after: (f: () => void) => void }) {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const source = makeSource(app, p, "Delta Notes", "feed/1");
  return { app, p, source };
}

/** A Smart filter can run only with the server's key. */
async function withKey(app: App): Promise<void> {
  const pub = await startTestServer(app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
  const admin = makeOwner(app, { admin: true });
  assert.equal((await call(app, pub.base, "PUT", "/api/admin/ai/key", signIn(app, admin.accountId), { key: "server-key-1234" })).status, 200);
  await pub.close();
}

test("a post a Basic filter drops is Ignored as it arrives: never announced, captured or sent to a Smart filter", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  app.db.run("UPDATE sources SET notify = 'on', full_text = 1 WHERE id = ?", source);
  save(app, p, { sourceId: source }, { drop: [word("giveaway")] });
  saveFilter(app, p, { sourceId: source }, { keep: "anything at all", drop: null, whenUnsure: "keep", enabled: true });

  sync(app, p, fresh("feed/1", "Giveaway of the week"), fresh("feed/1", "Sediment cores"));
  const dropped = post(app, "Giveaway of the week");
  assert.deepEqual([dropped.workflow, dropped.is_new, dropped.revision], ["ignored", 0, 1]);
  assert.equal(post(app, "Sediment cores").workflow, "undecided");
  assert.ok(app.db.get("SELECT 1 FROM state_log WHERE item_id = ? AND from_state = 'undecided' AND to_state = 'ignored'", dropped.id), "in the workflow log");
  assert.equal(jobs(app, "engine.mark_read"), 1, "mirrored to the engine as read");
  assert.equal(app.db.get("SELECT 1 FROM captures WHERE item_id = ?", dropped.id), undefined, "no readable copy is made of it");
  assert.ok(app.db.get("SELECT 1 FROM captures WHERE item_id = ?", post(app, "Sediment cores").id));
  assert.deepEqual(runJudging(app).asked, ["Sediment cores"], "the Smart filter is asked only about what stays");
  assert.equal(app.db.get<{ body: string | null }>("SELECT body FROM notifications WHERE kind = 'arrivals'")?.body?.includes("Giveaway") ?? false, false);

  sync(app, p, fresh("feed/1", "Another giveaway"));
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'arrivals'")!.n, 1, "a batch of nothing but dropped posts announces nothing");
  assert.equal(getBasicFilter(app, p, { sourceId: source })!.droppedCount, 2);
  assert.equal(sourceStats(app, p, source).stats.filteredOut, 2, "the statistics count them as filtered out");
});

test("with no key and no Pro plan a Basic filter works all the same, and a source's backlog is left as it came", (t) => {
  const { app, p } = setup(t);
  const later = makeSource(app, p, "Followed now", "feed/2", { settled: false, startFrom: "all" });
  save(app, p, { sourceId: later }, { keep: [word("tides")] });
  sync(app, p, fresh("feed/2", "Old post", { publishedAt: "2020-01-01T00:00:00.000Z" }), fresh("feed/2", "New post", { publishedAt: new Date(Date.now() + 1000).toISOString() }), fresh("feed/2", "On tides", { publishedAt: new Date(Date.now() + 1000).toISOString() }));
  assert.deepEqual(states(app), { "Old post": "undecided", "New post": "ignored", "On tides": "undecided" });
});

test("each field is looked for where it says, dropping wins, and keeping needs one match", (t) => {
  const { app, p } = setup(t);
  const run = (rule: object, e: object) => {
    const stream = `feed/${Math.random()}`;
    const source = makeSource(app, p, stream, stream);
    save(app, p, { sourceId: source }, rule);
    const title = `Title ${stream}`;
    sync(app, p, fresh(stream, title, { ...e, ...(("title" in e) ? {} : { title }) }));
    return app.db.get<{ workflow: string }>("SELECT st.workflow FROM items i JOIN item_state st ON st.item_id = i.id WHERE i.source_id = ?", source)!.workflow;
  };
  const is = (expected: string, rule: object, e: object) => assert.equal(run(rule, e), expected, `${JSON.stringify(rule)} on ${JSON.stringify(e)}`);
  const long = `<p>${"filler ".repeat(200)} sponsored at the very end</p>`;
  is("ignored", { drop: [word("sponsored")] }, { summaryHtml: null, contentHtml: long });
  is("undecided", { drop: [{ field: "title", value: "sponsored" }] }, { contentHtml: long });
  is("ignored", { drop: [{ field: "title", value: "sale" }] }, { title: "The great SALE" });
  is("undecided", { drop: [{ field: "title", value: "SALE", matchCase: true }] }, { title: "The great sale" });
  is("undecided", { drop: [{ field: "title", value: "sale" }] }, { title: "The great sales" });
  is("ignored", { drop: [{ field: "title", value: "sale", wholeWords: false }] }, { title: "The great sales" });
  is("ignored", { drop: [{ field: "title", value: "AT&T" }] }, { title: "AT&amp;T outage" });
  is("ignored", { drop: [{ field: "author", value: "ann lee" }] }, { author: "Bo Chan; Ann Lee" });
  is("ignored", { drop: [{ field: "author", value: "Turin T. C." }] }, { author: "Kaur; S.; Turin; T. C." });
  is("undecided", { drop: [{ field: "author", value: "Ann Lee" }] }, { author: "Ann Leeson" });
  is("ignored", { drop: [{ field: "author", value: "Smith A." }] }, { author: "Smith; a@example.org (A.)" });
  is("undecided", { drop: [{ field: "author", value: "Ann Lee" }] }, { author: "Ann; Lee" });
  is("ignored", { drop: [{ field: "author", value: "GROSS" }] }, { author: "Groß" });
  is("ignored", { drop: [{ field: "category", value: "Işık" }] }, { categories: ["ışık"] });
  is("ignored", { drop: [{ field: "category", value: "Book Review" }] }, { categories: ["News", "BOOK  REVIEW"] });
  is("undecided", { drop: [{ field: "category", value: "Book" }] }, { categories: ["Book Review"] });
  is("ignored", { keep: [{ field: "category", value: "Climate" }] }, {});
  is("undecided", { keep: [{ field: "category", value: "Climate" }, word("tides")] }, { summaryHtml: "<p>About tides.</p>" });
  is("ignored", { keep: [word("tides")], drop: [{ field: "author", value: "Ann Lee" }] }, { summaryHtml: "<p>About tides.</p>", author: "Ann Lee" });
});

test("saving re-checks the recent posts, looser conditions give back what is untouched, and turning off or removing restores nothing", (t) => {
  const { app, p, source } = setup(t);
  sync(app, p, ...["Giveaway one", "Giveaway two", "Giveaway opened", "Giveaway kept", "Giveaway to read", "Sediment"].map((x) => fresh("feed/1", x)));
  const act = (title: string, f: (id: string, revision: number) => void) => { const x = post(app, title); f(x.id, x.revision); };
  act("Giveaway opened", (id, expectedRevision) => changeState(app, p, id, { opened: true, expectedRevision }));
  act("Giveaway kept", (id) => keepItem(app, p, id, createBasket(app, p, { name: "Kept", captureMode: "metadata" }).id));
  act("Giveaway to read", (id, expectedRevision) => changeState(app, p, id, { workflow: "toread", expectedRevision }));
  save(app, p, { sourceId: source }, { drop: [word("giveaway")] });
  assert.equal(states(app)["Giveaway one"], "undecided", "off the request, in a job");
  assert.deepEqual(runJudging(app).asked, [], "nothing is asked of an AI model");
  assert.deepEqual(states(app), { "Giveaway one": "ignored", "Giveaway two": "ignored", "Giveaway opened": "undecided", "Giveaway kept": "undecided", "Giveaway to read": "toread", Sediment: "undecided" });

  act("Giveaway two", (id, expectedRevision) => changeState(app, p, id, { workflow: "undecided", expectedRevision }));
  save(app, p, { sourceId: source }, { drop: [word("giveaway"), word("sediment")] });
  runJudging(app);
  assert.equal(states(app)["Giveaway two"], "undecided", "the person's own change is the last word");
  assert.equal(states(app).Sediment, "ignored");

  save(app, p, { sourceId: source }, { drop: [word("giveaway"), word("sediment")], enabled: false });
  runJudging(app);
  assert.equal(states(app).Sediment, "ignored", "turned off: nothing is given back");
  save(app, p, { sourceId: source }, { drop: [word("giveaway")], enabled: true });
  runJudging(app);
  assert.deepEqual([states(app).Sediment, states(app)["Giveaway one"]], ["undecided", "ignored"], "it gives back what it would now keep");
  deleteFilter(app, p, "basic", { sourceId: source });
  assert.equal(states(app)["Giveaway one"], "ignored", "removed: nothing is given back");
  assert.equal(app.db.get("SELECT 1 FROM filter_verdicts"), undefined);

  save(app, p, { sourceId: source }, { drop: [word("sediment")] });
  runJudging(app);
  assert.equal(states(app)["Giveaway one"], "ignored", "a filter gives back only what it or another filter of now left");
});

test("a source that arrived Ignored stays Ignored, whatever filter is added", (t) => {
  const { app, p } = setup(t);
  const now = makeSource(app, p, "From now", "feed/2", { settled: false, startFrom: "now" });
  sync(app, p, fresh("feed/2", "Backlog", { publishedAt: "2026-01-01T00:00:00.000Z" }));
  assert.equal(states(app).Backlog, "ignored");
  save(app, p, { sourceId: now }, { drop: [word("giveaway")] });
  runJudging(app);
  assert.equal(states(app).Backlog, "ignored");
});

test("a post both kinds of filter cover comes back only when neither drops it, and is then shown to the Smart filter", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  const smart = (title: string) => (title.includes("tabloid") ? 0.02 : 0.9);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  save(app, p, { sourceId: source }, { drop: [word("giveaway")] });
  sync(app, p, fresh("feed/1", "Giveaway tabloid"), fresh("feed/1", "Giveaway serious"), fresh("feed/1", "Plain tabloid"));
  assert.deepEqual(runJudging(app, smart).asked, ["Plain tabloid"]);
  assert.deepEqual(states(app), { "Giveaway tabloid": "ignored", "Giveaway serious": "ignored", "Plain tabloid": "ignored" });

  // A looser Basic filter: what it dropped is given back, and the Smart filter then judges what it was never asked about.
  save(app, p, { sourceId: source }, { drop: [word("nothing like it")] });
  assert.deepEqual(runJudging(app, smart).asked.sort(), ["Giveaway serious", "Giveaway tabloid"]);
  assert.deepEqual(states(app), { "Giveaway tabloid": "ignored", "Giveaway serious": "undecided", "Plain tabloid": "ignored" }, "a post the Smart filter drops stays Ignored");

  // A looser Smart filter doesn't give back what the Basic one drops.
  save(app, p, { sourceId: source }, { drop: [word("giveaway")] });
  runJudging(app, smart);
  saveFilter(app, p, { sourceId: source }, { keep: "everything really", drop: null, whenUnsure: "keep", enabled: true });
  runJudging(app, () => 1);
  assert.deepEqual(states(app), { "Giveaway tabloid": "ignored", "Giveaway serious": "ignored", "Plain tabloid": "undecided" });

  // A Smart answer on its way while a Basic filter starts to drop the post: the post is dropped either way round.
  sync(app, p, fresh("feed/1", "Late sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  const input = judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!);
  save(app, p, { sourceId: source }, { drop: [word("giveaway"), word("sponsored")] });
  completeLeasedJob(app, job.id, job.leaseId, { route: "server", model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: input.requests.map((r) => ({ itemId: r.itemId, inputTokens: 1, answers: Object.fromEntries(Object.keys(r.questions).map((k) => [k, 1])) })) });
  assert.equal(states(app)["Late sponsored"], "ignored");
  runJudging(app, () => 1);
  assert.equal(states(app)["Late sponsored"], "ignored");
});

test("what a filter that is off or gone dropped stays Ignored, and a post dropped by both stays the other's when one goes", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  const input = judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!);
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  runJudging(app);
  assert.equal(states(app).Sponsored, "ignored");
  save(app, p, { sourceId: source }, { drop: [word("sponsored")], enabled: false });
  completeLeasedJob(app, job.id, job.leaseId, { route: "server", model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: input.requests.map((r) => ({ itemId: r.itemId, inputTokens: 1, answers: Object.fromEntries(Object.keys(r.questions).map((k) => [k, 1])) })) });
  assert.equal(states(app).Sponsored, "ignored", "a Smart answer to keep doesn't restore what a Basic filter, now off, dropped");

  sync(app, p, fresh("feed/1", "Tabloid giveaway"));
  runJudging(app, () => 0);
  assert.equal(states(app)["Tabloid giveaway"], "ignored");
  save(app, p, { sourceId: source }, { drop: [word("giveaway")], enabled: true });
  saveFilter(app, p, { sourceId: source }, { keep: "other words", drop: null, whenUnsure: "keep", enabled: true });
  runJudging(app, () => 1); // the Smart filter now keeps it, the Basic one drops it
  assert.equal(states(app)["Tabloid giveaway"], "ignored");
  deleteFilter(app, p, "smart", { sourceId: source });
  assert.ok(getBasicFilter(app, p, { sourceId: source })!.droppedCount >= 1, "still a filter's doing");
  save(app, p, { sourceId: source }, { drop: [word("nothing like it")] });
  runJudging(app);
  assert.equal(states(app)["Tabloid giveaway"], "undecided", "and given back by the filter that holds it");
});

test("a late Smart answer to older words leaves a loosened Basic filter its post to give back", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  const input = judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!);
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  runJudging(app);
  assert.equal(states(app).Sponsored, "ignored");
  saveFilter(app, p, { sourceId: source }, { keep: "other words", drop: null, whenUnsure: "keep", enabled: true });
  save(app, p, { sourceId: source }, { drop: [word("nothing like it")] });
  completeLeasedJob(app, job.id, job.leaseId, { route: "server", model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: input.requests.map((r) => ({ itemId: r.itemId, inputTokens: 1, answers: Object.fromEntries(Object.keys(r.questions).map((k) => [k, 1])) })) });
  runJudging(app, () => 1);
  assert.equal(states(app).Sponsored, "undecided");
});

test("a post a Basic filter has come to drop is not sent to Jev, and not announced when the job fails", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", source);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  assert.deepEqual(judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!).requests, []);
  assert.equal(failLeasedJob(app, job.id, job.leaseId, { error: "refused", retryable: false }), true);
  runJudging(app);
  assert.equal(states(app).Sponsored, "ignored");
  assert.equal(app.db.get("SELECT 1 FROM notifications WHERE kind = 'arrivals'"), undefined);
});

test("when a Smart job fails, what is announced is a post that stays, never one a Basic filter has come to drop", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", source);
  setPreferences(app, p.accountId, { notifications: { previews: true } });
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Tide Tables", { crawledAt: new Date(Date.now() - 60_000).toISOString() }), fresh("feed/1", "Sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  failLeasedJob(app, job.id, job.leaseId, { error: "refused", retryable: false });
  const told = app.db.all<{ body: string | null; item_id: string | null }>("SELECT body, item_id FROM notifications WHERE kind = 'arrivals'");
  assert.equal(told.length, 1);
  assert.ok(told[0]!.item_id === null || told[0]!.item_id === post(app, "Tide Tables").id);
  assert.ok(!(told[0]!.body ?? "").includes("Sponsored"));
});

test("a post left out of what Jev was asked, because of a Basic filter that is then turned off, is asked about and announced", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", source);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  assert.equal(judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!).requests.length, 0);
  save(app, p, { sourceId: source }, { drop: [word("sponsored")], enabled: false });
  completeLeasedJob(app, job.id, job.leaseId, { route: "server", model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: [] });
  assert.deepEqual(runJudging(app, () => 1).asked, ["Sponsored"]);
  assert.equal(states(app).Sponsored, "undecided");
  assert.ok(app.db.get("SELECT 1 FROM notifications WHERE kind = 'arrivals'"));
});

test("a post left out of a Smart re-check, because of a Basic filter that is then turned off, is still given back by it", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"), fresh("feed/1", "Tabloid"));
  runJudging(app, () => 0);
  saveFilter(app, p, { sourceId: source }, { keep: "everything", drop: null, whenUnsure: "keep", enabled: true });
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  const { requests } = judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!);
  assert.deepEqual(requests.map((r) => r.state.title), ["Tabloid"]);
  save(app, p, { sourceId: source }, { drop: [word("sponsored")], enabled: false });
  completeLeasedJob(app, job.id, job.leaseId, { route: "server", model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: requests.map((r) => ({ itemId: r.itemId, inputTokens: 1, answers: Object.fromEntries(Object.keys(r.questions).map((k) => [k, 1])) })) });
  assert.deepEqual(runJudging(app, () => 1).asked, ["Sponsored"]);
  assert.deepEqual(states(app), { Sponsored: "undecided", Tabloid: "undecided" });
});

test("a post a changed Basic filter drops while Jev can't be asked is not announced", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", source);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  completeLeasedJob(app, job.id, job.leaseId, { route: null, model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: [] });
  assert.equal(states(app).Sponsored, "ignored");
  assert.equal(app.db.get("SELECT 1 FROM notifications WHERE kind = 'arrivals'"), undefined);
});

test("a post deleted or dropped while Jev was asked holds nothing up, and one given back gets its readable copy", async (t) => {
  const { app, p, source } = setup(t);
  await withKey(app);
  app.db.run("UPDATE sources SET notify = 'on', full_text = 1 WHERE id = ?", source);
  saveFilter(app, p, { sourceId: source }, { keep: "serious news", drop: null, whenUnsure: "keep", enabled: true });
  sync(app, p, fresh("feed/1", "Sponsored"), fresh("feed/1", "Deleted"), fresh("feed/1", "Tabloid"));
  const job = leaseJobs(app, ["filter.judge"], 1)[0]!;
  const input = judgeInput(app, app.db.get<{ account_id: string; payload: string }>("SELECT account_id, payload FROM jobs WHERE id = ?", job.id)!);
  save(app, p, { sourceId: source }, { drop: [word("sponsored")] });
  app.db.tx(() => deleteItemNow(app, p, post(app, "Deleted").id));
  completeLeasedJob(app, job.id, job.leaseId, { route: "server", model: null, keyRejected: false, keyFingerprint: null, unfinished: [], verdicts: input.requests.map((r) => ({ itemId: r.itemId, inputTokens: 1, answers: Object.fromEntries(Object.keys(r.questions).map((k) => [k, 0])) })) });
  assert.deepEqual(states(app), { Sponsored: "ignored", Tabloid: "ignored" });
  assert.equal(app.db.get("SELECT 1 FROM notifications WHERE kind = 'arrivals'"), undefined);

  // Dropped on arrival, given back: it gets the readable copy it would have had.
  sync(app, p, fresh("feed/1", "Sponsored again"));
  const id = post(app, "Sponsored again").id;
  assert.equal(app.db.get("SELECT 1 FROM captures WHERE item_id = ?", id), undefined);
  deleteFilter(app, p, "smart", { sourceId: source });
  save(app, p, { sourceId: source }, { drop: [word("nothing like it")] });
  runJudging(app);
  assert.ok(app.db.get("SELECT 1 FROM captures WHERE item_id = ?", id));
});

test("a re-check an administrator cancels leaves posts as they are and announces nothing", (t) => {
  const { app, p, source } = setup(t);
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", source);
  sync(app, p, fresh("feed/1", "Giveaway"));
  const before = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications")!.n;
  save(app, p, { sourceId: source }, { drop: [word("giveaway")] });
  cancelJob(app, app.db.get<{ id: string }>("SELECT id FROM jobs WHERE kind = 'filter.judge'")!.id);
  assert.equal(states(app).Giveaway, "undecided");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications")!.n, before);
});

test("the dialog's values: every category and author of the source or collection with how many posts use it, the most used first", async (t) => {
  const { app, p, source } = setup(t);
  const pub = await startTestServer(app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
  t.after(() => pub.close());
  const session = signIn(app, p.accountId);
  const get = async (path: string) => (await call(app, pub.base, "GET", path, session)).json;
  const two = makeSource(app, p, "Two", "feed/2");
  const none = makeSource(app, p, "None", "feed/3");
  const col = createCollection(app, p, { name: "Science", emoji: null, mode: "sources", sourceIds: [source, two], query: null, view: "list" });
  sync(app, p,
    fresh("feed/1", "a", { categories: ["climate", "BOOK REVIEW"], author: "Ann Lee; Bo Chan" }), fresh("feed/1", "b", { categories: ["Climate", "climate"], author: "ANN LEE" }),
    fresh("feed/2", "c", { categories: ["Climate", "Book review"], author: "podcast@example.org (Radio)" }), fresh("feed/3", "d", { author: null }));
  assert.deepEqual(await get(`/api/sources/${source}/basic-filter/values`), {
    categories: [{ name: "Climate", count: 2 }, { name: "Book Review", count: 1 }], authors: [{ name: "ANN LEE", count: 2 }, { name: "Bo Chan", count: 1 }] });
  assert.deepEqual(await get(`/api/collections/${col.id}/basic-filter/values`), {
    categories: [{ name: "Climate", count: 3 }, { name: "Book Review", count: 2 }], authors: [{ name: "ANN LEE", count: 2 }, { name: "Bo Chan", count: 1 }, { name: "Radio", count: 1 }] });
  assert.deepEqual(await get(`/api/sources/${none}/basic-filter/values`), { categories: [], authors: [] });

  // A preview changes nothing; a rule with nothing in it isn't saved; someone else's source isn't there.
  const preview = await call(app, pub.base, "POST", `/api/collections/${col.id}/basic-filter/preview`, session, { drop: [{ field: "category", value: "book review" }] });
  assert.deepEqual(preview.json.posts.map((x: { title: string; dropped: boolean }) => [x.title, x.dropped]).sort(), [["a", true], ["b", false], ["c", true]]);
  assert.equal(app.db.get("SELECT 1 FROM filter_verdicts"), undefined);
  const empty = await call(app, pub.base, "PUT", `/api/sources/${source}/basic-filter`, session, { keep: [], drop: [] });
  assert.deepEqual([empty.status, empty.json.error.message], [400, copy.api.filters.nothingToFilter]);
  assert.equal((await call(app, pub.base, "PUT", `/api/sources/${source}/basic-filter`, session, { drop: [{ field: "text", value: "  " }] })).status, 400);
  const stranger = signIn(app, makeOwner(app, { admin: false }).accountId);
  for (const [method, tail, body] of [["GET", "", undefined], ["GET", "/values", undefined], ["PUT", "", { drop: [word("x")] }], ["POST", "/preview", { drop: [word("x")] }], ["DELETE", "", undefined]] as const)
    assert.equal((await call(app, pub.base, method, `/api/sources/${source}/basic-filter${tail}`, stranger, body)).status, 404, `${method} ${tail}`);

  // The sidebar's marks, and a filter going with its collection.
  await call(app, pub.base, "PUT", `/api/collections/${col.id}/basic-filter`, session, { drop: [word("x")] });
  await call(app, pub.base, "PUT", `/api/sources/${two}/basic-filter`, session, { drop: [word("x")] });
  assert.deepEqual(listSources(app, p).map((s) => [s.title, s.basicFiltered, s.aiFiltered]), [["Delta Notes", false, false], ["None", false, false], ["Two", true, false]]);
  assert.deepEqual(listCollections(app, p).filter((c) => c.id === col.id).map((c) => [c.basicFiltered, c.aiFiltered]), [[true, false]]);
  const query = createCollection(app, p, { name: "Saved search", emoji: null, mode: "filter", sourceIds: [], query: { field: "text", value: "x" }, view: "list" });
  assert.equal((await call(app, pub.base, "PUT", `/api/collections/${query.id}/basic-filter`, session, { drop: [word("x")] })).status, 400);
  deleteCollection(app, p, col.id);
  assert.equal(app.db.get("SELECT 1 FROM filters WHERE collection_id = ?", col.id), undefined);
});

test("categories follow the feed without a new version, and a worker that doesn't send them leaves them", (t) => {
  const { app, p } = setup(t);
  const e = fresh("feed/1", "Post", { categories: ["One"] });
  const held = () => app.db.get<{ categories: string | null; version: string }>("SELECT categories, current_version_id AS version FROM items WHERE title = 'Post'")!;
  sync(app, p, e);
  const { version } = held();
  sync(app, p, { ...e, categories: ["One", "Two"] });
  assert.deepEqual({ ...held() }, { categories: '["One","Two"]', version });
  sync(app, p, { ...e, categories: undefined });
  assert.equal(held().categories, '["One","Two"]');
  sync(app, p, { ...e, categories: [] });
  assert.equal(held().categories, null);
});

test("filters travel in an export: Basic as they were, Smart turned off, and one already there is kept", async (t) => {
  const a = makeTestApp(), b = makeTestApp();
  t.after(() => { a.cleanup(); b.cleanup(); });
  const pa = makeOwner(a.app), pb = makeOwner(b.app);
  const source = makeSource(a.app, pa, "Delta Notes", "feed/1");
  const col = createCollection(a.app, pa, { name: "Science", emoji: null, mode: "sources", sourceIds: [source], query: null, view: "list" });
  sync(a.app, pa, fresh("feed/1", "Giveaway", { categories: ["Ads"] }), fresh("feed/1", "Sediment"));
  const rule = { keep: [], drop: [{ field: "category", value: "Ads", wholeWords: true, matchCase: false }] };
  save(a.app, pa, { sourceId: source }, rule);
  save(a.app, pa, { collectionId: col.id }, { keep: [word("sediment")], enabled: false });
  saveFilter(a.app, pa, { sourceId: source }, { keep: "serious news", drop: "gossip", whenUnsure: "drop", enabled: true });
  runJudging(a.app);

  const parts: string[] = [];
  await streamExport(a.app, pa, (c) => { parts.push(c); });
  const doc = JSON.parse(parts.join(""));
  parseArchive(doc);
  assert.equal(doc.filters.length, 3);

  const importAll = () => applyImport(b.app, pb, stageImport(b.app, pb, doc).token);
  assert.equal(importAll().created.filters, 3);
  const rows = b.app.db.all<{ kind: string; on: number; scope: string; conditions: string | null; keep_text: string | null; when_unsure: string }>(
    `SELECT f.kind, f.enabled AS "on", COALESCE(s.title, c.name) AS scope, f.conditions, f.keep_text, f.when_unsure FROM filters f LEFT JOIN sources s ON s.id = f.source_id LEFT JOIN collections c ON c.id = f.collection_id ORDER BY f.kind, scope`);
  assert.deepEqual(rows.map((r) => [r.kind, r.scope, r.on]), [["basic", "Delta Notes", 1], ["basic", "Science", 0], ["smart", "Delta Notes", 0]]);
  assert.deepEqual(JSON.parse(rows[0]!.conditions!), rule);
  assert.deepEqual([rows[2]!.keep_text, rows[2]!.when_unsure], ["serious news", "drop"]);
  assert.deepEqual(states(b.app), states(a.app), "the posts come with the state they had");
  assert.equal(jobs(b.app, "filter.judge"), 0);
  assert.equal(b.app.db.get<{ categories: string }>("SELECT categories FROM items WHERE title = 'Giveaway'")!.categories, '["Ads"]');

  const mine = b.app.db.get<{ id: string }>("SELECT id FROM sources WHERE title = 'Delta Notes'")!.id;
  save(b.app, pb, { sourceId: mine }, { drop: [word("mine")] });
  assert.equal(importAll().created.filters, 0);
  assert.equal(getBasicFilter(b.app, pb, { sourceId: mine })!.drop[0]!.value, "mine", "a filter already there is kept");
});

test("Smart filters and what they decided come through the migration, and a stored preference that is gone is taken out", (t) => {
  const dir = path.join(import.meta.dirname, "../db/migrations");
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
  for (const file of ["001_schema.sql", "002_episode_covers.sql"]) {
    db.exec(readFileSync(path.join(dir, file), "utf8"));
    db.run("INSERT INTO schema_migrations VALUES (?, '')", file);
  }
  // What the rows belong to.
  db.run("INSERT INTO accounts (id, created_at) VALUES ('a', '')");
  db.run("INSERT INTO sources (id, account_id, kind, title, origin, health, created_at) VALUES ('s', 'a', 'feed', 's', '', 'ok', '')");
  db.run("INSERT INTO items (id, number, account_id, source_id, kind, title, discovered_at, listed_at, created_at, updated_at) VALUES ('i', 1, 'a', 's', 'article', 't', '', '', '', '')");
  db.run("INSERT INTO ai_filters (id, account_id, source_id, keep_text, drop_text, when_unsure, enabled, version, created_at, updated_at) VALUES ('f', 'a', 's', 'keep', 'drop', 'drop', 0, 3, 'c', 'u')");
  db.run("INSERT INTO ai_filter_verdicts VALUES ('f', 'i', 'a', 3, 0.2, 1, 5, 'j')");
  db.run("INSERT INTO preferences (account_id, value, updated_at) VALUES ('a', ?, '')", JSON.stringify({ density: "compact", mutedWords: [] }));
  migrate(db);
  assert.deepEqual({ ...db.get<object>("SELECT * FROM filters") }, { id: "f", account_id: "a", kind: "smart", source_id: "s", collection_id: null, keep_text: "keep", drop_text: "drop", when_unsure: "drop", conditions: null, enabled: 0, version: 3, created_at: "c", updated_at: "u" });
  assert.deepEqual({ ...db.get<object>("SELECT * FROM filter_verdicts") }, { filter_id: "f", item_id: "i", account_id: "a", version: 3, keep_probability: 0.2, dropped: 1, applied_revision: 5, judged_at: "j" });
  assert.equal(db.get<{ value: string }>("SELECT value FROM preferences")!.value, '{"density":"compact"}');
  assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name LIKE 'ai_filter%'"), undefined);
});
