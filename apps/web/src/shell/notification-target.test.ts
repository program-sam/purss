import assert from "node:assert/strict";
import { test } from "node:test";
import { app } from "@purss/translations/app";
import { alertText, notificationAction } from "./notification-target.ts";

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

test("an alert for something sent says who and what only with previews on, and otherwise only that something was sent", () => {
  const sent = { kind: "sent", title: "Ann sent you an article", body: "Tidal flats and sediment" } as const;
  assert.deepEqual(alertText(sent, true), { title: "Ann sent you an article", body: "Tidal flats and sediment" });
  assert.deepEqual(alertText(sent, false), { title: app.send.alert.anonymous, body: undefined }, "no name, no type, no title");
  const other = { kind: "arrivals", title: "New in Reading", body: "3 new" } as const;
  assert.deepEqual(alertText(other, false), { title: "New in Reading", body: undefined }, "any other alert is as it was");
  assert.deepEqual(alertText(other, true), { title: "New in Reading", body: "3 new" });
});

test("a notice that several sources stopped working opens Home, where they are listed; one that names a source still goes to that source", () => {
  assert.deepEqual(notificationAction(note({ kind: "source" }), has), { place: { t: "home" } }, "from an alert as from the bell");
  assert.deepEqual(notificationAction(note({ kind: "source", sourceId: "src_1" }), has), { place: { t: "s", id: "src_1" } });
  assert.equal(notificationAction(note({ kind: "source", sourceId: "src_9" }), has), null, "one source that is gone: nothing");
});
