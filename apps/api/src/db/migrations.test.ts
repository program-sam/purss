import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database, migrate } from "./database.ts";

const dir = new URL("./migrations/", import.meta.url);
const at = "2026-01-01T00:00:00.000Z";

/** A database as the earlier versions left it: these migrations applied, and recorded as applied. */
function databaseAfter(files: string[]): Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
  for (const file of files) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
    db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", file, at);
  }
  return db;
}

/** What the smart filters of an installation held before migration 003: one on a source, one on a collection, and what each decided. */
function seedSmartFilters(db: Database): void {
  db.run("INSERT INTO accounts (id, created_at) VALUES ('acc_a', ?)", at);
  db.run("INSERT INTO sources (id, account_id, kind, title, origin, health, created_at) VALUES ('src_1', 'acc_a', 'feed', 'News', 'News', 'ok', ?)", at);
  db.run("INSERT INTO collections (id, account_id, name, mode, position, created_at) VALUES ('col_1', 'acc_a', 'Letters', 'sources', 0, ?)", at);
  for (const [id, title] of [["itm_1", "First"], ["itm_2", "Second"]] as const) {
    db.run("INSERT INTO items (seq, id, account_id, source_id, kind, title, discovered_at, created_at, updated_at) VALUES (?, ?, 'acc_a', 'src_1', 'article', ?, ?, ?, ?)", id === "itm_1" ? 1 : 2, id, title, at, at, at);
  }
  db.run("INSERT INTO ai_filters (id, account_id, source_id, keep_text, drop_text, when_unsure, enabled, version, created_at, updated_at) VALUES ('flt_1', 'acc_a', 'src_1', 'tides and sediment', 'celebrity gossip', 'drop', 1, 3, ?, ?)", at, at);
  db.run("INSERT INTO ai_filters (id, account_id, collection_id, keep_text, enabled, version, created_at, updated_at) VALUES ('flt_2', 'acc_a', 'col_1', 'geology', 0, 1, ?, ?)", at, at);
  db.run("INSERT INTO ai_filter_verdicts (filter_id, item_id, account_id, version, keep_probability, dropped, applied_revision, judged_at) VALUES ('flt_1', 'itm_1', 'acc_a', 3, 0.92, 0, 4, ?)", at);
  db.run("INSERT INTO ai_filter_verdicts (filter_id, item_id, account_id, version, keep_probability, dropped, applied_revision, judged_at) VALUES ('flt_1', 'itm_2', 'acc_a', 3, 0.05, 1, NULL, ?)", at);
  db.run("INSERT INTO preferences (account_id, value, updated_at) VALUES ('acc_a', ?, ?)", JSON.stringify({ theme: "dark", mutedWords: ["spoiler"] }), at);
}

test("migration 003 keeps every smart filter and what it decided, as filters of the smart kind, and leaves the rest of the data alone", () => {
  const db = databaseAfter(["001_schema.sql", "002_episode_covers.sql"]);
  seedSmartFilters(db);

  assert.ok(migrate(db) >= 1);
  assert.ok(db.get("SELECT 1 FROM schema_migrations WHERE name = '003_basic_filters.sql'"));
  assert.deepEqual(db.all("SELECT id, account_id, kind, source_id, collection_id, keep_text, drop_text, when_unsure, conditions, enabled, version, created_at FROM filters ORDER BY id").map((r) => ({ ...r })), [
    { id: "flt_1", account_id: "acc_a", kind: "smart", source_id: "src_1", collection_id: null, keep_text: "tides and sediment", drop_text: "celebrity gossip", when_unsure: "drop", conditions: null, enabled: 1, version: 3, created_at: at },
    { id: "flt_2", account_id: "acc_a", kind: "smart", source_id: null, collection_id: "col_1", keep_text: "geology", drop_text: null, when_unsure: "keep", conditions: null, enabled: 0, version: 1, created_at: at },
  ]);
  assert.deepEqual(db.all("SELECT filter_id, item_id, version, keep_probability, dropped, applied_revision FROM filter_verdicts ORDER BY item_id").map((r) => ({ ...r })), [
    { filter_id: "flt_1", item_id: "itm_1", version: 3, keep_probability: 0.92, dropped: 0, applied_revision: 4 },
    { filter_id: "flt_1", item_id: "itm_2", version: 3, keep_probability: 0.05, dropped: 1, applied_revision: null },
  ]);
  assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE name IN ('ai_filters', 'ai_filter_verdicts')"), [], "the old tables are gone");
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  assert.ok(db.all<{ name: string }>("SELECT name FROM pragma_table_info('items')").some((c) => c.name === "categories"), "items can hold the categories a feed gave");
  assert.deepEqual(JSON.parse(db.get<{ value: string }>("SELECT value FROM preferences")!.value), { theme: "dark" }, "the muted words setting that moved elsewhere is dropped, other preferences stay");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 2);
  // A basic filter can now sit beside a smart one on the same source.
  db.run("INSERT INTO filters (id, account_id, kind, source_id, conditions, created_at, updated_at) VALUES ('flt_3', 'acc_a', 'basic', 'src_1', '{\"keep\":[],\"drop\":[]}', ?, ?)", at, at);
  db.close();
});

