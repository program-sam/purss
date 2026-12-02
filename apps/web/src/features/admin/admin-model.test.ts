import assert from "node:assert/strict";
import { test } from "node:test";
import { inviteLink, parseAllowance, splitAllowance } from "./admin-model.ts";

test("allowances: blank is no limit, numbers use binary units, nonsense is rejected", () => {
  assert.equal(parseAllowance("", "GB"), null);
  assert.equal(parseAllowance("  ", "MB"), null);
  assert.equal(parseAllowance("1", "GB"), 1024 ** 3);
  assert.equal(parseAllowance("512", "MB"), 512 * 1024 ** 2);
  assert.equal(parseAllowance("0.5", "GB"), 512 * 1024 ** 2);
  assert.equal(parseAllowance("0", "GB"), 0);
  assert.equal(parseAllowance("-1", "GB"), undefined);
  assert.equal(parseAllowance("1e3", "GB"), undefined);
  assert.equal(parseAllowance("ten", "GB"), undefined);
  assert.equal(parseAllowance("1.2345", "GB"), undefined);
});

test("an existing allowance is shown in the unit that reads best", () => {
  assert.deepEqual(splitAllowance(null), { text: "", unit: "GB" });
  assert.deepEqual(splitAllowance(1024 ** 3), { text: "1", unit: "GB" });
  assert.deepEqual(splitAllowance(512 * 1024 ** 2), { text: "512", unit: "MB" });
  assert.deepEqual(splitAllowance(5 * 1024 ** 3), { text: "5", unit: "GB" });
  assert.deepEqual(splitAllowance(1536 * 1024 ** 2), { text: "1536", unit: "MB" });
});

test("the invitation link carries the code and the address it is for in the address the app already reads", () => {
  assert.equal(inviteLink("https://example.org", "AB-12 3", "new.reader+x@example.org"), "https://example.org/app/invite?code=AB-12%203&email=new.reader%2Bx%40example.org");
});
