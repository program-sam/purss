import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import type { App, Principal } from "../app.ts";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../testing.ts";
import { call, signIn, startTestServer } from "../features-testing.ts";
import { publicRouter } from "../routes/public.ts";
import { extraRouters } from "../routes/index.ts";
import { addSeconds, nowIso } from "../http.ts";
import { completeLeasedJob, enqueue, failLeasedJob, leaseJobs } from "./jobs.ts";
import { completeCover, purgeCovers, queueShownCovers, readCover } from "./covers.ts";
import { deleteItemNow } from "./item-store.ts";
import { getItem, getItemDetail, listItems } from "./items.ts";
import { createBasket } from "./collections.ts";
import { keepItem } from "./state.ts";
import { setSourcePrivacy } from "./sources.ts";
import { applySyncBatch } from "./sync.ts";

const COVER = "https://cdn.example.org/ep1.png";
const webp = async (r = 200, side = 64) => (await sharp({ create: { width: side, height: side, channels: 3, background: { r, g: 10, b: 10 } } }).webp().toBuffer()).toString("base64");
const found = async (r = 200) => ({ found: true, small: await webp(r), large: await webp(r, 128) });
const episode = (over: Parameters<typeof entry>[1] = {}) =>
  entry("feed/1", { crawledAt: nowIso(), publishedAt: nowIso(), imageUrl: COVER, enclosures: [{ url: "https://cdn.example.org/ep1.mp3", type: "audio/mpeg", length: 10 }], ...over });
const jobs = (app: App) => app.db.all<{ payload: string; status: string; run_after: string }>("SELECT payload, status, run_after FROM jobs WHERE kind = 'item.cover' ORDER BY created_at");

function setup(t: { after(fn: () => void): void }, source: Parameters<typeof makeSource>[4] = {}) {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const sourceId = makeSource(app, p, "Show", "feed/1", { kind: "podcast", ...source });
  const sync = (...entries: ReturnType<typeof entry>[]) => applySyncBatch(app, p.engineUserId, batch(entries));
  return { app, p, sourceId, sync, only: () => listItems(app, p, { scope: "all" } as never).items[0]! };
}

function lease(app: App) {
  const [job] = leaseJobs(app, ["item.cover"], 1);
  assert.ok(job);
  return job;
}
const answer = (app: App, result: Record<string, unknown>) => { const j = lease(app); assert.ok(completeLeasedJob(app, j.id, j.leaseId, result)); };
const version = (app: App, id: string) => (app.db.get<{ d: string | null }>("SELECT digest AS d FROM item_covers WHERE item_id = ?", id)?.d ?? "").slice(0, 16);
const readable = (app: App, p: Principal, id: string) => { try { readCover(app, p, id, "small", version(app, id)); return true; } catch { return false; } };

test("an episode that arrives gets its cover's copies; they show in lists and the item, and only to their account", async (t) => {
  const s = setup(t);
  s.sync(episode());
  assert.equal(s.only().coverUrl, null);
  answer(s.app, await found());
  const item = s.only();
  assert.match(item.coverUrl!, new RegExp(`^/api/items/${item.id}/cover\\?v=[0-9a-f]{16}$`));
  assert.equal(item.imageUrl, COVER, "the players outside the page still get the publisher's picture");
  assert.equal(getItemDetail(s.app, s.p, item.id).coverUrl, item.coverUrl);
  assert.notDeepEqual(readCover(s.app, s.p, item.id, "small", version(s.app, item.id)).bytes, readCover(s.app, s.p, item.id, "large", version(s.app, item.id)).bytes);
  assert.equal(readable(s.app, makeOwner(s.app, { admin: false }), item.id), false);
  // Nothing more is asked for while the picture is the same.
  queueShownCovers(s.app, [{ ...item, coverUrl: null }]);
  assert.equal(jobs(s.app).filter((j) => j.status === "queued").length, 0);
});

