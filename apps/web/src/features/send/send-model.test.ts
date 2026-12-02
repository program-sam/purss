import test from "node:test";
import assert from "node:assert/strict";
import type { SendCardContent, SendStatusDTO, SendabilityDTO } from "@purss/domain";
import { copyRow, highlightedRow, moveHighlight, stepActive, withoutBlock, withoutPerson, cardAction, cardOpens, pageActions, charactersLeft, copyableLink, looksLikeAddress, settingsParts, newRequestId, pinnedFirst, requestIdFor, sendFingerprint, sendOffer, suggestionsFor } from "./send-model.ts";

const ok: SendStatusDTO = { available: true, unavailable: null, replyTo: "sam@example.org", senderName: "Sam", remember: true };
const sendable: SendabilityDTO = { sendable: true, blocked: null, card: null };

test("Send is offered only when everything allows it, and otherwise says the first reason", () => {
  const base = { online: true, status: ok, sendability: sendable, failed: false };
  assert.deepEqual(sendOffer(base), { state: "ready" });
  assert.deepEqual(sendOffer({ ...base, online: false }), { state: "why", why: "offline" }, "offline comes first and nothing is kept to send later");
  assert.deepEqual(sendOffer({ ...base, failed: true }), { state: "failed" });
  assert.deepEqual(sendOffer({ ...base, status: undefined }), { state: "loading" });
  assert.deepEqual(sendOffer({ ...base, sendability: undefined }), { state: "loading" });
  for (const [unavailable, why] of [["off", "off"], ["no_mail", "noMail"], ["hold", "hold"], ["unconfirmed", "unconfirmed"], ["paused", "paused"]] as const) {
    assert.deepEqual(sendOffer({ ...base, status: { ...ok, available: false, unavailable } }), { state: "why", why }, unavailable);
  }
  for (const [blocked, why] of [["private", "private"], ["no_public_link", "noPublicLink"], ["gone", "gone"]] as const) {
    assert.deepEqual(sendOffer({ ...base, sendability: { sendable: false, blocked, card: null } }), { state: "why", why }, blocked);
  }
  assert.deepEqual(sendOffer({ ...base, status: { ...ok, available: false, unavailable: "unconfirmed" }, sendability: { sendable: false, blocked: "private", card: null } }), { state: "why", why: "unconfirmed" }, "the person's own part comes before the thing's");
});

test("an item or a source always has a Copy row, unavailable when there is no address; a basket or collection only once it is published", () => {
  assert.deepEqual(copyRow({ own: true, ownUrl: "https://example.org/a", pageUrl: undefined, live: false }), { kind: "original", url: "https://example.org/a" });
  for (const none of [null, undefined, "", "bridge:abc", "javascript:alert(1)"]) assert.deepEqual(copyRow({ own: true, ownUrl: none, pageUrl: undefined, live: false }), { kind: "original", url: null }, `an episode with no page of its own (${String(none)}) keeps the row, with nothing to copy`);
  assert.deepEqual(copyRow({ own: false, ownUrl: undefined, pageUrl: "https://purss.example/p/x", live: true }), { kind: "published", url: "https://purss.example/p/x" });
  assert.equal(copyRow({ own: false, ownUrl: undefined, pageUrl: "https://purss.example/p/x", live: false }), null, "a page that isn't live has nothing to copy");
  assert.equal(copyRow({ own: false, ownUrl: undefined, pageUrl: null, live: true }), null);
});

test("Copy link offers web addresses only", () => {
  assert.equal(copyableLink("https://example.org/a?b=1"), "https://example.org/a?b=1");
  assert.equal(copyableLink("http://example.org"), "http://example.org/");
  for (const bad of [null, undefined, "", "javascript:alert(1)", "bridge:abc", "mailto:a@b.c", "not a link"]) assert.equal(copyableLink(bad), null, String(bad));
});

