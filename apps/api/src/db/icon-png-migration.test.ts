import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database, migrate } from "./database.ts";

test("migration 005 gives stored icons a PNG column that starts empty, keeping every icon as it was", () => {
  const db = new Database(":memory:");
  const dir = new URL("./migrations/", import.meta.url);
  const at = "2026-01-01T00:00:00.000Z";
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT");
  for (const file of ["001_schema.sql", "002_episode_covers.sql", "003_basic_filters.sql", "004_publish.sql"]) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
    db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", file, at);
  }
  db.run("INSERT INTO accounts (id, created_at) VALUES ('acc_a', ?)", at);
  db.run("INSERT INTO sources (id, account_id, kind, title, origin, health, created_at) VALUES ('src_1', 'acc_a', 'feed', 'News', 'News', 'ok', ?)", at);
  db.run("INSERT INTO source_icons (source_id, account_id, bytes, digest, found_url, updated_at) VALUES ('src_1', 'acc_a', ?, 'abc', 'https://news.example/i.png', ?)", Buffer.from("RIFFxxxxWEBPxxxx"), at);

  assert.ok(migrate(db) >= 1);
  assert.ok(db.get("SELECT 1 FROM schema_migrations WHERE name = '005_icon_png.sql'"));
  assert.deepEqual({ ...db.get<{ digest: string; png: Uint8Array | null; n: number }>("SELECT digest, png, length(bytes) AS n FROM source_icons WHERE source_id = 'src_1'")! }, { digest: "abc", png: null, n: 16 });
  db.run("UPDATE source_icons SET png = ? WHERE source_id = 'src_1'", Buffer.from("png"));
  assert.equal(Buffer.from(db.get<{ png: Uint8Array }>("SELECT png FROM source_icons")!.png).toString(), "png", "it holds bytes");
  assert.throws(() => db.run("UPDATE source_icons SET png = 'text' WHERE source_id = 'src_1'"), "a STRICT table still refuses text in a blob column");
  db.close();
});
