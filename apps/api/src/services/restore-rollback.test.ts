import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeOwner, makeTestApp } from "../testing.ts";
import { createBackup } from "../../../../scripts/backup.ts";
import { restoreBackup } from "../../../../scripts/restore.ts";

/*
 * A restore that fails must leave the database that was there as it was: not removed, not renamed, not changed by a byte, and its log files with it.
 * The failures are real ones: a name the old file can't be moved to, and the last rename.
 */

const NOW = new Date("2026-11-03T12:00:00.000Z");
const SUFFIX = ".replaced-20261103T120000Z";
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const ORIGINALS = ["product.db", "product.db-wal", "product.db-shm"];

async function setup(t: TestContext) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "purss-restore-rollback-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  makeOwner(app);
  const { dir } = await createBackup({ dataDir: app.config.dataDir, outDir: path.join(scratch, "out"), now: NOW });
  const target = path.join(scratch, "live");
  mkdirSync(target);
  // A live database and its log files, as bytes that would be lost for good if anything removed them.
  const bytes = (n: number) => Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31 + n) % 251));
  ORIGINALS.forEach((name, i) => writeFileSync(path.join(target, name), bytes(i + 1)));
  const before = Object.fromEntries(ORIGINALS.map((n) => [n, sha(path.join(target, n))]));
  return { dir, target, before };
}

function assertUntouched(target: string, before: Record<string, string>, extra: string[] = []) {
  for (const name of ORIGINALS) {
    assert.ok(existsSync(path.join(target, name)), `${name} is still there`);
    assert.equal(sha(path.join(target, name)), before[name], `${name} is the same, byte for byte`);
  }
  assert.deepEqual(readdirSync(target).sort(), [...ORIGINALS, ...extra].sort(), "and nothing else was left behind: no staged copy, no moved file");
}

for (const blocked of ORIGINALS) {
  test(`a restore over a live database that can't move ${blocked} aside leaves every original as it was`, async (t) => {
    const { dir, target, before } = await setup(t);
    // The name it would be moved to is taken by something it can't replace.
    mkdirSync(path.join(target, blocked + SUFFIX));
    writeFileSync(path.join(target, blocked + SUFFIX, "keep"), "x");
    await assert.rejects(restoreBackup({ backupDir: dir, dataDir: target, force: true, now: NOW }));
    assertUntouched(target, before, [blocked + SUFFIX]);
    assert.equal(readFileSync(path.join(target, blocked + SUFFIX, "keep"), "utf8"), "x", "what was in the way is untouched too");
  });
}

test("a restore that fails at the last rename leaves every original as it was", async (t) => {
  const { dir, target, before } = await setup(t);
  await assert.rejects(restoreBackup({ backupDir: dir, dataDir: target, force: true, now: NOW, afterStaged: (staged) => { rmSync(staged); } }));
  assertUntouched(target, before);
});

test("a restore that fails and can't remove its staged copy still puts every original back, and says why it failed", async (t) => {
  const { dir, target, before } = await setup(t);
  let stuck = "";
  t.mock.method(console, "error", () => {});
  await assert.rejects(restoreBackup({ backupDir: dir, dataDir: target, force: true, now: NOW, afterStaged: (staged) => {
    rmSync(staged);
    mkdirSync(staged);
    writeFileSync(path.join(staged, "stuck"), "x");
    chmodSync(staged, 0o555);
    stuck = staged;
    throw new Error("stopped here");
  } }), /stopped here/);
  chmodSync(stuck, 0o755); // so the test's own clean-up can remove it
  assertUntouched(target, before, [path.basename(stuck)]);
});

test("a restore that succeeds over a live database keeps the old files aside, byte for byte", async (t) => {
  const { dir, target, before } = await setup(t);
  await restoreBackup({ backupDir: dir, dataDir: target, force: true, now: NOW });
  for (const name of ORIGINALS) assert.equal(sha(path.join(target, name + SUFFIX)), before[name], `${name} is kept as ${name + SUFFIX}`);
  assert.ok(existsSync(path.join(target, "product.db")));
  assert.ok(!readdirSync(target).some((n) => n.includes(".restoring")));
});