test("a cover that comes or changes by itself is no new version: the text, its kept copy and New stay as they were", async (t) => {
  const s = setup(t);
  const first = episode({ imageUrl: null });
  s.sync(first);
  const id = s.only().id;
  const basket = createBasket(s.app, s.p, { name: "Kept", captureMode: "metadata" } as never);
  keepItem(s.app, s.p, id, basket.id);
  const versionId = () => s.app.db.get<{ v: string }>("SELECT current_version_id AS v FROM items WHERE id = ?", id)!.v;
  const before = versionId();
  s.sync({ ...first, imageUrl: COVER });
  assert.equal(versionId(), before);
  assert.equal(getItemDetail(s.app, s.p, id).changedSinceKept, false);
  answer(s.app, await found(10));
  const url = getItem(s.app, s.p, id).coverUrl;
  assert.ok(url);
  s.sync({ ...first, imageUrl: `${COVER}?1` });
  const stale = lease(s.app);
  s.sync({ ...first, imageUrl: `${COVER}?2` });
  assert.equal(getItem(s.app, s.p, id).coverUrl, null, "the copy of the old picture is not shown for the new one");
  assert.equal(readable(s.app, s.p, id), false);
  // The job for the picture before it was still under way: its answer is dropped, and the new one has a job of its own.
  assert.ok(completeLeasedJob(s.app, stale.id, stale.leaseId, await found(50)));
  assert.equal(getItem(s.app, s.p, id).coverUrl, null);
  answer(s.app, await found(90));
  assert.notEqual(getItem(s.app, s.p, id).coverUrl, url);
});

test("the show's art again counts as no picture of its own; a picture that can't be had is asked for again after a day", async (t) => {
  const s = setup(t);
  s.sync(episode());
  answer(s.app, { found: false, reason: "show" });
  assert.equal(s.only().coverUrl, null);
  assert.equal(s.only().imageUrl, COVER, "the apps' players keep the publisher's picture");

  s.sync(episode({ imageUrl: "https://cdn.example.org/b.png", title: "B" }));
  const j = lease(s.app);
  failLeasedJob(s.app, j.id, j.leaseId, { error: "x", retryable: false, reason: "other" } as never);
  const b = listItems(s.app, s.p, { scope: "all" } as never).items.find((i) => i.title === "B")!;
  const queued = () => jobs(s.app).filter((x) => x.status === "queued").length;
  queueShownCovers(s.app, [b]);
  assert.equal(queued(), 0);
  s.app.db.run("UPDATE item_covers SET checked_at = ? WHERE item_id = ?", addSeconds(-2 * 86_400), b.id);
  queueShownCovers(s.app, [b]);
  assert.equal(queued(), 1);
});

test("what isn't a small WebP is never stored, and an answer about another picture is dropped", async (t) => {
  const s = setup(t);
  s.sync(episode());
  const id = s.only().id;
  const html = Buffer.from("<script>alert(1)</script>").toString("base64");
  for (const bad of [{ found: true, small: html, large: await webp() }, { found: true, small: await webp(), large: html }, { found: true }, {}, { found: "yes" }]) {
    completeCover(s.app, { itemId: id, url: COVER }, bad);
    assert.equal(readable(s.app, s.p, id), false);
  }
  s.app.db.run("DELETE FROM item_covers");
  completeCover(s.app, { itemId: id, url: "https://cdn.example.org/other.png" }, await found());
  assert.equal(s.app.db.get("SELECT 1 FROM item_covers"), undefined);
});

test("a private source's pictures are never fetched, and a backlog's and an old episode's only when shown", async (t) => {
  const priv = setup(t, { isPrivate: true });
  priv.sync(episode());
  assert.equal("coverUrl" in priv.only(), false);
  queueShownCovers(priv.app, [{ ...priv.only(), coverUrl: null }]);
  assert.equal(jobs(priv.app).length, 0);

  const s = setup(t);
  s.sync(episode({ crawledAt: addSeconds(-60 * 86_400), publishedAt: addSeconds(-60 * 86_400) }));
  assert.equal(jobs(s.app).length, 0);
  queueShownCovers(s.app, [s.only()]);
  assert.equal(jobs(s.app).length, 1);
  // Made private meanwhile: what waits or is under way is dropped, a late answer is not stored, and a copy stored earlier is not served.
  const id = s.only().id;
  const under = lease(s.app);
  await setSourcePrivacy(s.app, s.p, s.sourceId, true);
  assert.equal(completeLeasedJob(s.app, under.id, under.leaseId, await found()), false);
  completeCover(s.app, { itemId: id, url: COVER }, await found());
  assert.equal(s.app.db.get("SELECT 1 FROM item_covers"), undefined);
  s.app.db.run("INSERT INTO item_covers (item_id, account_id, url, state, small, large, digest, checked_at) VALUES (?, ?, ?, 'stored', x'00', x'00', 'd', ?)", id, s.p.accountId, COVER, nowIso());
  assert.equal(readable(s.app, s.p, id), false);
});

