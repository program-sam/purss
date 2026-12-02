import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database, migrate } from "./database.ts";

test("migration 007 makes the notices about failed readable copies and the old On this day notices quiet and leaves every other notification as it was", () => {
  const db = new Database(":memory:");
  const dir = new URL("./migrations/", import.meta.url);
  const at = "2026-01-01T00:00:00.000Z";
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
  for (const file of ["001_schema.sql", "002_episode_covers.sql", "003_basic_filters.sql", "004_publish.sql", "005_icon_png.sql", "006_sends.sql"]) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
    db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", file, at);
  }
  db.run("INSERT INTO accounts (id, created_at) VALUES ('acc_a', ?)", at);
  const note = (id: string, kind: string, data: string | null, dedup = id) => db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, data, created_at) VALUES (?, 'acc_a', ?, 't', ?, ?, ?)", id, kind, dedup, data, at);
  note("copy", "system", JSON.stringify({ items: ["itm_1"], filter: "capture-failed" }));
  note("copy_in_basket", "system", JSON.stringify({ items: ["itm_2"], filter: "capture-failed", basketId: "bkt_1", links: true }));
  note("published", "system", null);
  note("other_system", "system", JSON.stringify({ filter: "something-else" }));
  note("arrivals", "arrivals", JSON.stringify({ count: 3 }));
  note("source", "source", null);
  note("sent", "sent", JSON.stringify({ cardId: "crd_1" }));
  note("on_this_day", "reminder", null, "reminder:2026-11-03");
  note("remind_me", "reminder", null, "remind:irm_1:2026-11-03");

  assert.ok(migrate(db) >= 1);
  assert.ok(db.get("SELECT 1 FROM schema_migrations WHERE name = '007_quiet_notifications.sql'"));
  assert.deepEqual(db.all<{ id: string; quiet: number }>("SELECT id, quiet FROM notifications ORDER BY id").map((r) => [r.id, r.quiet]), [
    ["arrivals", 0], ["copy", 1], ["copy_in_basket", 1], ["on_this_day", 1], ["other_system", 0], ["published", 0], ["remind_me", 0], ["sent", 0], ["source", 0],
  ], "an old On this day notice stays in the bell without alerts; one for a day the person set with Remind me keeps them");
  note("later", "system", null);
  assert.equal(db.get<{ quiet: number }>("SELECT quiet FROM notifications WHERE id = 'later'")!.quiet, 0, "a notification made without saying is not quiet");
  assert.throws(() => db.run("UPDATE notifications SET quiet = 2 WHERE id = 'later'"), "only 0 or 1");
  db.close();
});
