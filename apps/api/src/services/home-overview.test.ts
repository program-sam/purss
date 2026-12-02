import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { makeOwner, makeSource } from "../testing.ts";
import { listItems } from "./items.ts";
import { changeState } from "./state.ts";
import { createCollection } from "./collections.ts";
import { digestFor } from "./notifications.ts";
import { homeOverview, touchVisit } from "./home.ts";
import { activityFor } from "./activity.ts";
import { DAY, ago, ahead, addItem, revision, setup } from "./returning-testing.ts";

const { shared } = server.api;

test("a visit starts after 30 minutes of quiet, and 'last visit' holds still within a visit", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const at = (min: number) => new Date(Date.UTC(2026, 10, 1, 9, 0) + min * 60_000);
  assert.deepEqual(touchVisit(app, p.accountId, at(0)), { lastVisitAt: null, started: true }, "a first visit has no earlier one");
  assert.deepEqual(touchVisit(app, p.accountId, at(10)), { lastVisitAt: null, started: false });
  assert.deepEqual(touchVisit(app, p.accountId, at(35)), { lastVisitAt: null, started: false }, "25 minutes after the last activity: still the same visit");
  assert.deepEqual(touchVisit(app, p.accountId, at(66)), { lastVisitAt: at(0).toISOString(), started: true }, "31 minutes of quiet: a new visit; the last one began at 9:00");
  assert.deepEqual(touchVisit(app, p.accountId, at(80)), { lastVisitAt: at(0).toISOString(), started: false });
  assert.deepEqual(touchVisit(app, p.accountId, at(60 * 24 * 3)), { lastVisitAt: at(66).toISOString(), started: true }, "three days later: the visit that began at 10:06");
  const row = app.db.get<{ a: string; b: string; c: string }>("SELECT last_visit_at AS a, visit_started_at AS b, last_activity_at AS c FROM accounts WHERE id = ?", p.accountId)!;
  assert.deepEqual({ ...row }, { a: at(66).toISOString(), b: at(60 * 24 * 3).toISOString(), c: at(60 * 24 * 3).toISOString() }, "previous and current move together");
});