test("a migration that fails part-way leaves the database as it was, and runs whole once what stopped it is gone", () => {
  const db = databaseAfter(["001_schema.sql", "002_episode_covers.sql"]);
  seedSmartFilters(db);
  // A table of the same name as one the migration makes second: it stops after it has made, and moved data into, the first.
  db.exec("CREATE TABLE filter_verdicts (obstacle TEXT) STRICT");
  const tables = () => JSON.stringify(db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"));
  const before = tables();

  assert.throws(() => migrate(db), /filter_verdicts/);
  assert.equal(tables(), before, "no table of the half-run migration is left, and none it would have dropped is gone");
  assert.equal(db.get("SELECT 1 FROM schema_migrations WHERE name = '003_basic_filters.sql'"), undefined, "and it isn't recorded as done");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_filters")!.n, 2, "the filters are still where they were");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_filter_verdicts")!.n, 2);
  assert.equal(db.raw.isTransaction, false, "no transaction is left open");

  db.exec("DROP TABLE filter_verdicts");
  assert.ok(migrate(db) >= 1);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM filters")!.n, 2);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM filter_verdicts")!.n, 2);
  db.close();
});

test("migration 008 moves accounts on Plus and Pro to More and Even More, keeps the other plans, and renames them in the audit log", () => {
  const db = databaseAfter(["001_schema.sql", "002_episode_covers.sql", "003_basic_filters.sql", "004_publish.sql", "005_icon_png.sql", "006_sends.sql", "007_quiet_notifications.sql"]);
  const plans = [["acc_free", "free"], ["acc_plus", "plus"], ["acc_pro", "pro"], ["acc_unl", "unlimited"], ["acc_none", null]] as const;
  for (const [id, plan] of plans) db.run("INSERT INTO accounts (id, created_at, plan, email) VALUES (?, ?, ?, ?)", id, at, plan, `${id}@example.test`);
  db.run("INSERT INTO collections (id, account_id, name, mode, position, created_at) VALUES ('col_1', 'acc_pro', 'Letters', 'sources', 0, ?)", at);
  const audits = [
    ["aud_1", "admin_account_update", "plan free -> plus; allowance none -> 5"],
    ["aud_2", "admin_account_update", "admin granted; plan plus -> pro"],
    ["aud_3", "cli_set_plan", "pro -> plus"],
    ["aud_4", "cli_set_plan", "free -> unlimited"],
    ["aud_5", "invite_revoke", "plus -> pro"],
  ] as const;
  for (const [id, action, detail] of audits) db.run("INSERT INTO audit_events (id, at, action, outcome, detail) VALUES (?, ?, ?, 'success', ?)", id, at, action, detail);

  migrate(db);
  assert.deepEqual(db.all("SELECT id, plan, email FROM accounts ORDER BY id").map((r) => ({ ...r })), [
    { id: "acc_free", plan: "free", email: "acc_free@example.test" },
    { id: "acc_none", plan: null, email: "acc_none@example.test" },
    { id: "acc_plus", plan: "more", email: "acc_plus@example.test" },
    { id: "acc_pro", plan: "even_more", email: "acc_pro@example.test" },
    { id: "acc_unl", plan: "unlimited", email: "acc_unl@example.test" },
  ]);
  assert.deepEqual(db.all("SELECT id, detail FROM audit_events ORDER BY id").map((r) => ({ ...r })), [
    { id: "aud_1", detail: "plan free -> more; allowance none -> 5" },
    { id: "aud_2", detail: "admin granted; plan more -> even_more" },
    { id: "aud_3", detail: "even_more -> more" },
    { id: "aud_4", detail: "free -> unlimited" },
    { id: "aud_5", detail: "plus -> pro" },
  ], "only plan changes are rewritten");
  assert.throws(() => db.run("UPDATE accounts SET plan = 'plus' WHERE id = 'acc_free'"), /CHECK/);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM collections WHERE account_id = 'acc_pro'")!.n, 1);
  db.close();
});
