import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { makeSource } from "../testing.ts";
import { listItems } from "./items.ts";
import { changeState } from "./state.ts";
import { createCollection } from "./collections.ts";
import { setPreferences } from "./preferences.ts";
import type { App } from "../app.ts";
import { ago, addItem, revision, setup } from "./returning-testing.ts";
import type { Owner } from "./returning-testing.ts";

const { shared } = server.api;

/** Every page of a Home list, one request after another, with something allowed to change between requests. */
function pages(app: App, p: Owner, query: { scope: string; filter?: "undecided" | "new"; limit: number }, between: (page: number) => void = () => {}): string[] {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 400; n++) {
    const page = listItems(app, p, { filter: "undecided", ...query, cursor, mix: "home" });
    out.push(...page.items.map((i) => i.id));
    between(n);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}
const noRepeats = (ids: string[]) => assert.equal(new Set(ids).size, ids.length, "no item twice");
const feedItem = (app: App, p: Owner, src: string, minutesAgo: number) => addItem(app, p, src, { publishedAt: ago(minutesAgo * 60_000), discoveredAt: ago(minutesAgo * 60_000) });
const setWorkflow = (app: App, p: Owner, id: string, workflow: "toread" | "finished" | "ignored" | "inprogress") => changeState(app, p, id, { workflow, expectedRevision: revision(app, id) });

test("Home lists only Undecided items, newest first; nothing put aside, started, finished or ignored", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const quiet = makeSource(app, p, "Quiet", "feed/1");
  const busy = makeSource(app, p, "Busy", "feed/2");
  const col = createCollection(app, p, { name: "News", emoji: null, mode: "sources", sourceIds: [quiet, busy], query: null, view: "list" });
  // Yesterday's item from a quiet source, put aside, and today's from a busy one, some already dealt with.
  const old = feedItem(app, p, quiet, 60 * 24);
  setWorkflow(app, p, old, "toread");
  const today = [1, 2, 3, 4, 5, 6].map((h) => feedItem(app, p, busy, h * 60));
  setWorkflow(app, p, today[0]!, "ignored");
  setWorkflow(app, p, today[1]!, "finished");
  setWorkflow(app, p, today[2]!, "toread");
  setWorkflow(app, p, today[3]!, "inprogress");
  const expected = [today[4], today[5]];
  // Pages that end inside the list and at its end both carry on where they stopped.
  for (const scope of [`collection:${col.id}`, "home"]) for (const limit of [1, 2, 3, 10]) {
    assert.deepEqual(pages(app, p, { scope, limit }), expected, `${scope}, ${limit} a page: Undecided newest first`);
  }
  // The New-only layout keeps its own filter: New items still Undecided first, then those put aside, each newest first.
  app.db.run("UPDATE item_state SET is_new = CASE WHEN item_id IN (?, ?) THEN 1 ELSE 0 END", today[5]!, old);
  assert.deepEqual(pages(app, p, { scope: "home", filter: "new", limit: 10 }), [today[5], old]);
  assert.throws(() => listItems(app, p, { scope: "home", cursor: "garbage", mix: "home" }), /expired/);
});

test("paging a Home list visits every item once; what arrives meanwhile waits for a refresh", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const a = makeSource(app, p, "A", "feed/1");
  const b = makeSource(app, p, "B", "feed/2");
  for (let i = 0; i < 40; i++) feedItem(app, p, a, 1 + i * 3);
  for (let i = 0; i < 25; i++) feedItem(app, p, b, 2 + i * 5);
  const arrivals: string[] = [];
  const got = pages(app, p, { scope: "home", limit: 7 }, (n) => { if (n === 0) arrivals.push(feedItem(app, p, a, 0), feedItem(app, p, b, 9999)); });
  noRepeats(got);
  assert.equal(got.length, 65);
  assert.ok(arrivals.every((id) => !got.includes(id)), "an arrival, even a backdated one, waits for a refresh");
  assert.equal(pages(app, p, { scope: "home", limit: 7 }).length, 67);
});

test("Home lists only the sources that have a box on Home", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const shown = makeSource(app, p, "Shown", "feed/1");
  const hidden = makeSource(app, p, "Hidden", "feed/2");
  const both = makeSource(app, p, "Both", "feed/3");
  const loose = makeSource(app, p, "Loose", "feed/4");
  createCollection(app, p, { name: "Shown box", emoji: null, mode: "sources", sourceIds: [shown, both], query: null, view: "list" });
  const b = createCollection(app, p, { name: "Hidden box", emoji: null, mode: "sources", sourceIds: [hidden, both], query: null, view: "list" });
  app.db.run("UPDATE collections SET show_on_home = 0 WHERE id = ?", b.id);
  for (const [src, n] of [[shown, 3], [hidden, 3], [both, 2], [loose, 2]] as const) for (let i = 0; i < n; i++) feedItem(app, p, src, 10 + i);
  const titles = () => new Set(pages(app, p, { scope: "home", limit: 4 }).map((id) => app.db.get<{ t: string }>("SELECT s.title AS t FROM items i JOIN sources s ON s.id = i.source_id WHERE i.id = ?", id)!.t));
  assert.deepEqual(titles(), new Set(["Shown", "Both", "Loose"]), "a source only in a hidden box is not on Home");
  setPreferences(app, p.accountId, { homeOther: false });
  assert.deepEqual(titles(), new Set(["Shown", "Both"]), "Other sources is hidden from Home too");
  app.db.run("UPDATE collections SET show_on_home = 1 WHERE id = ?", b.id);
  assert.ok(titles().has("Hidden"), "and shown again");
});

test("Home lists of scopes that are not a set of sources keep Home's filter and order", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const a = makeSource(app, p, "A", "feed/1");
  const ids = [feedItem(app, p, a, 5), feedItem(app, p, a, 4), feedItem(app, p, a, 3)];
  for (const id of ids.slice(0, 2)) setWorkflow(app, p, id, "toread");
  assert.deepEqual(listItems(app, p, { scope: "toread", filter: "undecided", limit: 10, mix: "home" }).items.map((i) => i.id), [], "nothing in the queue is Undecided");
  const saved = createCollection(app, p, { name: "Filter", emoji: null, mode: "filter", sourceIds: [], query: { all: [{ field: "source", value: [a] }] }, view: "list" });
  assert.deepEqual(listItems(app, p, { scope: `collection:${saved.id}`, filter: "undecided", limit: 10, mix: "home" }).items.map((i) => i.id), [ids[2]]);
  assert.throws(() => listItems(app, p, { scope: "collection:col_missing", limit: 10, mix: "home" }), { message: server.api.http.notFound(shared.thatCollection) });
});
