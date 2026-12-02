import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import type { SyncEntry } from "@purss/domain";
import { batch, entry, makeSource } from "../testing.ts";
import { applySyncBatch } from "./sync.ts";
import { followSource, onSubscribed, unfollowSource } from "./sources.ts";
import { holdCandidate } from "./discovery-cache.ts";
import type { App } from "../app.ts";
import { DAY, ago, ahead, fresh, notes, setup } from "./returning-testing.ts";
import type { Owner } from "./returning-testing.ts";

const { notifications } = server.api;

const settled = (app: App, id: string) => app.db.get<{ s: string | null }>("SELECT backlog_settled_at AS s FROM sources WHERE id = ?", id)!.s;
/** A sync walk that ends, as the worker reports it: a last batch that says it is done (empty or not). */
const walk = (app: App, p: Owner, entries: SyncEntry[] = []) => applySyncBatch(app, p.engineUserId, batch(entries));

test("a source's backlog is not New and tells no one; what comes after is", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Old podcast", "feed/1", { settled: false });
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", src);
  const old = entry("feed/1", { publishedAt: ago(30 * DAY) });
  const undated = entry("feed/1", { publishedAt: null });
  const newer = entry("feed/1", { publishedAt: ahead(60_000) });
  const r = walk(app, p, [old, undated, newer]);
  assert.equal(r.accepted, 3);
  const byUrl = (e: SyncEntry) => app.db.get<{ id: string }>("SELECT id FROM items WHERE url = ?", e.url!)!.id;
  assert.equal(fresh(app, byUrl(old)), false, "published before the follow");
  assert.equal(fresh(app, byUrl(undated)), false, "undated entries on the first sync were already there");
  assert.equal(fresh(app, byUrl(newer)), true, "published after the follow");
  assert.deepEqual(notes(app).map((n) => n.title), [notifications.newFrom("Old podcast")], "one notification, for the one New item");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE is_new = 1")!.n, 1);
  assert.equal(settled(app, src), null, "this walk began before anything said the source was ready: the next one settles it");

  walk(app, p);
  assert.ok(settled(app, src), "a walk that began after the source was ready has enumerated it");
  // After that, even an entry dated before the follow is New: it was not there the first time.
  const late = entry("feed/1", { publishedAt: ago(40 * DAY) });
  walk(app, p, [late]);
  assert.equal(fresh(app, byUrl(late)), true);
});

test("a first sync that takes several batches stays backlog until a later walk has finished", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Long archive", "feed/1", { settled: false });
  const first = entry("feed/1", { publishedAt: ago(100 * DAY) });
  const second = entry("feed/1", { publishedAt: null });
  applySyncBatch(app, p.engineUserId, { ...batch([first]), done: false });
  applySyncBatch(app, p.engineUserId, batch([second]));
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE is_new = 1")!.n, 0);
  assert.equal(notes(app).length, 0, "following an archive never says '2 new'");
  assert.equal(settled(app, src), null);
  applySyncBatch(app, p.engineUserId, { ...batch([entry("feed/1", { publishedAt: null })]), done: false });
  assert.equal(settled(app, src), null, "a walk that is not finished settles nothing");
  walk(app, p);
  assert.ok(settled(app, src));
});

test("a feed that starts empty is settled too: its first genuinely new undated entry is New", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Slow start", "feed/1", { settled: false });
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", src);
  walk(app, p);
  walk(app, p);
  assert.ok(settled(app, src), "nothing to enumerate is still an enumeration");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 0);
  walk(app, p, [entry("feed/1", { publishedAt: null })]);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE is_new = 1")!.n, 1);
  assert.deepEqual(notes(app).map((n) => n.title), [notifications.newFrom("Slow start")]);
});

