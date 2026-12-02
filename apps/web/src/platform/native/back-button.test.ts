import assert from "node:assert/strict";
import { test } from "node:test";
import { goUpOneLevel } from "./back-button.ts";

test("back closes what is open first, then goes to the previous page, and on the first page sends the app to the background", () => {
  const cases = [
    { open: true, canGoBack: true, result: "closed", done: "nothing else" },
    { open: true, canGoBack: false, result: "closed", done: "nothing else" },
    { open: false, canGoBack: true, result: "page", done: "went back" },
    { open: false, canGoBack: false, result: "left", done: "went to the background" },
  ] as const;
  for (const c of cases) {
    let done = "nothing else";
    const result = goUpOneLevel({
      escape: () => c.open,
      canGoBack: c.canGoBack,
      previousPage: () => { done = "went back"; },
      leave: () => { done = "went to the background"; },
    });
    assert.deepEqual([result, done], [c.result, c.done], JSON.stringify(c));
  }
});
