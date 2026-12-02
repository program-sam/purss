import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import type { OutboxEntry } from "./outbox.ts";

/** A browser with its own empty IndexedDB. */
function newDevice(): void { Reflect.set(globalThis, "indexedDB", new IDBFactory()); }

type DeviceOutbox = typeof import("./outbox-store.ts").outbox;
let pages = 0;
/** The app opened on this device: a fresh load of the module, so a fresh outbox, over whatever the device's database already holds. */
async function openPage(): Promise<DeviceOutbox> {
  const page = (await import(new URL(`./outbox-store.ts?page=${++pages}`, import.meta.url).href)) as typeof import("./outbox-store.ts");
  return page.outbox;
}

/** What the device itself holds, read straight from its database. */
async function onDisk(): Promise<OutboxEntry[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("purss-annotations", 1);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<OutboxEntry[]>((resolve, reject) => {
      const all = db.transaction("outbox", "readonly").objectStore("outbox").getAll();
      all.onsuccess = () => resolve(all.result as OutboxEntry[]);
      all.onerror = () => reject(all.error);
    });
  } finally { db.close(); }
}

const note = (accountId: string, annotationId: string, body: string, at = "2026-11-01T10:00:00.000Z") =>
  ({ accountId, itemId: "itm_1", annotationId, at, op: "put" as const, body: { kind: "note" as const, body, updatedAt: at } });
const held = (entries: readonly OutboxEntry[]) => entries.map((e) => `${e.accountId}:${e.annotationId}`).sort();

test("highlights and notes written offline are on the device, found again by the next page, and replaced by a newer change to the same one", async () => {
  newDevice();
  const first = await openPage();
  await first.record(note("acc_a", "ann_1", "first thought"));
  await first.record(note("acc_a", "ann_2", "another"));
  await first.record(note("acc_a", "ann_1", "second thought", "2026-11-01T10:05:00.000Z"));
  assert.deepEqual(held(await onDisk()), ["acc_a:ann_1", "acc_a:ann_2"], "one entry for each annotation");

  const reloaded = await openPage();
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot().map((e) => (e.op === "put" ? e.body.body : null)), ["another", "second thought"], "in the order they were last written");
});

test("changing account deletes the other accounts' changes from the device, and signing out deletes them all", async () => {
  newDevice();
  const page = await openPage();
  await page.record(note("acc_a", "ann_1", "mine"));
  await page.record(note("acc_b", "ann_2", "theirs"));
  await page.clearExcept("acc_b");
  assert.deepEqual(held(await onDisk()), ["acc_b:ann_2"], "acc_a's change is gone from the device and the signed-in account's is still there");
  assert.equal(await (await openPage()).count(), 1, "and the next page finds it");
  await page.clearAll();
  assert.deepEqual(await onDisk(), []);
});

test("a change that was sent, or discarded, is removed from the device", async () => {
  newDevice();
  const page = await openPage();
  await page.record(note("acc_a", "ann_1", "sent"));
  await page.record(note("acc_a", "ann_2", "dropped"));
  await page.flush("acc_a", async (e) => (e.annotationId === "ann_1" ? { kind: "done", result: { annotation: null, applied: true } } : { kind: "later" }), () => undefined);
  assert.deepEqual(held(await onDisk()), ["acc_a:ann_2"], "the sent one is gone, the one still waiting stays");
  await page.discard(page.snapshot()[0]!.seq!);
  assert.deepEqual(await onDisk(), []);
});
