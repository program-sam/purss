import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { makeSource } from "../testing.ts";
import { nowIso } from "../http.ts";
import { unfollowSource } from "./sources.ts";
import { setPreferences } from "./preferences.ts";
import { runProblemCheck } from "./notifications.ts";
import { DAY, addItem, notes, setup } from "./returning-testing.ts";

const { notifications } = server.api;

test("a source that stops working is told about once for that failure, however often it is checked or notifications are pruned", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Broken", "feed/1");
  const at = (min: number) => new Date(Date.UTC(2026, 10, 5, 10, 0) + min * 60_000);
  app.db.run("UPDATE sources SET health = 'error', health_text = 'The site refused us.' WHERE id = ?", src);
  assert.equal(runProblemCheck(app, p.accountId, at(0)), 1);
  assert.deepEqual(notes(app).map((n) => [n.kind, n.title, n.body]), [["source", notifications.sourceNotWorking("Broken"), "The site refused us."]]);
  for (let i = 1; i <= 50; i++) runProblemCheck(app, p.accountId, at(i * 5));
  assert.equal(notes(app).length, 1, "every five minutes for four hours: still one");
  // Pruning (or deleting) the notification does not make it come back.
  app.db.run("DELETE FROM notifications");
  for (let i = 51; i <= 60; i++) runProblemCheck(app, p.accountId, at(i * 5));
  assert.equal(notes(app).length, 0, "the failure was told about; the memory of it is on the source, not in the notification");

  // It recovers, and fails again the next day: a new failure.
  app.db.run("UPDATE sources SET health = 'ok', health_text = NULL WHERE id = ?", src);
  runProblemCheck(app, p.accountId, at(400));
  app.db.run("UPDATE sources SET health = 'error', health_text = 'Gone again.' WHERE id = ?", src);
  runProblemCheck(app, p.accountId, at(410));
  assert.equal(notes(app).length, 0, "a flap within the day is not a second notification");
  runProblemCheck(app, p.accountId, at(60 * 26));
  assert.deepEqual(notes(app).map((n) => n.body), ["Gone again."]);

  setPreferences(app, p.accountId, { notifications: { include: { problems: false } } });
  app.db.run("UPDATE sources SET problem_notified_for = NULL, problem_notified_at = NULL WHERE id = ?", src);
  assert.equal(runProblemCheck(app, p.accountId, at(60 * 60)), 0, "switched off");
  setPreferences(app, p.accountId, { notifications: { frequency: "off", include: { problems: true } } });
  assert.equal(runProblemCheck(app, p.accountId, at(60 * 60)), 1, "the problem notice still arrives when digests are off");
});

test("sources found failing in one check share one notification; a lone source keeps its own, and each is still told about once", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const names = ["Delta", "alpha", "Bravo", "Charlie", "Echo", "Foxtrot", "Golf", "Hotel"];
  const ids = new Map(names.map((name, i) => [name, makeSource(app, p, name, `feed/${i + 1}`)]));
  const id = (name: string) => ids.get(name)!;
  const at = (min: number) => new Date(Date.UTC(2026, 10, 5, 10, 0) + min * 60_000);
  const fail = (name: string, text = "The site refused us.") => app.db.run("UPDATE sources SET health = 'error', health_text = ? WHERE id = ?", text, id(name));
  const bell = () => notes(app).map((n) => [n.kind, n.title, n.body, n.source_id]);

  fail("Delta");
  assert.equal(runProblemCheck(app, p.accountId, at(0)), 1);
  assert.deepEqual(bell(), [["source", notifications.sourceNotWorking("Delta"), "The site refused us.", id("Delta")]], "one failing source: its own notification, as before");
  app.db.run("DELETE FROM notifications");

  // Seven more fail between two checks; one of them is muted. Six are told about together, the first five named in order.
  app.db.run("UPDATE sources SET notify = 'muted' WHERE id = ?", id("Hotel"));
  for (const name of names.slice(1)) fail(name);
  assert.equal(runProblemCheck(app, p.accountId, at(5)), 1, "one notification, not six");
  assert.deepEqual(bell(), [["source", notifications.sourcesStoppedWorking(6), "alpha, Bravo, Charlie, Echo, Foxtrot", null]],
    "the count is of every source, the body names the first five, and no one source is its own");
  assert.deepEqual(app.db.all<{ title: string }>("SELECT title FROM sources WHERE problem_notified_for IS NOT NULL ORDER BY title COLLATE NOCASE").map((s) => s.title),
    ["alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"], "each source is marked told, the sixth too, though it was not named");

  // Once per failure, however often it is checked or notifications are pruned.
  for (let i = 2; i <= 40; i++) runProblemCheck(app, p.accountId, at(i * 5));
  app.db.run("DELETE FROM notifications");
  for (let i = 41; i <= 50; i++) runProblemCheck(app, p.accountId, at(i * 5));
  assert.equal(notes(app).length, 0);

  // One of them recovers and fails again within the day: no new notice; after the day it has its own.
  app.db.run("UPDATE sources SET health = 'ok', health_text = NULL WHERE id = ?", id("Bravo"));
  runProblemCheck(app, p.accountId, at(400));
  fail("Bravo", "Gone again.");
  runProblemCheck(app, p.accountId, at(410));
  assert.equal(notes(app).length, 0, "a flap within the day");
  assert.equal(runProblemCheck(app, p.accountId, at(60 * 26)), 1);
  assert.deepEqual(bell(), [["source", notifications.sourceNotWorking("Bravo"), "Gone again.", id("Bravo")]], "a lone source again has its own");

  // The switch for problems still decides.
  app.db.run("DELETE FROM notifications");
  app.db.run("UPDATE sources SET problem_notified_for = NULL, problem_notified_at = NULL");
  setPreferences(app, p.accountId, { notifications: { include: { problems: false } } });
  assert.equal(runProblemCheck(app, p.accountId, at(60 * 60)), 0);
  setPreferences(app, p.accountId, { notifications: { include: { problems: true } } });
  assert.equal(runProblemCheck(app, p.accountId, at(60 * 60)), 1, "seven failing, one notification");
  assert.equal(notes(app)[0]!.title, notifications.sourcesStoppedWorking(7));
});

