import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database, migrate } from "./database.ts";

test("writes go on after a search index delete leaves a last rowid past 2^53, and inserts still report their own rowid", () => {
  const db = new Database(":memory:");
  // Like items_fts: once its segments have been merged, deleting from a contentless_delete index writes
  // a tombstone page under a rowid past 2^53, and the connection keeps that as its last inserted rowid.
  db.exec("CREATE VIRTUAL TABLE fts USING fts5(body, content = '', contentless_delete = 1); CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)");
  for (let i = 1; i <= 40; i++) db.run("INSERT INTO fts (rowid, body) VALUES (?, ?)", i, `words ${i}`);
  db.run("DELETE FROM fts WHERE rowid = ?", 1);
  assert.equal(db.run("DELETE FROM fts WHERE rowid = ?", 4).changes, 1);
  const last = db.raw.prepare("SELECT last_insert_rowid() AS r");
  last.setReadBigInts(true);
  assert.ok((last.get() as { r: bigint }).r > BigInt(Number.MAX_SAFE_INTEGER), "the case this guards against");
  assert.deepEqual(db.run("INSERT INTO t (n) VALUES (?)", 7), { changes: 1, lastInsertRowid: 1 });
  assert.equal(db.run("UPDATE t SET n = ? WHERE id = ?", 8, 1).changes, 1);
  assert.deepEqual({ ...db.get("SELECT id, n FROM t")! }, { id: 1, n: 8 }, "reads still give numbers");
});

test("migration 004 gives a database made by 003 the publication tables, keeping every row, key and cascade", () => {
  const db = new Database(":memory:");
  const dir = new URL("./migrations/", import.meta.url);
  const at = "2026-01-01T00:00:00.000Z";
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
  for (const file of ["001_schema.sql", "002_episode_covers.sql", "003_basic_filters.sql"]) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
    db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", file, at);
  }
  db.run("INSERT INTO accounts (id, created_at) VALUES ('acc_a', ?)", at);
  db.run("INSERT INTO shares (id, account_id, target_kind, target_id, slug, curator_name, description, status, listed, created_at, published_at, updated_at) VALUES ('shr_1', 'acc_a', 'basket', 'bkt_1', 'later-abcdefghijkl', 'Mara', 'Things', 'published', 1, ?, ?, ?)", at, at, at);
  db.run("INSERT INTO shares (id, account_id, target_kind, target_id, slug, curator_name, created_at, updated_at) VALUES ('shr_2', 'acc_a', 'collection', 'col_1', 'letters-mnpqrstuvwxy', 'Mara', ?, ?)", at, at);
  db.run("INSERT INTO share_notes (share_id, item_id, note, updated_at) VALUES ('shr_1', 'itm_1', 'Worth it.', ?)", at);
  db.run("INSERT INTO share_reports (id, share_id, reason, details, created_at) VALUES ('rpt_1', 'shr_1', 'spam', 'A visitor reported it.', ?)", at);
  db.run("INSERT INTO confirm_tokens (token, account_id, purpose, data, expires_at) VALUES ('tok_1', 'acc_a', 'share-publish', '{}', ?)", at);
  db.run("INSERT INTO confirm_tokens (token, account_id, purpose, data, expires_at) VALUES ('tok_2', 'acc_a', 'basket-delete', '{}', ?)", at);
  for (const [id, key] of [["ntf_1", "share-report:shr_1:2026-01-01"], ["ntf_2", "share-takedown:shr_1:2026-01-02T00:00:00.000Z"], ["ntf_3", "share-restore:shr_1:2026-01-03T00:00:00.000Z"], ["ntf_4", "arrivals:src_1"]] as const) {
    db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at) VALUES (?, 'acc_a', 'system', 't', ?, ?)", id, key, at);
  }

  assert.ok(migrate(db) >= 1);
  assert.ok(db.get("SELECT 1 FROM schema_migrations WHERE name = '004_publish.sql'"));

  assert.deepEqual(db.all("SELECT id, slug, status, listed, curator_name, description FROM publications ORDER BY id").map((r) => ({ ...r })), [
    { id: "shr_1", slug: "later-abcdefghijkl", status: "published", listed: 1, curator_name: "Mara", description: "Things" },
    { id: "shr_2", slug: "letters-mnpqrstuvwxy", status: "draft", listed: 0, curator_name: "Mara", description: null },
  ]);
  assert.deepEqual({ ...db.get("SELECT publication_id, item_id, note FROM publication_notes")! }, { publication_id: "shr_1", item_id: "itm_1", note: "Worth it." });
  assert.deepEqual({ ...db.get("SELECT id, publication_id, reason FROM publication_reports")! }, { id: "rpt_1", publication_id: "shr_1", reason: "spam" });
  assert.deepEqual(db.all("SELECT token, purpose FROM confirm_tokens ORDER BY token").map((r) => ({ ...r })), [{ token: "tok_1", purpose: "publication-publish" }, { token: "tok_2", purpose: "basket-delete" }]);
  assert.deepEqual(db.all("SELECT id, dedup_key FROM notifications ORDER BY id").map((r) => r.dedup_key),
    ["publication-report:shr_1:2026-01-01", "publication-takedown:shr_1:2026-01-02T00:00:00.000Z", "publication-restore:shr_1:2026-01-03T00:00:00.000Z", "arrivals:src_1"]);

  // Nothing in the schema still carries the old names, the keys point at the renamed table, and the indexes are rebuilt under new names.
  assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE name LIKE 'share%'"), []);
  assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE sql LIKE '%REFERENCES shares%' OR sql LIKE '%share_id%' OR sql LIKE '% shares %'"), []);
  assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'publication%' ORDER BY name").map((r) => r.name),
    ["publication_notes_item", "publication_reports_publication", "publications_account"]);
  for (const table of ["publication_notes", "publication_reports"]) {
    assert.deepEqual(db.all(`SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list('${table}')`).map((r) => ({ ...r })),
      [{ table: "publications", from: "publication_id", to: "id", on_delete: "CASCADE" }]);
  }
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  assert.equal(db.get<{ integrity_check: string }>("PRAGMA integrity_check")!.integrity_check, "ok");

  db.run("DELETE FROM publications WHERE id = 'shr_1'");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_notes")!.n, 0, "a deleted publication still takes its notes with it");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_reports")!.n, 0, "and its reports");
  db.close();
});