test("a request id has the server's shape, is new each time, and is kept for the same request only", () => {
  const a = newRequestId();
  assert.match(a, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(a, newRequestId());
  const fp = sendFingerprint({ kind: "item", targetId: "itm_1", address: " Ann@Example.org ", note: " hi " });
  assert.equal(fp, sendFingerprint({ kind: "item", targetId: "itm_1", address: "ann@example.org", note: "hi" }), "case and outer spaces are not a change");
  let n = 0;
  const make = () => `id${++n}`;
  const first = requestIdFor(null, fp, make);
  assert.equal(requestIdFor(first, fp, make).id, first.id, "a double tap or a retry is the same send");
  const changed = requestIdFor(first, sendFingerprint({ kind: "item", targetId: "itm_1", address: "ann@example.org", note: "hello" }), make);
  assert.notEqual(changed.id, first.id, "a changed note is another send");
  assert.notEqual(requestIdFor(first, sendFingerprint({ kind: "source", targetId: "itm_1", address: "ann@example.org", note: "hi" }), make).id, first.id);
});

test("only one email address in shape opens Send", () => {
  for (const good of ["ann@example.org", " ann@example.org ", "ann+news@mail.example.co.uk", "a.b-c@x.io"]) assert.equal(looksLikeAddress(good), true, good);
  for (const bad of ["", "ann", "ann@", "@example.org", "ann@example", "ann@@example.org", "a b@example.org", "ann@example.org, bob@example.org", "ann@example.org;bob@example.org", "Ann <ann@example.org>", "ann@exa..mple.org", "ann@example.o", `${"a".repeat(65)}@example.org`]) {
    assert.equal(looksLikeAddress(bad), false, bad);
  }
});

test("suggestions fit what is typed, start-matches first, and never offer back what was typed in full", () => {
  const people = ["bob@example.org", "ann@work.example", "joann@example.org", "carl@elsewhere.test"].map((address, i) => ({ id: `spl_${i}`, address, lastSentAt: "2026-01-01T00:00:00.000Z" }));
  assert.deepEqual(suggestionsFor(people, "ann").map((p) => p.address), ["ann@work.example", "joann@example.org"]);
  assert.deepEqual(suggestionsFor(people, "ANN@WORK").map((p) => p.address), ["ann@work.example"], "case does not matter");
  assert.deepEqual(suggestionsFor(people, "ann@work.example"), [], "the whole address typed needs no suggestion");
  assert.deepEqual(suggestionsFor(people, ""), [], "nothing typed offers nothing: no list on focus");
  assert.deepEqual(suggestionsFor(people, "   "), []);
  assert.equal(suggestionsFor(people, "e", 2).length, 2);
  assert.deepEqual(suggestionsFor(people, "zzz"), []);
});

test("the arrow keys move the highlight through the suggestions and wrap", () => {
  assert.equal(stepActive(-1, 3, 1), 0, "Down from nothing is the first");
  assert.equal(stepActive(-1, 3, -1), 2, "Up from nothing is the last");
  assert.equal(stepActive(0, 3, 1), 1);
  assert.equal(stepActive(2, 3, 1), 0, "past the last is the first");
  assert.equal(stepActive(0, 3, -1), 2, "before the first is the last");
  assert.equal(stepActive(5, 3, 1), 0, "a highlight that is no longer there starts over");
  assert.equal(stepActive(0, 0, 1), -1, "nothing to move through");
});

test("the arrow keys move a highlight over the addresses and their remove buttons", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(moveHighlight(rows, null, "ArrowDown"), { id: "a", cell: 0 });
  assert.deepEqual(moveHighlight(rows, null, "ArrowUp"), { id: "c", cell: 0 });
  assert.deepEqual(moveHighlight(rows, { id: "a", cell: 0 }, "ArrowRight"), { id: "a", cell: 1 }, "Right reaches the remove button");
  assert.deepEqual(moveHighlight(rows, { id: "a", cell: 1 }, "ArrowRight"), { id: "a", cell: 1 }, "and stops there");
  assert.deepEqual(moveHighlight(rows, { id: "b", cell: 1 }, "ArrowLeft"), { id: "b", cell: 0 });
  assert.deepEqual(moveHighlight(rows, { id: "b", cell: 0 }, "ArrowLeft"), { id: "b", cell: 0 });
  assert.deepEqual(moveHighlight(rows, { id: "b", cell: 1 }, "ArrowDown"), { id: "c", cell: 0 }, "another row starts at its address");
  assert.deepEqual(moveHighlight(rows, { id: "c", cell: 0 }, "ArrowDown"), { id: "a", cell: 0 }, "and wraps");
  assert.equal(moveHighlight(rows, null, "ArrowRight"), null, "with nothing highlighted the caret moves as usual");
  assert.equal(moveHighlight([], null, "ArrowDown"), null);
  assert.equal(moveHighlight(rows, { id: "gone", cell: 1 }, "ArrowRight"), null, "an address that is gone leaves nothing highlighted");
  assert.deepEqual(moveHighlight(rows, { id: "gone", cell: 1 }, "ArrowDown"), { id: "a", cell: 0 }, "and Down starts again from the top");
});

