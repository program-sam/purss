import test from "node:test";
import assert from "node:assert/strict";
import { coverItem, isSavedPicture, dataCacheName, foreignDataCaches, pictureItem, isPageMessage, parseServiceWorkerState, shellCacheName, staleShellCaches } from "./protocol.ts";

test("cache names say what they hold and whose", () => {
  assert.equal(dataCacheName("acc_1"), "purss-api:acc_1");
  assert.equal(shellCacheName("abc"), "purss-shell:abc");
});

test("only the signed-in account's data cache survives", () => {
  const names = ["purss-shell:b1", "purss-api:acc_1", "purss-api:acc_2", "purss-worker-state", "unrelated"];
  assert.deepEqual(foreignDataCaches(names, "acc_1"), ["purss-api:acc_2"]);
  assert.deepEqual(foreignDataCaches(names, null), ["purss-api:acc_1", "purss-api:acc_2"]);
  assert.deepEqual(foreignDataCaches(names, "acc_9"), ["purss-api:acc_1", "purss-api:acc_2"]);
});

test("older builds' shells are dropped, the current one and everything else stay", () => {
  const names = ["purss-shell:old", "purss-shell:b2", "purss-api:acc_1", "purss-worker-state"];
  assert.deepEqual(staleShellCaches(names, "b2"), ["purss-shell:old"]);
});

test("page messages are checked before the worker acts on them", () => {
  assert.equal(isPageMessage({ type: "state", accountId: "a", enabled: true }), true);
  assert.equal(isPageMessage({ type: "state", accountId: null, enabled: false }), true);
  assert.equal(isPageMessage({ type: "wipe" }), true);
  assert.equal(isPageMessage({ type: "skip-waiting" }), true);
  assert.equal(isPageMessage({ type: "state", accountId: 5, enabled: true }), false);
  assert.equal(isPageMessage({ type: "state", accountId: "a" }), false);
  assert.equal(isPageMessage({ type: "other" }), false);
  assert.equal(isPageMessage(null), false);
  assert.equal(isPageMessage("wipe"), false);
});

test("a page's state message may say the session is a shared computer's, and nothing else about it is accepted", () => {
  assert.equal(isPageMessage({ type: "state", accountId: "a", enabled: true, shared: true }), true);
  assert.equal(isPageMessage({ type: "state", accountId: "a", enabled: true }), true, "a page from before has no such field");
  assert.equal(isPageMessage({ type: "state", accountId: "a", enabled: true, shared: "yes" }), false);
});

test("a damaged remembered state means nothing is kept", () => {
  assert.deepEqual(parseServiceWorkerState(null), { accountId: null, enabled: false, shared: false });
  assert.deepEqual(parseServiceWorkerState({ accountId: 7, enabled: "yes", shared: "yes" }), { accountId: null, enabled: false, shared: false });
  assert.deepEqual(parseServiceWorkerState({ accountId: "a", enabled: true }), { accountId: "a", enabled: true, shared: false });
  assert.deepEqual(parseServiceWorkerState({ accountId: "a", enabled: true, shared: true }), { accountId: "a", enabled: true, shared: true }, "a shared computer is remembered");
  assert.deepEqual(parseServiceWorkerState({ accountId: "", enabled: true }), { accountId: null, enabled: true, shared: false });
});

test("an account's pictures are its own data: they stay with it and go with it", () => {
  const names = ["purss-api:acc_1", "purss-pictures:acc_1", "purss-pictures:acc_2", "purss-shell:b1"];
  assert.deepEqual(foreignDataCaches(names, "acc_1"), ["purss-pictures:acc_2"]);
  assert.deepEqual(foreignDataCaches(names, null), ["purss-api:acc_1", "purss-pictures:acc_1", "purss-pictures:acc_2"]);
  assert.equal(pictureItem("/api/items/itm_1/images/img_2"), "itm_1");
  assert.equal(pictureItem("/api/sources/src_1/icon"), null);
  assert.equal(coverItem("/api/items/itm_1/cover"), "itm_1");
  assert.equal(isSavedPicture("/api/items/itm_1/cover", "?v=ab12"), true);
  assert.equal(isSavedPicture("/api/items/itm_1/cover", "?v=ab12&size=large"), true);
  assert.equal(isSavedPicture("/api/items/itm_1/cover", ""), false, "an address without its version is not good for good");
});
