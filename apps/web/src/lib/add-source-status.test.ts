import assert from "node:assert/strict";
import { test } from "node:test";
import { focusTargets } from "./add-source-status.ts";

test("a message about what went wrong is where focus goes first", () => {
  for (const phase of ["paste", "results", "found", "failed", "single"] as const) assert.equal(focusTargets(phase, { searching: false, hasError: true })[0], "#as-error", phase);
  assert.notEqual(focusTargets("looking", { searching: false, hasError: true })[0], "#as-error", "while it looks, the look-up itself holds focus");
});
