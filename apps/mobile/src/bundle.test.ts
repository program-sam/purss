import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { unzip } from "../../extension/src/packaging/unzip-testing.ts";
import { zipDirectory } from "./bundle.ts";

function sampleBuild(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "purss-bundle-"));
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><script src=\"/assets/app.js\"></script>");
  writeFileSync(path.join(dir, "assets", "app.js"), "console.log('é');".repeat(200));
  return dir;
}

test("the zip holds every file of the build at its relative path, and the same files give the same zip", () => {
  const dir = sampleBuild();
  try {
    const zip = zipDirectory(dir);
    const files = unzip(zip);
    assert.deepEqual([...files.keys()], ["assets/app.js", "index.html"]);
    assert.equal(files.get("assets/app.js")!.toString("utf8"), "console.log('é');".repeat(200));
    assert.deepEqual(zipDirectory(dir), zip);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
