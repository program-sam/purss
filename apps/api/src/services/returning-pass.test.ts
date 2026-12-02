import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { batch, entry, makeSource } from "../testing.ts";
import { applySyncBatch } from "./sync.ts";
import { patchSource } from "./sources.ts";
import { resumePausedSources, runReturningPass } from "./returning.ts";
import { DAY, ago, addItem, fresh, setup } from "./returning-testing.ts";

const { sources } = server.api;

test("pausing for a week or a month ends by itself; pausing until resumed does not", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const weekly = makeSource(app, p, "Weekly", "feed/1");
  const monthly = makeSource(app, p, "Monthly", "feed/2");
  const forever = makeSource(app, p, "Forever", "feed/3");
  const w = patchSource(app, p, weekly, { pauseFor: "week" });
  patchSource(app, p, monthly, { pauseFor: "month" });
  const f = patchSource(app, p, forever, { paused: true });
  assert.equal(w.paused, true);
  assert.ok(Math.abs(Date.parse(w.pausedUntil!) - (Date.now() + 7 * DAY)) < 5000);
  assert.equal(w.healthText, sources.pausedUntilNote(new Date(w.pausedUntil!).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })));
  assert.equal(f.pausedUntil, null);

  assert.equal(resumePausedSources(app, new Date(Date.now() + 3 * DAY)), 0);
  assert.equal(resumePausedSources(app, new Date(Date.now() + 8 * DAY)), 1);
  assert.equal(app.db.get<{ paused: number }>("SELECT paused FROM sources WHERE id = ?", weekly)!.paused, 0);
  assert.equal(app.db.get<{ paused: number }>("SELECT paused FROM sources WHERE id = ?", monthly)!.paused, 1);
  assert.equal(resumePausedSources(app, new Date(Date.now() + 40 * DAY)), 1);
  assert.equal(app.db.get<{ paused: number }>("SELECT paused FROM sources WHERE id = ?", forever)!.paused, 1, "until resumed means until resumed");
  const back = patchSource(app, p, forever, { paused: false });
  assert.deepEqual([back.paused, back.pausedUntil], [false, null]);
});

test("a paused source collects nothing new", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Paused", "feed/1");
  patchSource(app, p, src, { pauseFor: "week" });
  const r = applySyncBatch(app, p.engineUserId, batch([entry("feed/1")]));
  assert.deepEqual([r.accepted, r.skippedPaused], [0, 1]);
});

test("the returning pass expires markers, resumes pauses and is throttled", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  const old = addItem(app, p, src, { discoveredAt: ago(60 * DAY) });
  patchSource(app, p, src, { pauseFor: "week" });
  app.db.run("UPDATE sources SET paused_until = ? WHERE id = ?", ago(1000), src);
  const t0 = new Date();
  runReturningPass(app, t0);
  assert.equal(fresh(app, old), false);
  assert.equal(app.db.get<{ paused: number }>("SELECT paused FROM sources WHERE id = ?", src)!.paused, 0);
  const again = addItem(app, p, src, { discoveredAt: ago(60 * DAY) });
  runReturningPass(app, new Date(t0.getTime() + 60_000));
  assert.equal(fresh(app, again), true, "too soon to look again");
  runReturningPass(app, new Date(t0.getTime() + 61 * 60_000));
  assert.equal(fresh(app, again), false);
});
