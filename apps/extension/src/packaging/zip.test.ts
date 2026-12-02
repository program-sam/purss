import test from "node:test";
import assert from "node:assert/strict";
import { unzip } from "./unzip-testing.ts";
import { zip } from "./zip.ts";

test("a zip holds every file intact, in name order, and the same input gives the same bytes", () => {
  const files = [
    { name: "popup/popup.html", data: Buffer.from("<!doctype html>✓") },
    { name: "manifest.json", data: Buffer.from(JSON.stringify({ a: 1 })) },
    { name: "icons/16.png", data: Buffer.alloc(3000, 7) },
    { name: "empty.txt", data: Buffer.alloc(0) },
  ];
  const a = zip(files);
  const read = unzip(a);
  assert.deepEqual([...read.keys()], ["empty.txt", "icons/16.png", "manifest.json", "popup/popup.html"]);
  for (const f of files) assert.deepEqual(read.get(f.name), Buffer.from(f.data));
  assert.deepEqual(zip([...files].reverse()), a, "reproducible");
  assert.throws(() => zip([{ name: "../evil", data: Buffer.alloc(1) }]));
});
