import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import type { SyncEntry } from "@purss/domain";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../testing.ts";
import type { App, Principal } from "../app.ts";
import { buildDataset } from "../../../../scripts/dataset.ts";
import type { Dataset } from "../../../../scripts/dataset.ts";
import { call, signIn, startTestServer } from "../features-testing.ts";
import type { TestSession } from "../features-testing.ts";
import { extraRouters } from "../routes/index.ts";
import { publicRouter } from "../routes/public.ts";
import { applySyncBatch } from "./sync.ts";
import { createBasket, createCollection } from "./collections.ts";
import { listItems } from "./items.ts";
import { viewTuning } from "./item-view.ts";
import { insertItem } from "./item-store.ts";
import { keepItem } from "./state.ts";
import { putAnnotation } from "./annotations.ts";

/*
 * Size defects only show above a few thousand items: a lookup without an index costs nothing on a test database and a minute
 * on a real one. These tests ask the real server for what the app asks for on opening and on every list, record every
 * query it runs, and look at how the database plans each one, on accounts generated like real ones (scripts/dataset.ts).
 *
 * A plan does not depend on how many rows there are (the database keeps no statistics), so the accounts here are a few
 * thousand items, which has every state, kept items, captures and notifications for each query to run on, rather than the
 * 100,000 the size guard describes. Timings are not asserted: they are measured by hand (docs/development.md, "The size guard").
 */

type Seen = { sql: string; params: unknown[] };

/** Record every query that runs while `run` does (a request to the in-process server, or a call), so no query has to be copied into a test. */
async function recordQueries<T>(app: App, run: () => T | Promise<T>): Promise<{ result: T; seen: Seen[] }> {
  const seen: Seen[] = [];
  const db = app.db as unknown as Record<"get" | "all" | "run", (sql: string, ...params: unknown[]) => unknown>;
  const original = { get: db.get, all: db.all, run: db.run };
  for (const name of ["get", "all", "run"] as const) {
    db[name] = (sql, ...params) => { seen.push({ sql, params }); return original[name].call(app.db, sql, ...params); };
  }
  try {
    return { result: await run(), seen };
  } finally {
    db.get = original.get;
    db.all = original.all;
    db.run = original.run;
  }
}

// ---------- reading a plan ----------

/** The tables that grow with an account's items, which a query must never read whole. */
const LARGE_TABLES = new Set(["items", "item_state", "item_versions", "external_ids", "basket_items", "stored_objects", "notifications", "captures", "annotations", "item_images", "state_log"]);
const NOT_AN_ALIAS = new Set(["where", "left", "right", "inner", "cross", "join", "on", "set", "group", "order", "limit", "using", "natural", "union", "values", "select", "window", "returning"]);

type Reading = { line: string; table: string; scan: boolean; index: string | null; covering: boolean; partial: boolean };

/** What a statement's plan reads: each table (under the name the plan gives it), by scan or by search, and through which index. */
function readings(app: App, { sql, params }: Seen): Reading[] {
  if (!/^\s*(SELECT|WITH|UPDATE|DELETE)\b/i.test(sql)) return [];
  const tableOf = new Map<string, string>();
  for (const m of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+([a-z_]\w*)(?:\s+(?:AS\s+)?([a-z_]\w*))?/gi)) {
    tableOf.set(m[1]!.toLowerCase(), m[1]!.toLowerCase());
    if (m[2] && !NOT_AN_ALIAS.has(m[2].toLowerCase())) tableOf.set(m[2].toLowerCase(), m[1]!.toLowerCase());
  }
  const lines = app.db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])).map((r) => String(r.detail));
  return lines.flatMap((line): Reading[] => {
    const m = /^(SCAN|SEARCH)\s+(\S+)(?:\s+EXISTS)?(?:\s+USING\s+(COVERING\s+)?INDEX\s+(\S+))?/.exec(line);
    if (!m) return [];
    const index = m[4] ?? null;
    const definition = index ? app.db.get<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", index)?.sql ?? "" : "";
    return [{ line, table: tableOf.get(m[2]!.toLowerCase()) ?? m[2]!.toLowerCase(), scan: m[1] === "SCAN", index, covering: !!m[3], partial: /\bWHERE\b/i.test(definition) }];
  });
}