test("a few covers are handed out at a time, after everything else: an opened episode first, then a shown list from its top", (t) => {
  const s = setup(t);
  s.sync(...[1, 2, 3, 4].map((n) => episode({ title: `E${n}`, imageUrl: `${COVER}?${n}` })));
  const of = (title: string) => listItems(s.app, s.p, { scope: "all" } as never).items.find((i) => i.title === title)!;
  queueShownCovers(s.app, [of("E2")], { opened: true });
  queueShownCovers(s.app, ["E4", "E2", "E3"].map(of));
  enqueue(s.app, "engine.sync", { engineUserId: s.p.engineUserId }, { accountId: s.p.accountId, idempotencyKey: "sync:x" });
  const leased = leaseJobs(s.app, ["item.cover", "engine.sync"], 4);
  assert.deepEqual(leased.map((j) => j.kind), ["engine.sync", "item.cover", "item.cover"]);
  const titles = (js: typeof leased) => js.map((j) => s.app.db.get<{ title: string }>("SELECT title FROM items WHERE id = ?", (j.payload as { itemId: string }).itemId)!.title);
  assert.deepEqual(titles(leased.slice(1)), ["E2", "E4"]);
  assert.deepEqual(leaseJobs(s.app, ["item.cover"], 4), []);
  for (const j of leased.slice(1)) completeLeasedJob(s.app, j.id, j.leaseId, { found: false });
  assert.deepEqual(titles(leaseJobs(s.app, ["item.cover"], 4)), ["E3", "E1"]);
});

test("old copies are forgotten unless the episode is kept or still to be listened to, and go with a deleted item", async (t) => {
  const s = setup(t);
  s.sync(...["plain", "later", "kept", "deleted"].map((title) => episode({ title, imageUrl: `${COVER}?${title}` })));
  for (let i = 0; i < 4; i++) answer(s.app, await found(i * 20));
  const id = (title: string) => s.app.db.get<{ id: string }>("SELECT id FROM items WHERE title = ?", title)!.id;
  s.app.db.run("UPDATE item_state SET workflow = 'toread' WHERE item_id = ?", id("later"));
  const basket = createBasket(s.app, s.p, { name: "Kept", captureMode: "metadata" } as never);
  keepItem(s.app, s.p, id("kept"), basket.id);
  const ids = ["plain", "later", "kept", "deleted"].map((n) => [n, id(n)] as const);
  s.app.db.tx(() => deleteItemNow(s.app, s.p, id("deleted")));
  s.app.db.run("UPDATE item_covers SET checked_at = ?", addSeconds(-100 * 86_400));
  purgeCovers(s.app);
  assert.deepEqual(ids.filter(([, i]) => readable(s.app, s.p, i)).map(([n]) => n), ["later", "kept"]);
});

test("the route serves the copy to its owner as a WebP that can be kept for good, and 404 to anyone else", async (t) => {
  const s = setup(t);
  s.sync(episode());
  answer(s.app, await found());
  const server = await startTestServer(s.app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
  t.after(() => server.close());
  const url = `${s.only().coverUrl}&size=large`;
  const res = await fetch(server.base + url, { headers: { cookie: signIn(s.app, s.p.accountId).cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/webp");
  assert.match(res.headers.get("cache-control")!, /^private, .*immutable/);
  assert.equal((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width, 128);
  assert.equal((await call(s.app, server.base, "GET", url, signIn(s.app, makeOwner(s.app, { admin: false }).accountId))).status, 404);
  assert.equal((await call(s.app, server.base, "GET", url, null)).status, 401);
  assert.equal((await call(s.app, server.base, "GET", url.replace(/v=\w+/, "v=0000"), signIn(s.app, s.p.accountId))).status, 404, "an address kept for good never gets another picture");
});
