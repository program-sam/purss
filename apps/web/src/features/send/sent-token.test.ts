import assert from "node:assert/strict";
import { test } from "node:test";
import { createTokenHolder } from "./sent-token.ts";

test("a token is held in memory, announced, and dropped only while it is still the one held", () => {
  const holder = createTokenHolder();
  let told = 0;
  const stop = holder.subscribe(() => { told++; });
  assert.equal(holder.get(), null);
  holder.take("first");
  assert.equal(holder.get(), "first");
  assert.equal(told, 1, "the page is told");
  holder.take("second");
  holder.drop("first");
  assert.equal(holder.get(), "second", "an old page going away doesn't take a newer link's token with it");
  holder.drop(null);
  assert.equal(holder.get(), "second");
  holder.drop("second");
  assert.equal(holder.get(), null);
  stop();
  holder.take("third");
  assert.equal(told, 2, "a page that has gone is not told");
});