const planLines = (app: App, q: Seen) => app.db.raw.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...(q.params as never[])).map((r) => String(r.detail));
const brief = (q: Seen) => q.sql.replace(/\s+/g, " ").slice(0, 110);

/** Plan lines that read a whole large table, or a whole index of one, where the query should look rows up. A partial index holds only the rare rows, so reading all of it is the design. */
function wholeReads(app: App, queries: Seen[]): string[] {
  return queries.flatMap((q) => readings(app, q).filter((r) => r.scan && LARGE_TABLES.has(r.table) && !r.partial).map((r) => `${r.line}  <-  ${brief(q)}`));
}

/** Counting an account's items or states: answered from a covering index alone, never by visiting the rows. */
function isCount(sql: string): boolean {
  return /^\s*SELECT\b.*\bCOUNT\(\*\)/is.test(sql) && /\bFROM\s+(items|item_state)\b/i.test(sql) && !/\bJOIN\b/i.test(sql) && !/\bLIMIT\b/i.test(sql);
}

function assertCountsFromIndexes(app: App, queries: Seen[]): void {
  const counts = queries.filter((q) => isCount(q.sql));
  for (const q of counts) {
    const reads = readings(app, q).filter((r) => LARGE_TABLES.has(r.table));
    assert.ok(reads.length > 0 && reads.every((r) => r.covering), `a count reads a covering index alone:\n${planLines(app, q).join("\n")}\n  <-  ${brief(q)}`);
    if (/\bFROM\s+item_state\b/i.test(q.sql)) assert.ok(reads.every((r) => r.partial), `the count of states reads the partial index of the rare rows, not every row:\n${planLines(app, q).join("\n")}`);
  }
}

// ---------- generated accounts, served by the real server ----------

const DATA_ROOT = path.resolve(import.meta.dirname, "../../../../data");

type World = { data: Dataset; app: App; p: Principal & { engineUserId: string }; base: string; session: TestSession; close: () => Promise<void> };
const worlds = new Map<string, Promise<World>>();

