import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { batch, entry, makeSource } from "../testing.ts";
import { nowIso } from "../http.ts";
import { applySyncBatch } from "./sync.ts";
import { activityFor } from "./activity.ts";
import { DAY, ahead, setup } from "./returning-testing.ts";

const { activity } = server.api;

test("activity: checking, setting up, saving text, what arrived and what went wrong", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "Fine", "feed/1");
  const bad = makeSource(app, p, "Bad", "feed/2");
  app.db.run("UPDATE sources SET health = 'error', health_text = 'The site refused us.' WHERE id = ?", bad);
  const idle = activityFor(app, p);
  assert.deepEqual([idle.checking, idle.subscribing, idle.savingText, idle.lastCheckedAt], [false, 0, 0, null]);

  const crawled = nowIso();
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1", { crawledAt: crawled }), entry("feed/1", { crawledAt: crawled })]));
  const item = app.db.get<{ id: string }>("SELECT id FROM items LIMIT 1")!.id;
  app.db.run("INSERT INTO jobs (id, account_id, kind, payload, status, run_after, created_at, updated_at) VALUES ('j1', ?, 'engine.sync', '{}', 'leased', ?, ?, ?)", p.accountId, nowIso(), nowIso(), nowIso());
  app.db.run("INSERT INTO jobs (id, account_id, kind, payload, status, run_after, created_at, updated_at) VALUES ('j2', ?, 'engine.subscribe', '{}', 'queued', ?, ?, ?)", p.accountId, nowIso(), nowIso(), nowIso());
  app.db.run("INSERT INTO jobs (id, account_id, kind, payload, status, run_after, created_at, updated_at) VALUES ('j3', ?, 'engine.subscribe', '{}', 'queued', ?, ?, ?)", p.accountId, ahead(DAY), nowIso(), nowIso());
  app.db.run("INSERT INTO captures (id, account_id, item_id, kind, status, created_at) VALUES ('c1', ?, ?, 'fulltext', 'pending', ?)", p.accountId, item, nowIso());
  const busy = activityFor(app, p);
  assert.deepEqual([busy.checking, busy.subscribing, busy.savingText], [true, 1, 1], "a retry that is not due yet is not 'subscribing'");
  assert.ok(busy.lastCheckedAt && busy.nextCheckAt && busy.nextCheckAt > busy.lastCheckedAt);
  const fine = busy.sources.find((s) => s.id === src)!;
  assert.deepEqual([fine.arrived, fine.note], [2, null]);
  assert.equal(busy.sources.find((s) => s.id === bad)!.note, "The site refused us.");
  assert.equal(busy.sources.find((s) => s.id === bad)!.lastCheckedAt, null);
  assert.ok(busy.events.some((e) => e.kind === "arrived" && e.text === activity.arrived(2, "Fine")));
  assert.ok(busy.events.some((e) => e.kind === "problem" && e.text === activity.sourceProblem("Bad", "The site refused us.")));
});