test("the highlight stays on its address when the list changes under it, and is gone with the address", () => {
  const before = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const on = { id: "b", cell: 0 as const };
  assert.equal(highlightedRow(before, on), 1);
  // A refetch drops the row above: the highlight is still on b, now the first row, and Down goes to c (it would have been the list's end, from index 1, had it followed the place).
  const after = [{ id: "b" }, { id: "c" }];
  assert.equal(highlightedRow(after, on), 0, "still b");
  assert.deepEqual(moveHighlight(after, on, "ArrowDown"), { id: "c", cell: 0 });
  assert.equal(highlightedRow([{ id: "a" }, { id: "c" }], on), -1, "b itself is gone: nothing is highlighted, so Enter or Shift+Delete can't act on a neighbour");
  assert.equal(highlightedRow(before, null), -1);
});

test("what the lists show at once when one is removed, before they are asked for again", () => {
  const data = { remember: true, people: [{ id: "p1", address: "a@x.test", lastSentAt: "t" }, { id: "p2", address: "b@x.test", lastSentAt: "t" }] };
  assert.deepEqual(withoutPerson(data, "p1")!.people.map((p) => p.id), ["p2"]);
  assert.equal(withoutPerson(data, "p1")!.remember, true);
  assert.deepEqual(withoutPerson(data, null)!.people, []);
  assert.equal(withoutPerson(undefined, "p1"), undefined, "nothing cached, nothing to change");
  assert.deepEqual(data.people.length, 2, "the cached answer itself is not changed");
  assert.deepEqual(withoutBlock([{ id: "b1", senderName: "A", senderAddress: "a@x.test", createdAt: "t" }, { id: "b2", senderName: "B", senderAddress: "b@x.test", createdAt: "t" }], "b1")!.map((b) => b.id), ["b2"]);
});

test("the note says how many characters are left only in its last twenty", () => {
  assert.equal(charactersLeft(10, 280), null);
  assert.equal(charactersLeft(240, 280), null);
  assert.equal(charactersLeft(259, 280), null);
  assert.equal(charactersLeft(260, 280), 20);
  assert.equal(charactersLeft(279, 280), 1);
  assert.equal(charactersLeft(280, 280), 0);
  assert.equal(charactersLeft(300, 280), 0);
});

const card = (over: Partial<SendCardContent>): SendCardContent => ({ kind: "item", title: "A title", summary: null, itemKind: "article", url: "https://example.org/a", host: "example.org", source: null, followAddress: null, publishedAt: null, ...over });

test("a card offers Keep for an item and Follow for a source, and only what it has an address for", () => {
  assert.equal(cardAction(card({})), "keep");
  assert.equal(cardAction(card({ kind: "source", url: "https://example.org", followAddress: "https://example.org/feed.xml" })), "follow");
  assert.equal(cardAction(card({ kind: "source", url: "https://example.org", followAddress: null })), null, "a source with no feed has nothing to follow");
  assert.equal(cardAction(card({ url: null })), null);
});

