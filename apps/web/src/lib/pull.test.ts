import assert from "node:assert/strict";
import { test } from "node:test";
import { PULL_READY, startPull } from "./pull.ts";

test("a finger drawn straight down pulls at half its travel, up to a limit, and back up again", () => {
  const p = startPull(100, 100, 0);
  assert.equal(p.move(100, 103, 10), null, "a tap's wobble is no pull");
  assert.equal(p.move(102, 146, 30), 20);
  assert.ok(p.move(105, 100 + 2 * PULL_READY + 10, 60)! >= PULL_READY);
  assert.equal(p.move(105, 2000, 80), 72);
  assert.equal(p.move(105, 90, 90), 0, "pushed back up, it is still this pull");
});

test("sideways and upward drags never become a pull", () => {
  for (const [x, y] of [[120, 105], [100, 80], [110, 110]] as const) {
    const p = startPull(100, 100, 0);
    assert.equal(p.move(x, y, 10), null);
    assert.equal(p.move(100, 300, 20), null);
  }
});

test("a finger that rested first, or a dropped touch, is no pull", () => {
  assert.equal(startPull(0, 0, 0).move(0, 100, 600), null);
  const p = startPull(0, 0, 0);
  p.move(0, 50, 10);
  p.drop();
  assert.equal(p.move(0, 100, 20), null);
});