test("a walk that ended before a source was ready does not settle it, and the boundary is kept in the database", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const early = makeSource(app, p, "Early", "feed/1", { settled: false });
  const late = makeSource(app, p, "Late", "feed/2", { settled: false });
  walk(app, p); // creates the checkpoint
  // The previous walk ended at midnight. "Early" was ready before that; "Late" only a second after.
  app.db.run("UPDATE sync_checkpoints SET last_walk_done_at = '2026-01-01T00:00:00.000Z' WHERE engine_user_id = ?", p.engineUserId);
  app.db.run("UPDATE sources SET subscribed_at = '2025-12-31T00:00:00.000Z' WHERE id = ?", early);
  app.db.run("UPDATE sources SET subscribed_at = '2026-01-01T00:00:01.000Z' WHERE id = ?", late);
  walk(app, p, [entry("feed/2", { publishedAt: null })]);
  assert.ok(settled(app, early));
  assert.equal(settled(app, late), null, "the walk that just ended began before the engine had finished subscribing to it");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE is_new = 1")!.n, 0, "what it brought is still its backlog");
  const boundary = app.db.get<{ at: string }>("SELECT last_walk_done_at AS at FROM sync_checkpoints WHERE engine_user_id = ?", p.engineUserId)!.at;
  assert.ok(boundary > "2026-01-01T00:00:01.000Z", "the boundary moved to where this walk ended");
  walk(app, p);
  assert.ok(settled(app, late), "the next walk began after it was ready");
});

test("following a source again starts a new episode: the old confirmation does not let an earlier walk settle it", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Back again", "feed/1");
  walk(app, p);
  unfollowSource(app, p, src);
  holdCandidate("dsc_again", p.accountId, { feedUrl: "https://example.org/feed/1.xml", siteUrl: null, title: "Back again", kind: "feed", origin: "RSS feed", via: "Posts feed", cadence: null, samples: [], route: "feed-address", entry: "paste", summariesOnly: false, privateWarning: null });
  followSource(app, p, { token: "dsc_again", collectionId: null, newCollectionName: null, markPrivate: false, fullText: false });
  const row = app.db.get<{ id: string; s: string | null; b: string | null; f: number }>("SELECT id, subscribed_at AS s, backlog_settled_at AS b, followed AS f FROM sources WHERE id = ?", src)!;
  assert.deepEqual({ ...row }, { id: src, s: null, b: null, f: 1 }, "the same source, followed from now, not yet confirmed by the engine");

  // The last walk ended a few seconds ago; the engine confirms the new subscription after that.
  app.db.run("UPDATE sync_checkpoints SET last_walk_done_at = ? WHERE engine_user_id = ?", ago(5000), p.engineUserId);
  onSubscribed(app, src, "feed/1");
  const confirmed = app.db.get<{ s: string }>("SELECT subscribed_at AS s FROM sources WHERE id = ?", src)!.s;
  walk(app, p, [entry("feed/1", { publishedAt: null })]);
  walk(app, p, [entry("feed/1", { publishedAt: null })]);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE is_new = 1")!.n, 0, "the walk that began before the confirmation brought backlog, and so did the next one that settled it");
  assert.ok(settled(app, src));
  onSubscribed(app, src, "feed/1");
  assert.equal(app.db.get<{ s: string }>("SELECT subscribed_at AS s FROM sources WHERE id = ?", src)!.s, confirmed, "confirming again in the same episode changes nothing");
  walk(app, p, [entry("feed/1", { publishedAt: null })]);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE is_new = 1")!.n, 1, "after that, New");
});

test("the same source delivering the same link and headline again is one item; a shared link with other headlines is not", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  makeSource(app, p, "Reissuer", "feed/1");
  const a = entry("feed/1", { url: "https://example.org/p/1?utm_source=feed", title: "Same headline" });
  const b = entry("feed/1", { url: "https://www.example.org/p/1/", title: " same   headline ", originalGuid: "other-guid" });
  const r = applySyncBatch(app, p.engineUserId, batch([a, b]));
  assert.equal(r.accepted, 1);
  assert.equal(r.duplicates, 1);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 1);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM external_ids")!.n, 2, "both engine entries map to the one item");

  // A podcast that links every episode to its home page keeps its episodes apart.
  const home = "https://example.org/";
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1", { url: home, title: "Episode 1" }), entry("feed/1", { url: home, title: "Episode 2" })]));
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 3);

  // Another source's item with the same link is its own item.
  makeSource(app, p, "Other", "feed/2");
  applySyncBatch(app, p.engineUserId, batch([entry("feed/2", { url: "https://example.org/p/1", title: "Same headline" })]));
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 4);
});
