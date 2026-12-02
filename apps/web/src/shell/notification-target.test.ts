import assert from "node:assert/strict";
import { test } from "node:test";
import { notificationAction } from "./notification-target.ts";

const has = (id: string) => id === "src_1";
const note = (over: Record<string, unknown>) => ({ kind: "arrivals", cardId: undefined, itemId: null, sourceId: null, ...over }) as Parameters<typeof notificationAction>[0];

test("a notification that something was sent opens its card, from an alert as from the bell", () => {
  assert.deepEqual(notificationAction(note({ kind: "sent", cardId: "crd_1" }), has), { card: "crd_1" });
  assert.deepEqual(notificationAction(note({ kind: "sent", cardId: "crd_1", sourceId: "src_1", itemId: "itm_1" }), has), { card: "crd_1" }, "never somewhere else instead");
  assert.equal(notificationAction(note({ kind: "sent" }), has), null, "a card that is gone has nowhere to go");
});

test("any other notification goes to its source and item, as before, and only to a source that is still followed", () => {
  assert.deepEqual(notificationAction(note({ sourceId: "src_1", itemId: "itm_1" }), has), { place: { t: "s", id: "src_1" }, search: { item: "itm_1" } });
  assert.deepEqual(notificationAction(note({ sourceId: "src_1" }), has), { place: { t: "s", id: "src_1" } });
  assert.equal(notificationAction(note({ sourceId: "src_9", itemId: "itm_1" }), has), null, "a source that is gone: nothing");
  assert.equal(notificationAction(note({}), has), null);
});