test("unfollowing takes a source out of the notification about several that stopped working; it names the rest, becomes a lone source's notification for the last, and goes with it", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"];
  const ids = names.map((name, i) => makeSource(app, p, name, `feed/${i + 1}`));
  const other = makeSource(app, p, "Other", "feed/8");
  for (const id of ids) app.db.run("UPDATE sources SET health = 'error', health_text = 'The site refused us.' WHERE id = ?", id);
  const bell = () => notes(app).map((n) => [n.kind, n.title, n.body, n.source_id]);
  assert.equal(runProblemCheck(app, p.accountId, new Date()), 1);
  assert.deepEqual(bell(), [["source", notifications.sourcesStoppedWorking(7), "Alpha, Bravo, Charlie, Delta, Echo", null]]);
  app.db.run("UPDATE notifications SET seen_at = ?", nowIso());
  app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at, source_id) VALUES ('mine', ?, 'arrivals', 'Other news', 'k', ?, ?)", p.accountId, nowIso(), other);

  unfollowSource(app, p, ids[1]!);
  assert.deepEqual(bell().filter((n) => n[0] === "source"), [["source", notifications.sourcesStoppedWorking(6), "Alpha, Charlie, Delta, Echo, Foxtrot", null]],
    "the count and the names are of the sources left, the sixth now named");
  assert.ok(notes(app).filter((n) => n.kind === "source").every((n) => n.seen_at !== null), "a notification already seen stays seen");
  for (const i of [0, 2, 3, 4]) unfollowSource(app, p, ids[i]!);
  assert.deepEqual(bell().filter((n) => n[0] === "source"), [["source", notifications.sourcesStoppedWorking(2), "Foxtrot, Golf", null]]);
  unfollowSource(app, p, ids[5]!);
  assert.deepEqual(bell().filter((n) => n[0] === "source"), [["source", notifications.sourceNotWorking("Golf"), "The site refused us.", ids[6]]], "one source left: its own notification");
  unfollowSource(app, p, ids[6]!);
  assert.deepEqual(bell().filter((n) => n[0] === "source"), [], "the last one gone, the notification goes");
  assert.deepEqual(notes(app).map((n) => n.title), ["Other news"], "other notifications stay");
});

test("a notification about several sources that stopped working goes when none of the sources it names is followed any more", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const [a, b] = ["Alpha", "Bravo"].map((name, i) => makeSource(app, p, name, `feed/${i + 1}`)) as [string, string];
  app.db.run("UPDATE sources SET health = 'error' WHERE id IN (?, ?)", a, b);
  assert.equal(runProblemCheck(app, p.accountId, new Date()), 1);
  app.db.run("UPDATE sources SET followed = 0 WHERE id = ?", b); // gone some other way than unfollowing
  unfollowSource(app, p, a);
  assert.deepEqual(notes(app), []);
});

test("a failed text save is told about once; a new attempt that fails is told about again", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  app.db.run("UPDATE sources SET full_text = 1 WHERE id = ?", src);
  const item = addItem(app, p, src);
  const failure = (id: string, completedAt: string) => app.db.run("INSERT INTO captures (id, account_id, item_id, kind, status, error, created_at, completed_at) VALUES (?, ?, ?, 'fulltext', 'failed', 'x', ?, ?)", id, p.accountId, item, completedAt, completedAt);
  const now = new Date();
  failure("cap1", new Date(now.getTime() - 60_000).toISOString());
  failure("cap2", new Date(now.getTime() - 120_000).toISOString());
  failure("old", new Date(now.getTime() - 3 * DAY).toISOString());
  assert.equal(runProblemCheck(app, p.accountId, now), 1);
  assert.deepEqual(notes(app).map((n) => n.title), [notifications.captureFailedFromSource(1, "S")], "two attempts on one item are one item; the one from three days ago is not news");
  for (let i = 1; i <= 30; i++) runProblemCheck(app, p.accountId, new Date(now.getTime() + i * 5 * 60_000));
  app.db.run("DELETE FROM notifications");
  for (let i = 31; i <= 40; i++) runProblemCheck(app, p.accountId, new Date(now.getTime() + i * 5 * 60_000));
  assert.equal(notes(app).length, 0, "a capture that stays failed is not told about every five minutes, nor again after pruning");

  // Trying again re-arms the capture; failing again is a new failure.
  const later = new Date(now.getTime() + 3_600_000);
  app.db.run("UPDATE captures SET status = 'pending', completed_at = NULL WHERE id = 'cap1'");
  runProblemCheck(app, p.accountId, new Date(later.getTime() - 1000));
  assert.equal(notes(app).length, 0, "pending is not a failure");
  app.db.run("UPDATE captures SET status = 'failed', completed_at = ? WHERE id = 'cap1'", new Date(later.getTime() - 500).toISOString());
  runProblemCheck(app, p.accountId, later);
  assert.deepEqual(notes(app).map((n) => n.title), [notifications.captureFailedFromSource(1, "S")]);

  setPreferences(app, p.accountId, { notifications: { include: { captures: false } } });
  failure("cap3", new Date(later.getTime() + 1000).toISOString());
  runProblemCheck(app, p.accountId, new Date(later.getTime() + 5000));
  assert.equal(notes(app).length, 1, "switched off");
});
