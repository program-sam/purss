import test from "node:test";
import assert from "node:assert/strict";
import type { BasicFilterCondition } from "@purss/domain";
import { findValues, withCondition, withoutCondition } from "./basic-filter.ts";

const c = (value: string, over: Partial<BasicFilterCondition> = {}): BasicFilterCondition => ({ field: "text", value, wholeWords: true, matchCase: false, ...over });
const empty = { keep: [], drop: [] };

test("a condition is in one list, once", () => {
  const one = withCondition(empty, "drop", c("Sale"));
  assert.deepEqual(withCondition(one, "drop", c("sale")), { keep: [], drop: [c("sale")] });
  assert.deepEqual(withCondition(one, "keep", c("sale")), { keep: [c("sale")], drop: [] });
  assert.equal(withCondition(one, "drop", c("sale", { wholeWords: false })).drop.length, 2);
  assert.equal(withCondition(withCondition(empty, "drop", c("US", { matchCase: true })), "drop", c("us", { matchCase: true })).drop.length, 2);
  assert.equal(withCondition(one, "drop", c("sale", { field: "title" })).drop.length, 2);
  assert.deepEqual(withoutCondition(one, c("SALE")), empty);
  assert.deepEqual(withoutCondition({ keep: [c("Ann", { field: "author" })], drop: [] }, c("ann", { field: "author", wholeWords: false })), empty, "the ticks say nothing about authors and categories");
});

test("typing narrows the values, and says whether it is one of them", () => {
  const values = [{ name: "Climate", count: 3 }, { name: "Book Review", count: 1 }];
  assert.deepEqual(findValues(values, ""), { found: values, exact: false });
  assert.deepEqual(findValues(values, "review"), { found: [values[1]], exact: false });
  assert.deepEqual(findValues(values, " CLIMATE "), { found: [values[0]], exact: true });
  assert.deepEqual(findValues(values, "space"), { found: [], exact: false });
});
