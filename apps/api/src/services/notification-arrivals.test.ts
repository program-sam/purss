import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { batch, entry, makeSource } from "../testing.ts";
import { nowIso } from "../http.ts";
import { applySyncBatch } from "./sync.ts";
import { unfollowSource } from "./sources.ts";
import { setPreferences } from "./preferences.ts";
import { notifyArrivals, pruneNotifications } from "./notifications.ts";
import { DAY, ago, addItem, notes, setup } from "./returning-testing.ts";

const { notifications } = server.api;

test("one new item's notification opens that item; once more arrive it opens their source", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Tidal Notes", "feed/1");
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", src);
  addItem(app, p, src, { discoveredAt: ago(DAY) });
  const first = addItem(app, p, src, { discoveredAt: ago(2 * DAY) }); // stored last, though crawled earlier: it is what arrived
  notifyArrivals(app, p.accountId, [[src, 1]]);
  const link = () => app.db.get<{ item_id: string | null; source_id: string | null; changed_at: string | null }>("SELECT item_id, source_id, changed_at FROM notifications")!;
  assert.deepEqual({ ...link(), changed_at: null }, { item_id: first, source_id: src, changed_at: null });
  addItem(app, p, src);
  notifyArrivals(app, p.accountId, [[src, 1]]);
  assert.equal(link().item_id, null, "two new: the source");
  assert.ok(link().changed_at, "and the grown notification is marked as changed, for phones");
});

test("a 'Notify me' source's arrivals within the hour share one notification that grows", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const chatty = makeSource(app, p, "Chatty", "feed/1");
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", chatty);
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1")]));
  assert.deepEqual(notes(app).map((n) => n.title), [notifications.newFrom("Chatty")]);
  app.db.run("UPDATE notifications SET seen_at = ?", nowIso());
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1"), entry("feed/1")]));
  assert.deepEqual(notes(app).map((n) => [n.title, n.seen_at]), [[notifications.newCountFrom(3, "Chatty"), null]], "one notification, unseen again");
  // An hour later it starts a new one.
  app.db.run("UPDATE notifications SET created_at = ?", ago(61 * 60_000));
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1")]));
  assert.equal(notes(app).length, 2);
});

test("only a source set to 'Notify me' tells as items arrive, with a digest or with notifications off; muted never does", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const loud = makeSource(app, p, "Loud", "feed/1");
  const mute = makeSource(app, p, "Mute", "feed/2");
  makeSource(app, p, "Plain", "feed/3");
  app.db.run("UPDATE sources SET notify = 'on' WHERE id = ?", loud);
  app.db.run("UPDATE sources SET notify = 'muted' WHERE id = ?", mute);
  setPreferences(app, p.accountId, { notifications: { frequency: "daily" } });
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1"), entry("feed/2"), entry("feed/3")]));
  assert.deepEqual(notes(app).map((n) => n.source_id), [loud]);
  setPreferences(app, p.accountId, { notifications: { frequency: "off" } });
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1"), entry("feed/2"), entry("feed/3")]));
  assert.deepEqual(notes(app).map((n) => [n.source_id, n.title]), [[loud, notifications.newCountFrom(2, "Loud")]]);
});

test("old notifications are pruned: past 90 days, or beyond the newest 500; and unfollowing deletes a source's", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Gone soon", "feed/1");
  app.db.tx(() => {
    for (let i = 0; i < 560; i++) {
      app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at, source_id) VALUES (?, ?, 'arrivals', ?, ?, ?, ?)",
        `n${i}`, p.accountId, `t${i}`, `k${i}`, ago(i * 60_000), i % 2 ? null : src);
    }
    for (let i = 0; i < 5; i++) app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at) VALUES (?, ?, 'arrivals', 'old', ?, ?)", `o${i}`, p.accountId, `ok${i}`, ago(100 * DAY + i));
  });
  assert.equal(pruneNotifications(app, p.accountId), 5 + 60);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications")!.n, 500);
  assert.ok(app.db.get("SELECT 1 FROM notifications WHERE id = 'n0'"), "the newest stay");
  assert.equal(app.db.get("SELECT 1 FROM notifications WHERE id = 'n559'"), undefined);
  unfollowSource(app, p, src);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE source_id = ?", src)!.n, 0);
  assert.ok(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications")!.n > 0, "others stay");
});