test("what a card's buttons open is the ordinary dialog, made from the card in memory, however long its address is", () => {
  assert.deepEqual(cardOpens(card({}), "main"), { kind: "keep-page", url: "https://example.org/a", title: "A title" });
  assert.deepEqual(cardOpens(card({ kind: "source", followAddress: "https://example.org/feed.xml" }), "main"), { kind: "add-source", url: "https://example.org/feed.xml", entry: "shared-link", lookup: true });
  const long = `https://example.org/${"é".repeat(2000)}`;
  assert.deepEqual(cardOpens(card({ url: long, title: "T".repeat(500) }), "main"), { kind: "keep-page", url: long, title: "T".repeat(300) }, "a long address is not dropped: nothing is made into an address of this page");
  const encoded = `https://example.org/${"%C3%A9".repeat(400)}`;
  assert.deepEqual(cardOpens(card({ url: encoded }), "main"), { kind: "keep-page", url: encoded, title: "A title" }, "an address that the old return path in a sign-in link could not carry (400 accented letters) still opens Keep");
  assert.deepEqual(cardOpens(card({ followAddress: "https://example.org/feed.xml" }), "source"), { kind: "add-source", url: "https://example.org/feed.xml", entry: "shared-link", lookup: true }, "an item's source name follows its source");
  assert.equal(cardOpens(card({}), "source"), null, "an item whose source can't be followed has nothing to open from it");
  assert.equal(cardOpens(card({ url: null }), "main"), null);
  assert.equal(cardOpens(card({ kind: "source", followAddress: null }), "main"), null);
});

test("the bell puts the cards that wait first and keeps each group's order", () => {
  const list = [{ id: "a", pinned: false }, { id: "b", pinned: true }, { id: "c", pinned: undefined }, { id: "d", pinned: true }];
  const { pinned, rest } = pinnedFirst(list);
  assert.deepEqual(pinned.map((n) => n.id), ["b", "d"]);
  assert.deepEqual(rest.map((n) => n.id), ["a", "c"]);
});

test("Settings keeps the way to forget an address and to unblock a sender when this PURSS has no Send, and leaves out what only Send needs", () => {
  const off = { unavailable: "off", remember: true } as const;
  assert.deepEqual(settingsParts({ ...off, people: 2, blocks: 1 }), { toggles: false, addresses: true, blocked: true }, "Send is off: the lists stay, the switches go");
  assert.deepEqual(settingsParts({ unavailable: "no_mail", remember: false, people: 3, blocks: 0 }), { toggles: false, addresses: true, blocked: false }, "mail isn't set up: addresses already remembered can still be forgotten, even with remembering off");
  assert.deepEqual(settingsParts({ ...off, people: 0, blocks: 0 }), { toggles: false, addresses: false, blocked: false }, "nothing to manage and no Send: nothing shows");
  for (const unavailable of [null, "hold", "unconfirmed", "paused"] as const) {
    assert.deepEqual(settingsParts({ unavailable, remember: true, people: 0, blocks: 0 }), { toggles: true, addresses: true, blocked: true }, `${unavailable}: everything shows`);
  }
  assert.deepEqual(settingsParts({ unavailable: null, remember: false, people: 0, blocks: 0 }), { toggles: true, addresses: false, blocked: true }, "remembering off: no list of addresses");
  assert.deepEqual(settingsParts({ unavailable: undefined, remember: true, people: 1, blocks: 0 }), { toggles: true, addresses: true, blocked: true }, "unknown yet counts as available");
});

test("the page a link opens always offers what the card allows: Keep or Follow, and following an item's source, signed in as a dialog and signed out as plain sign-in", () => {
  const item = card({ followAddress: "https://example.org/feed.xml" });
  assert.deepEqual(pageActions(item, true), { main: { action: "keep", how: "dialog" }, source: "dialog" });
  assert.deepEqual(pageActions(item, false), { main: { action: "keep", how: "sign-in" }, source: "sign-in" }, "signed out it keeps its second action: following the source, through sign-in");
  assert.deepEqual(pageActions(card({}), false), { main: { action: "keep", how: "sign-in" }, source: null }, "an item whose source can't be followed has no second action");
  assert.deepEqual(pageActions(card({ kind: "source", followAddress: "https://example.org/feed.xml" }), false), { main: { action: "follow", how: "sign-in" }, source: null }, "a source's one action is Follow");
  assert.deepEqual(pageActions(card({ url: null }), true), { main: null, source: null }, "nothing to open");
});
