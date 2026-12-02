import test from "node:test";
import assert from "node:assert/strict";
import { makeOwner, makeSource } from "../testing.ts";
import { listItems } from "./items.ts";
import { applyUndo, changeState, clearNewAll } from "./state.ts";
import { getPreferences, setPreferences } from "./preferences.ts";
import { expireNewMarkers } from "./returning.ts";
import { DAY, ago, addItem, fresh, revision, setup } from "./returning-testing.ts";

test("New markers expire after the chosen number of days, and only the marker changes", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  const stale = addItem(app, p, src, { discoveredAt: ago(40 * DAY) });
  const recent = addItem(app, p, src, { discoveredAt: ago(10 * DAY) });
  const staleToRead = addItem(app, p, src, { discoveredAt: ago(50 * DAY) });
  changeState(app, p, staleToRead, { workflow: "toread", expectedRevision: revision(app, staleToRead) });
  app.db.run("UPDATE item_state SET is_new = 1 WHERE item_id = ?", staleToRead); // still New, as an item set before markers followed state
  const rev = revision(app, stale);

  assert.equal(getPreferences(app, p.accountId).newDays, 30, "30 days unless chosen");
  setPreferences(app, p.accountId, { newDays: 0 });
  assert.equal(expireNewMarkers(app, p.accountId), 0, "never expires");
  assert.equal(fresh(app, stale), true);

  setPreferences(app, p.accountId, { newDays: 30 });
  assert.equal(expireNewMarkers(app, p.accountId), 2);
  assert.deepEqual([fresh(app, stale), fresh(app, recent), fresh(app, staleToRead)], [false, true, false]);
  assert.equal(app.db.get<{ w: string }>("SELECT workflow AS w FROM item_state WHERE item_id = ?", staleToRead)!.w, "toread", "workflow untouched");
  assert.equal(revision(app, stale), rev, "no conflict for a tab that still shows it");

  setPreferences(app, p.accountId, { newDays: 7 });
  assert.equal(expireNewMarkers(app, p.accountId), 1);
  assert.equal(fresh(app, recent), false);
});

test("what arrived since the previous visit began keeps its marker, so a long absence still finds it", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  const whileAway = addItem(app, p, src, { discoveredAt: ago(40 * DAY) });
  const before = addItem(app, p, src, { discoveredAt: ago(80 * DAY) });
  app.db.run("UPDATE accounts SET last_visit_at = ? WHERE id = ?", ago(60 * DAY), p.accountId);
  assert.equal(expireNewMarkers(app, p.accountId), 1);
  assert.deepEqual([fresh(app, whileAway), fresh(app, before)], [true, false]);
  // The next visit moves the line forward, and those expire too.
  app.db.run("UPDATE accounts SET last_visit_at = ? WHERE id = ?", ago(1 * DAY), p.accountId);
  assert.equal(expireNewMarkers(app, p.accountId), 1);
  assert.equal(fresh(app, whileAway), false);
});

test("expiry works in batches, one more than a batch holds, and stays inside one PURSS", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const other = makeOwner(app, { admin: false });
  const src = makeSource(app, p, "S", "feed/1");
  const theirs = makeSource(app, other, "Theirs", "feed/9");
  for (let i = 0; i < 1001; i++) addItem(app, p, src, { discoveredAt: ago(60 * DAY) }); // a pass takes 1,000 at a time
  const otherItem = addItem(app, other, theirs, { discoveredAt: ago(60 * DAY) });
  assert.equal(expireNewMarkers(app, p.accountId), 1001);
  assert.equal(fresh(app, otherItem), true, "another account's markers are not touched");
});

test("Start fresh clears every New marker past the page size in one go, with one Undo", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  const other = makeOwner(app, { admin: false });
  const theirs = makeSource(app, other, "Theirs", "feed/9");
  const theirItem = addItem(app, other, theirs);
  for (let i = 0; i < 501; i++) addItem(app, p, src); // a page takes 500 at a time
  const kept = addItem(app, p, src);
  changeState(app, p, kept, { workflow: "inprogress", progress: 0.4, expectedRevision: revision(app, kept) });
  app.db.run("UPDATE item_state SET is_new = 1 WHERE item_id = ?", kept); // New again, so Start fresh has it to clear
  const out = clearNewAll(app, p, "all");
  assert.equal(out.changed, 502);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE account_id = ? AND is_new = 1", p.accountId)!.n, 0);
  assert.equal(fresh(app, theirItem), true);
  assert.equal(app.db.get<{ w: string; pr: number }>("SELECT workflow AS w, progress AS pr FROM item_state WHERE item_id = ?", kept)!.w, "inprogress", "only freshness changes");
  assert.deepEqual(clearNewAll(app, p, "all"), { changed: 0, undoToken: null });
  applyUndo(app, p, out.undoToken!);
  assert.equal(listItems(app, p, { scope: "all", filter: "new", limit: 1 }).total, 502, "every marker is back, including the one on the item in progress");
});
