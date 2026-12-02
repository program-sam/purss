import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { scopeOf } from "./entries.ts";
import type { Entry } from "./entries.ts";
import { IndexedDbStore, openStore } from "./store.ts";

/** A browser with its own empty IndexedDB, as a person's device has until the app first writes to it. */
function newDevice(): void { Reflect.set(globalThis, "indexedDB", new IDBFactory()); }

const OWN = "https://purss.test";
let n = 0;
function entry(installation: string, accountId: string, over: Partial<Entry> = {}): Entry {
  n++;
  return { kind: "keep", itemId: `itm_${n}`, basketId: "bkt_1", on: true, id: `ent_${n}`, installation, accountId, seq: n, createdAt: "2026-11-03T08:00:00Z", attempts: 0, notBefore: 0, ...over } as Entry;
}
const ids = (entries: readonly Entry[]) => entries.map((e) => e.id).sort();

test("on a real IndexedDB an account's changes load for that account on that installation only, whatever else the device holds", async () => {
  newDevice();
  const store = new IndexedDbStore();
  const mine = [entry(OWN, "acc_1"), entry(OWN, "acc_1")];
  const other = entry(OWN, "acc_2");
  const elsewhere = entry("https://other.example", "acc_1");
  for (const e of [...mine, other, elsewhere]) await store.put(e);
  assert.deepEqual(ids(await store.load(scopeOf(OWN, "acc_1"))), ids(mine), "not the other account's, and not the same account's on another installation");
  assert.deepEqual(await store.load(scopeOf(OWN, "acc_2")), [other], "an entry comes back as it was put, without the filing mark");
  assert.deepEqual(await store.load(scopeOf("https://other.example", "acc_1")), [elsewhere]);
  assert.deepEqual(await store.load(scopeOf(OWN, "acc_3")), []);
  assert.equal(await store.count(), 4, "the count is of every scope");
});

test("on a real IndexedDB a change is kept across a reload, replaced when put again, and gone when removed", async () => {
  newDevice();
  const first = new IndexedDbStore();
  const e = entry(OWN, "acc_1");
  await first.put(e);
  const reloaded = new IndexedDbStore(); // a new page over the same database
  assert.deepEqual(await reloaded.load(scopeOf(OWN, "acc_1")), [e]);
  await reloaded.put({ ...e, attempts: 2, notBefore: 99, tried: true });
  assert.deepEqual(await reloaded.load(scopeOf(OWN, "acc_1")), [{ ...e, attempts: 2, notBefore: 99, tried: true }], "put again replaces it");
  assert.equal(await reloaded.count(), 1);
  await reloaded.remove(e.id);
  assert.deepEqual(await first.load(scopeOf(OWN, "acc_1")), []);
  assert.equal(await first.count(), 0);
});

test("on a real IndexedDB removing one change leaves the others, and clearing removes every account's", async () => {
  newDevice();
  const store = new IndexedDbStore();
  const a = entry(OWN, "acc_1");
  const b = entry(OWN, "acc_2");
  const c = entry("https://other.example", "acc_1");
  for (const e of [a, b, c]) await store.put(e);
  await store.remove(a.id);
  assert.deepEqual(await store.load(scopeOf(OWN, "acc_1")), []);
  assert.deepEqual(await store.load(scopeOf(OWN, "acc_2")), [b], "another account's change is not touched");
  await store.clearAll();
  assert.equal(await store.count(), 0, "forgetting the device removes every account's and installation's");
  assert.deepEqual(await store.load(scopeOf("https://other.example", "acc_1")), []);
});

test("a browser with IndexedDB keeps changes in it, through the store the page opens", async () => {
  newDevice();
  const page = openStore();
  const e = entry(OWN, "acc_1");
  await page.put(e);
  assert.deepEqual(await new IndexedDbStore().load(scopeOf(OWN, "acc_1")), [e], "it is on the device, not only in this page's memory");
  await page.clearAll();
  assert.equal(await new IndexedDbStore().count(), 0);
});