/** An account with 40 sources, built through the product's own code. `startFrom: "now"` follows from now, so most of its items arrived Ignored. */
function world(startFrom: "all" | "now", items: number): Promise<World> {
  let made = worlds.get(startFrom);
  if (!made) {
    made = (async () => {
      mkdirSync(DATA_ROOT, { recursive: true });
      const dir = mkdtempSync(path.join(DATA_ROOT, "test-dataset-"));
      const data = buildDataset({ dir, accounts: 1, sources: 40, items, seed: 7, startFrom });
      const server = await startTestServer(data.app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
      const p = data.accounts[0]!.principal;
      return { data, app: data.app, p, base: server.base, session: signIn(data.app, p.accountId), close: async () => { await server.close(); data.close(); rmSync(dir, { recursive: true, force: true }); } };
    })();
    worlds.set(startFrom, made);
  }
  return made;
}
after(async () => { for (const made of worlds.values()) await (await made).close(); });

/**
 * GET a path from the server and return the answer with every query the server ran for it. A write goes first, as in use: counts are
 * kept only until something is written, so each read works them out again.
 */
async function read(w: World, path: string): Promise<{ json: any; seen: Seen[] }> {
  w.app.db.run("UPDATE accounts SET status = status WHERE id = ?", w.p.accountId);
  const { result, seen } = await recordQueries(w.app, () => call(w.app, w.base, "GET", path, w.session));
  assert.equal(result.status, 200, `${path}: ${result.text.slice(0, 200)}`);
  return { json: result.json, seen };
}

/** The queries that fetch a page of a list, in its order: read from an index in order, or (`sorted`) sorted from the few rows of a source. */
const pageQueries = (seen: Seen[], sorted = false) => seen.filter((q) => (sorted ? /ORDER BY \+\(sort_key\)/ : /ORDER BY sort_key/).test(q.sql));

/** What a page read in order must be: items found through an index by the account, no sort of the rest, no whole table, no text index. */
function assertReadInOrder(app: App, queries: Seen[], what: string): void {
  assert.ok(queries.length > 0, `${what}: the page was fetched`);
  for (const q of queries) {
    const lines = planLines(app, q).join("\n");
    assert.ok(!/TEMP B-TREE FOR ORDER BY/.test(lines), `${what} is read in order, not sorted:\n${lines}`);
    assert.ok(readings(app, q).some((r) => r.table === "items" && !r.scan && /\baccount_id=\?/.test(r.line)), `${what} finds the account's items through an index:\n${lines}`);
    assert.deepEqual(wholeReads(app, [q]), [], what);
    assert.ok(!/items_fts|\btemp\./.test(q.sql), `${what} asks nothing of the text index or a temporary table`);
  }
}

// ---------- GET /api/bootstrap ----------

test("opening the app (GET /api/bootstrap) reads no whole table, counts from covering indexes alone, and writes nothing about the account", async () => {
  const w = await world("all", 2000);
  const { json, seen } = await read(w, "/api/bootstrap");
  assert.ok(json.sources.length > 0 && json.collections.length > 0 && json.baskets.length > 0, "the account is answered");
  assert.ok(seen.some((q) => /FROM sync_checkpoints/.test(q.sql)) && seen.some((q) => /FROM storage_accounts/.test(q.sql)), "the recording saw the route's own queries and the plan's usage");
  assert.ok(seen.filter((q) => isCount(q.sql)).length >= 2, "the recording saw the counts of items and of states");

  assert.deepEqual(wholeReads(w.app, seen), []);
  assertCountsFromIndexes(w.app, seen);
  const writes = seen.filter((q) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q.sql));
  assert.deepEqual(writes.filter((q) => !/^\s*(INSERT INTO|UPDATE|DELETE FROM)\s+(sessions|jobs)\b/i.test(q.sql)).map(brief), [], "nothing kept up to date, nothing of the account written");
});

// ---------- item pages ----------

test("every list order is read from an index in order, the next pages of Home's queue too", async () => {
  const w = await world("all", 2000);
  const collection = (await read(w, "/api/bootstrap")).json.collections.find((c: { mode: string }) => c.mode === "sources").id as string;
  const orders: [string, string][] = [
    ["the default order", "scope=all"], ["title order", "scope=all&sort=title"], ["kept-time order", "scope=all&sort=kept"], ["source order", "scope=all&sort=source"],
    ["New items", "scope=all&filter=new"], ["a collection of sources", `scope=collection:${collection}`],
  ];
  for (const [what, query] of orders) {
    const { json, seen } = await read(w, `/api/items?${query}&limit=50`);
    assert.ok(json.items.length > 0, `${what} has items`);
    assertReadInOrder(w.app, pageQueries(seen), what);
  }

  // Home's queue, paged: what is undecided first and then what is left, a page after another, each read from the index in order.
  const seenIds: string[] = [];
  let cursor: string | null = null;
  for (let page = 1; page <= 3; page++) {
    const { json, seen } = await read(w, `/api/items?scope=home&mix=home&filter=undecided&limit=20${cursor ? `&cursor=${cursor}` : ""}`);
    assert.equal(json.items.length, 20, `Home's page ${page} is full`);
    assertReadInOrder(w.app, pageQueries(seen), `Home's page ${page}`);
    seenIds.push(...json.items.map((i: { id: string }) => i.id));
    cursor = json.nextCursor;
    assert.ok(cursor, `there is a page after page ${page}`);
  }
  assert.equal(new Set(seenIds).size, seenIds.length, "no item twice");
});