test("Home's overview: what is New since the last visit, what to pick up, what was kept — and only this PURSS's", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const essays = makeSource(app, p, "Essays", "feed/1");
  const news = makeSource(app, p, "News", "feed/2");
  const loose = makeSource(app, p, "Loose", "feed/3");
  const quiet = makeSource(app, p, "Hidden", "feed/4");
  const col = createCollection(app, p, { name: "Reading", emoji: null, mode: "sources", sourceIds: [essays, news], query: null, view: "list" });
  const hidden = createCollection(app, p, { name: "Hidden", emoji: null, mode: "sources", sourceIds: [quiet], query: null, view: "list" });
  app.db.run("UPDATE collections SET show_on_home = 0 WHERE id = ?", hidden.id);
  const stranger = makeOwner(app, { admin: false });
  addItem(app, stranger, makeSource(app, stranger, "Theirs", "feed/9"), { discoveredAt: ago(1000) });

  app.db.run("UPDATE accounts SET last_visit_at = ? WHERE id = ?", ago(3 * DAY), p.accountId);
  addItem(app, p, essays, { discoveredAt: ago(1 * DAY) });
  addItem(app, p, essays, { discoveredAt: ago(2 * DAY) });
  addItem(app, p, news, { discoveredAt: ago(1 * DAY) });
  addItem(app, p, loose, { discoveredAt: ago(1 * DAY) });
  addItem(app, p, quiet, { discoveredAt: ago(1 * DAY) });
  addItem(app, p, essays, { discoveredAt: ago(5 * DAY) });
  addItem(app, p, essays, { discoveredAt: ago(1 * DAY), isNew: false });

  const o = homeOverview(app, p);
  assert.equal(o.lastVisitAt, app.db.get<{ v: string }>("SELECT last_visit_at AS v FROM accounts WHERE id = ?", p.accountId)!.v);
  assert.equal(o.since!.total, 4, "essays 2 + news 1 + loose 1; hidden sources and older or seen items are left out");
  assert.deepEqual(o.since!.boxes.map((b) => [b.id, b.count]), [[col.id, 3], ["other", 1]]);

  // To read.
  const [a, b, c, d] = [addItem(app, p, essays, { discoveredAt: ago(9 * DAY), publishedAt: ago(9 * DAY) }), addItem(app, p, essays, { publishedAt: ago(8 * DAY) }),
    addItem(app, p, news, { publishedAt: ago(7 * DAY) }), addItem(app, p, news, { publishedAt: ago(6 * DAY) })] as [string, string, string, string];
  const work = (id: string, workflow: "toread" | "inprogress") => changeState(app, p, id, { workflow, expectedRevision: revision(app, id) });
  work(a, "toread"); work(b, "toread"); work(c, "inprogress");
  assert.deepEqual(homeOverview(app, p).toRead.items.map((i) => i.id), [c, a, b], "what was started first, then To read oldest first; items only opened are not listed");
  assert.equal(homeOverview(app, p).toRead.total, 3);
  changeState(app, p, d, { opened: true, expectedRevision: revision(app, d) });
  assert.deepEqual(homeOverview(app, p).toRead.items.map((i) => i.id), [c, a, b]);

  // Podcast episodes put aside are To listen and videos To watch, not To read.
  const e = addItem(app, p, news, { publishedAt: ago(10 * DAY) });
  app.db.run("UPDATE items SET kind = 'podcast' WHERE id = ?", e);
  work(e, "toread");
  const [v1, v2] = [addItem(app, p, essays, { publishedAt: ago(11 * DAY), kind: "video" }), addItem(app, p, news, { publishedAt: ago(5 * DAY), kind: "video" })] as [string, string];
  work(v2, "toread"); work(v1, "toread");
  const split = homeOverview(app, p);
  assert.deepEqual(split.toRead.items.map((i) => i.id), [c, a, b], "To read is articles");
  assert.equal(split.toRead.total, 3);
  assert.deepEqual(split.toWatch.items.map((i) => i.id), [v1, v2], "To watch is videos, oldest first");
  assert.equal(split.toWatch.total, 2);
  assert.deepEqual(split.toListen.items.map((i) => i.id), [e]);
  assert.equal(split.toListen.total, 1);
  // A video that is only New or opened is in none of the rows.
  const idle = addItem(app, p, essays, { kind: "video" });
  changeState(app, p, idle, { opened: true, expectedRevision: revision(app, idle) });
  assert.deepEqual(homeOverview(app, p).toWatch.items.map((i) => i.id), [v1, v2]);

  assert.equal(homeOverview(app, p).isNew, app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_state WHERE account_id = ? AND is_new = 1", p.accountId)!.n);
});

test("Home is empty for a new PURSS: nothing to say", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const o = homeOverview(app, p);
  assert.deepEqual(o, { lastVisitAt: null, since: null, toRead: { items: [], total: 0 }, toWatch: { items: [], total: 0 }, toListen: { items: [], total: 0 }, isNew: 0, unseen: 0 });
});

test("a PURSS's Home, digest and activity never include another's", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const other = makeOwner(app, { admin: false });
  const mine = makeSource(app, p, "Mine", "feed/1");
  const theirs = makeSource(app, other, "Theirs", "feed/2");
  addItem(app, p, mine);
  const secret = addItem(app, other, theirs, { discoveredAt: ago(1000) });
  changeState(app, other, secret, { workflow: "toread", expectedRevision: 0 });
  app.db.run("UPDATE accounts SET last_visit_at = ? WHERE id = ?", ago(DAY), p.accountId);
  const o = homeOverview(app, p);
  assert.deepEqual(o.since!.boxes.map((b) => b.name), [shared.otherSources]);
  assert.equal(o.since!.total, 1);
  assert.equal(o.toRead.total, 0);
  assert.deepEqual(listItems(app, p, { scope: "home", filter: "undecided", mix: "home" }).items.map((i) => i.sourceTitle), ["Mine"]);
  assert.deepEqual(activityFor(app, p).sources.map((s) => s.title), ["Mine"]);
  assert.equal(digestFor(app, p.accountId, { from: ago(DAY), to: ahead(DAY) }).total, 1);
});
