import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { queueAfter } from "./queue.ts";

const main = (html: string) => parseHTML(`<main id="main">${html}</main>`).document.getElementById("main") as unknown as ParentNode;

test("what plays next is what stands below the item in its list, each item once", () => {
  const list = main('<section><ul><li data-item="a"></li><li data-item="b"></li></ul></section><section><ul><li data-item="c"></li><li data-item="b"></li></ul></section>');
  assert.deepEqual(queueAfter("a", list), ["b", "c"], "days of one timeline are one list");
  assert.deepEqual(queueAfter("c", list), ["b"]);
  assert.deepEqual(queueAfter("elsewhere", list), [], "not in a list on screen");
  assert.deepEqual(queueAfter("a", null), []);
});

test("a box on Home and a board's column are lists of their own; the Downloaded page is a list too", () => {
  const home = main('<section data-queue=""><li data-item="a"></li><li data-item="b"></li></section><section data-queue=""><li data-item="c"></li></section>');
  assert.deepEqual(queueAfter("a", home), ["b"]);
  assert.deepEqual(queueAfter("b", home), []);
  assert.deepEqual(queueAfter("x", main('<ul><li data-queue-item="x"></li><li data-queue-item="y"></li></ul>')), ["y"]);
});