test("a source's few items are sorted from its own rows for the kept-time and source orders, not looked for along the account's index", async () => {
  const w = await world("all", 2000);
  const source = w.data.accounts[0]!.sourceIds[0]!;
  for (const sort of ["kept", "source"]) {
    for (const query of [`scope=source:${source}`, `scope=all&source=${source}`]) {
      const { seen } = await read(w, `/api/items?${query}&sort=${sort}&limit=5`);
      const pages = pageQueries(seen, true);
      assert.ok(pages.length > 0, `${sort}, ${query}: sorted, not read in index order`);
      for (const q of pages) {
        const reads = readings(w.app, q).filter((r) => r.table === "items");
        assert.ok(reads.length > 0 && reads.every((r) => !r.scan && /\baccount_id=\? AND source_id=\?/.test(r.line)), `${sort}, ${query}: the source's own rows are found by the source:\n${planLines(w.app, q).join("\n")}`);
      }
    }
  }
});

test("the queue page and Home's rows find what was put aside or started by its state, and fetch their items by id", async () => {
  const w = await world("all", 2000);
  w.app.db.run("UPDATE accounts SET last_visit_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", w.p.accountId);
  const queue = await read(w, "/api/items?scope=toread&limit=5");
  const home = await read(w, "/api/home");
  assert.ok(queue.json.items.length > 0 && home.json.since && home.json.toRead.items.length > 0, "every part of Home is in play");

  const byState = (seen: Seen[]) => seen.filter((q) => /\bst\.workflow (IN \(|= ')/.test(q.sql) && /\bORDER BY\b/.test(q.sql));
  assert.ok(byState(queue.seen).length >= 1 && byState(home.seen).length >= 3, "the queue page and Home's three rows");
  for (const q of [...byState(queue.seen), ...byState(home.seen)]) {
    const reads = readings(w.app, q);
    assert.ok(reads.some((r) => r.table === "item_state" && !r.scan && /\bworkflow=\?/.test(r.line)), `found by state:\n${planLines(w.app, q).join("\n")}`);
    assert.ok(reads.filter((r) => r.table === "items").every((r) => !r.scan && /\bid=\?/.test(r.line)), `the items are looked up by id:\n${planLines(w.app, q).join("\n")}`);
  }

  // Back from a long absence: "since the last visit" is read from the New rows, not from everything that arrived since.
  const sinceNew = home.seen.filter((q) => /\bGROUP BY\b/i.test(q.sql) && /\bst\.is_new = 1\b/.test(q.sql));
  assert.ok(sinceNew.length > 0, "Home worked out what is New since the last visit");
  for (const q of sinceNew) assert.ok(readings(w.app, q).some((r) => r.table === "item_state" && r.partial), `read from the partial index of New rows:\n${planLines(w.app, q).join("\n")}`);
  assert.deepEqual(wholeReads(w.app, [...queue.seen, ...home.seen]), []);
});

// ---------- the notes a page shows ----------

/** The statements that read the person's notes for a set of items: a kept item's first note line (kept-display.ts) and a search's note snippets (search.ts). */
const notesLookups = (seen: Seen[]) => seen.filter((q) => /\bFROM annotations\b/.test(q.sql) && /\bbody IS NOT NULL\b/.test(q.sql) && /\bitem_id IN \(/.test(q.sql));

/** The notes of a page's items are found by item, through the index of an item's annotations; reading the index of the account's annotations instead visits every note and highlight the person has made, for each page. */
function assertNotesFoundByItem(app: App, queries: Seen[], what: string): void {
  assert.ok(queries.length > 0, `${what}: the notes were looked up`);
  for (const q of queries) {
    const reads = readings(app, q).filter((r) => r.table === "annotations");
    assert.ok(reads.length > 0 && reads.every((r) => !r.scan && r.index === "annotations_item" && /\bitem_id=\?/.test(r.line)), `${what}: the page's items are looked up by item, not by account:\n${planLines(app, q).join("\n")}`);
  }
}

test("the notes shown on a page of kept items, on one item, in a search and when an item is opened are found by item, not read from all the account's annotations", async () => {
  const w = await world("all", 2000);
  const basket = w.app.db.get<{ id: string }>("SELECT basket_id AS id FROM basket_items GROUP BY basket_id ORDER BY COUNT(*) DESC LIMIT 1")!.id;
  const keptIds = w.app.db.all<{ id: string }>("SELECT item_id AS id FROM basket_items WHERE basket_id = ? ORDER BY item_id LIMIT 5", basket).map((r) => r.id);
  const otherId = w.app.db.get<{ id: string }>("SELECT id FROM items WHERE account_id = ? AND id NOT IN (SELECT item_id FROM basket_items) ORDER BY id LIMIT 1", w.p.accountId)!.id;
  assert.equal(keptIds.length, 5, "the basket holds kept items");
  const id = (n: number) => `ann_${String(n).padStart(26, "0")}`;
  const at = () => new Date().toISOString();
  // Notes and highlights with comments on kept items, and notes elsewhere: the rows an account-wide read would have to visit.
  keptIds.forEach((itemId, n) => putAnnotation(w.app, w.p, itemId, id(n), { kind: "note", body: `Kept note ${n}\nsecond line`, updatedAt: at() } as never));
  putAnnotation(w.app, w.p, otherId, id(10), { kind: "note", body: "Only here: zzquuxnote", updatedAt: at() } as never);
  putAnnotation(w.app, w.p, keptIds[0]!, id(11), { kind: "highlight", quote: { exact: "a passage", prefix: "", suffix: "" }, position: null, target: null, body: "A comment on it", updatedAt: at() } as never);

  const page = await read(w, `/api/items?scope=basket:${basket}&limit=50`);
  assert.deepEqual(page.json.items.filter((i: { kept?: { noteLine: string | null } }) => i.kept?.noteLine).map((i: { id: string; kept: { noteLine: string } }) => [i.id, i.kept.noteLine]).sort(),
    keptIds.map((itemId, n) => [itemId, `Kept note ${n}`]).sort(), "the page shows the first line of each kept item's note");
  assertNotesFoundByItem(w.app, notesLookups(page.seen), "a page of kept items");

  const one = await read(w, `/api/items/${keptIds[1]}`);
  assert.equal(one.json.kept.noteLine, "Kept note 1");
  assertNotesFoundByItem(w.app, notesLookups(one.seen), "one kept item");

  const search = await read(w, "/api/search?q=zzquuxnote");
  assert.deepEqual(search.json.items.map((i: { id: string }) => i.id), [otherId]);
  assert.ok(/zzquuxnote/.test(search.json.noteSnippets[otherId]), "the search shows the words of the note that matched");
  assertNotesFoundByItem(w.app, notesLookups(search.seen), "a search");

  const opened = await read(w, `/api/items/${keptIds[0]}/annotations`);
  assert.equal(opened.json.annotations.length, 2, "the item's note and highlight");
  assertNotesFoundByItem(w.app, opened.seen.filter((q) => /\bFROM annotations\b/.test(q.sql) && /\bitem_id = \?/.test(q.sql)), "an opened item's annotations");
});

// ---------- an account followed from now ----------

test("an account that followed its sources from now has most items Ignored: Home and the counts leave them out, and a page still reads in order", async () => {
  const w = await world("now", 1000);
  const n = (sql: string) => w.app.db.get<{ n: number }>(sql, w.p.accountId)!.n;
  const ignored = n("SELECT COUNT(*) AS n FROM item_state WHERE account_id = ? AND workflow = 'ignored'");
  assert.ok(ignored > 1000 * 0.6, `most items are backlog, which arrived Ignored (${ignored} of 1000)`);
  assert.equal(n("SELECT COUNT(*) AS n FROM item_state WHERE account_id = ? AND workflow = 'ignored' AND is_new = 1"), 0, "and none of them is New");
  const ignoredIds = new Set(w.app.db.all<{ id: string }>("SELECT item_id AS id FROM item_state WHERE account_id = ? AND workflow = 'ignored'", w.p.accountId).map((r) => r.id));

  const collection = (await read(w, "/api/bootstrap")).json.collections.find((c: { mode: string }) => c.mode === "sources").id as string;
  const was = viewTuning.countFromRowsBelowShare;
  viewTuning.countFromRowsBelowShare = 5; // the collection's total is counted from its rows, not from the counts
  try {
    const bootstrap = await read(w, "/api/bootstrap");
    const home = await read(w, "/api/home");
    const feed = await read(w, "/api/items?scope=home&mix=home&filter=undecided&limit=50");
    const plain = await read(w, "/api/items?scope=all&limit=50");
    const inCollection = await read(w, `/api/items?scope=collection:${collection}&limit=50`);

    const shown = n("SELECT COUNT(*) AS n FROM items i JOIN item_state st ON st.item_id = i.id JOIN sources s ON s.id = i.source_id WHERE i.account_id = ? AND s.followed = 1 AND st.workflow = 'undecided' AND st.is_new = 0");
    assert.equal(home.json.unseen, shown, "Home counts the older items that show, not the Ignored ones");
    for (const page of [feed, plain, inCollection]) assert.ok(page.json.items.length > 0 && page.json.items.every((i: { id: string }) => !ignoredIds.has(i.id)), "no Ignored item on a list");

    const seen = [...bootstrap.seen, ...home.seen, ...feed.seen, ...plain.seen, ...inCollection.seen];
    assertReadInOrder(w.app, pageQueries([...feed.seen, ...plain.seen, ...inCollection.seen]), "a page that hides the Ignored items");
    assert.deepEqual(wholeReads(w.app, seen), []);
    assertCountsFromIndexes(w.app, seen);
    // Counting a collection from its rows reads the source index alone for the items.
    const counting = inCollection.seen.filter((q) => /^\s*SELECT COUNT\(\*\)/.test(q.sql) && /\bJOIN item_state\b/.test(q.sql) && /\bcollection_sources\b/.test(q.sql));
    assert.ok(counting.length > 0, "the collection's total was counted from its rows");
    for (const q of counting) assert.ok(readings(w.app, q).filter((r) => r.table === "items").every((r) => r.covering && !r.scan), `counting a collection's rows reads an index of the items alone:\n${planLines(w.app, q).join("\n")}`);
    // Reading writes nothing about the account's items.
    assert.deepEqual(seen.filter((q) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q.sql) && !/^\s*(INSERT INTO|UPDATE|DELETE FROM)\s+(sessions|jobs)\b/i.test(q.sql)).map(brief), []);
  } finally { viewTuning.countFromRowsBelowShare = was; }
});

// ---------- the sync path ----------

function populated(): { app: App; p: Principal & { engineUserId: string }; entries: SyncEntry[]; cleanup: () => void } {
  const { app, cleanup } = makeTestApp();
  const p = makeOwner(app);
  const sources = [0, 1, 2].map((i) => makeSource(app, p, `Source ${i}`, `feed/${i}`));
  createCollection(app, p, { name: "Mixed", emoji: null, mode: "sources", sourceIds: sources.slice(0, 2), query: null, view: "list" });
  const reading = createBasket(app, p, { name: "Reading", captureMode: "text" });
  const later = createBasket(app, p, { name: "Later", captureMode: "metadata" });
  const entries = Array.from({ length: 60 }, (_, i) => entry(`feed/${i % 3}`));
  applySyncBatch(app, p.engineUserId, batch(entries));
  const items = listItems(app, p, { scope: "all", limit: 60 }).items;
  for (const [i, item] of items.slice(0, 12).entries()) keepItem(app, p, item.id, i % 2 ? reading.id : later.id);
  return { app, p, entries, cleanup };
}

test("a sync batch finds items by source and link, and a source's newest item time is one row from its own index", async (t) => {
  const { app, p, entries, cleanup } = populated();
  t.after(cleanup);
  // The lookups: an upstream edit of a kept item, a new entry, and an entry for an item that is already there without a mapping from
  // this engine (as after an import), found by its link.
  const keptUrls = new Set(app.db.all<{ url: string }>("SELECT i.url FROM items i JOIN basket_items b ON b.item_id = i.id").map((r) => r.url));
  const edited = entries.find((e) => e.url && keptUrls.has(e.url))!;
  const source = app.db.get<{ id: string }>("SELECT id FROM sources WHERE engine_stream_id = 'feed/0'")!.id;
  insertItem(app, {
    accountId: p.accountId, sourceId: source, kind: "article", title: "Imported", url: "https://example.org/imported",
    author: null, summaryHtml: null, contentHtml: null, imageUrl: null, durationSeconds: null, doi: null, curatorNote: null,
    publishedAt: null, discoveredAt: new Date().toISOString(), enclosures: [], isNew: false, reason: "import",
  });
  const { seen, result } = await recordQueries(app, () => applySyncBatch(app, p.engineUserId, batch([
    { ...edited, title: "Edited upstream", contentHtml: "<p>New text.</p>" },
    entry("feed/1"),
    entry("feed/0", { url: "https://example.org/imported" }),
  ])));
  assert.deepEqual([result.accepted, result.updated, result.duplicates], [1, 1, 1], "an edit, a new item, and one matched by its link");
  assert.deepEqual(wholeReads(app, seen), []);

  // After each batch a source's newest item time is one row from its own index, not the maximum over all its items.
  const newest = seen.filter((q) => q.sql.includes("SET last_item_at"));
  assert.ok(newest.length > 0, "the sync updated a source's newest item time");
  for (const q of newest) {
    const lines = planLines(app, q);
    assert.ok(readings(app, q).some((r) => r.table === "items" && !r.scan && /\baccount_id=\? AND source_id=\?/.test(r.line)) && !lines.some((l) => /TEMP B-TREE/.test(l)), `newest item time reads the source's index in order:\n${lines.join("\n")}`);
  }
});

test("after a sync a source's newest item time is the latest time its items are listed at", () => {
  const { app, cleanup } = makeTestApp();
  try {
    const p = makeOwner(app);
    const a = makeSource(app, p, "A", "feed/a");
    const b = makeSource(app, p, "B", "feed/b");
    const day = (n: number) => new Date(Date.UTC(2026, 5, n)).toISOString();
    applySyncBatch(app, p.engineUserId, batch([
      entry("feed/a", { publishedAt: day(3), crawledAt: day(20) }),
      entry("feed/a", { publishedAt: day(9), crawledAt: day(10) }),
      entry("feed/a", { publishedAt: null, crawledAt: day(15) }),
      entry("feed/b", { publishedAt: day(1), crawledAt: day(2) }),
    ]));
    const latest = (id: string) => app.db.get<{ t: string }>("SELECT MAX(listed_at) AS t FROM items WHERE source_id = ?", id)!.t;
    const stored = (id: string) => app.db.get<{ t: string | null }>("SELECT last_item_at AS t FROM sources WHERE id = ?", id)!.t;
    assert.equal(stored(a), day(20), "the sources are settled, so their posts are listed when they arrived");
    assert.equal(stored(a), latest(a));
    assert.equal(stored(b), latest(b));
    applySyncBatch(app, p.engineUserId, batch([entry("feed/a", { publishedAt: day(12), crawledAt: day(30) })]));
    assert.equal(stored(a), latest(a), "a later item moves it; an older one would not");
    assert.equal(stored(a), day(30));
  } finally { cleanup(); }
});
