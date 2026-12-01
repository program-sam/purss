import test from "node:test";
import assert from "node:assert/strict";
import type { SendCardContent, SendStatusDTO, SendabilityDTO } from "@purss/domain";
import { stepActive, cardAction, cardDeepLink, captureFragment, charactersLeft, copyableLink, deepLinkPath, looksLikeAddress, newRequestId, pinnedFirst, requestIdFor, sendFingerprint, sendOffer, suggestionsFor, tokenFromHash } from "./send-model.ts";

const ok: SendStatusDTO = { available: true, unavailable: null, replyTo: "sam@example.org", senderName: "Sam", remember: true };
const sendable: SendabilityDTO = { sendable: true, blocked: null, card: null };

test("Send is offered only when everything allows it, and otherwise says the first reason", () => {
  const base = { online: true, status: ok, sendability: sendable, failed: false };
  assert.deepEqual(sendOffer(base), { state: "ready" });
  assert.deepEqual(sendOffer({ ...base, online: false }), { state: "why", why: "offline" }, "offline comes first and nothing is kept to send later");
  assert.deepEqual(sendOffer({ ...base, failed: true }), { state: "failed" });
  assert.deepEqual(sendOffer({ ...base, status: undefined }), { state: "loading" });
  assert.deepEqual(sendOffer({ ...base, sendability: undefined }), { state: "loading" });
  assert.deepEqual(sendOffer({ ...base, sendability: null }), { state: "why", why: "notPublished" }, "a basket that isn't published has nothing to send yet");
  for (const [unavailable, why] of [["off", "off"], ["no_mail", "noMail"], ["hold", "hold"], ["unconfirmed", "unconfirmed"], ["paused", "paused"]] as const) {
    assert.deepEqual(sendOffer({ ...base, status: { ...ok, available: false, unavailable } }), { state: "why", why }, unavailable);
  }
  for (const [blocked, why] of [["private", "private"], ["no_public_link", "noPublicLink"], ["not_published", "notPublished"], ["gone", "gone"]] as const) {
    assert.deepEqual(sendOffer({ ...base, sendability: { sendable: false, blocked, card: null } }), { state: "why", why }, blocked);
  }
  assert.deepEqual(sendOffer({ ...base, status: { ...ok, available: false, unavailable: "unconfirmed" }, sendability: { sendable: false, blocked: "private", card: null } }), { state: "why", why: "unconfirmed" }, "the person's own part comes before the thing's");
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
  assert.deepEqual(suggestionsFor(people, "").map((p) => p.address), people.map((p) => p.address), "nothing typed lists the newest");
  assert.equal(suggestionsFor(people, "", 2).length, 2);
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

test("the note says how many characters are left only near its end", () => {
  assert.equal(charactersLeft(10, 280), null);
  assert.equal(charactersLeft(240, 280), 40);
  assert.equal(charactersLeft(279, 280), 1);
  assert.equal(charactersLeft(280, 280), 0);
  assert.equal(charactersLeft(300, 280), 0);
});

const card = (over: Partial<SendCardContent>): SendCardContent => ({ kind: "item", title: "A title", summary: null, itemKind: "article", url: "https://example.org/a", host: "example.org", source: null, followAddress: null, publishedAt: null, curator: null, ...over });

test("a card offers Keep for an item or a page and Follow for a source, and only what it has an address for", () => {
  assert.equal(cardAction(card({})), "keep");
  assert.equal(cardAction(card({ kind: "publication" })), "keep");
  assert.equal(cardAction(card({ kind: "source", url: "https://example.org", followAddress: "https://example.org/feed.xml" })), "follow");
  assert.equal(cardAction(card({ kind: "source", url: "https://example.org", followAddress: null })), null, "a source with no feed has nothing to follow");
  assert.equal(cardAction(card({ url: null })), null);
  assert.deepEqual(cardDeepLink(card({})), { dialog: "keep", url: "https://example.org/a", title: "A title" });
  assert.deepEqual(cardDeepLink(card({ kind: "source", followAddress: "https://example.org/feed.xml" })), { dialog: "add", url: "https://example.org/feed.xml" });
  assert.equal(cardDeepLink(card({ url: null })), null);
});

test("the way back after signing in names the dialog and the address, and nothing of the send", () => {
  assert.equal(deepLinkPath({ dialog: "keep", url: "https://example.org/a?x=1&y=2", title: "A & B" }), "/?dialog=keep&url=https%3A%2F%2Fexample.org%2Fa%3Fx%3D1%26y%3D2&title=A+%26+B");
  assert.equal(deepLinkPath({ dialog: "add", url: "https://example.org/feed.xml" }), "/?dialog=add&url=https%3A%2F%2Fexample.org%2Ffeed.xml");
  assert.equal(deepLinkPath({ dialog: "keep", url: `https://example.org/${"é".repeat(2000)}` }), null, "too long to carry in an address");
});

test("the bell puts the cards that wait first and keeps each group's order", () => {
  const list = [{ id: "a", pinned: false }, { id: "b", pinned: true }, { id: "c", pinned: undefined }, { id: "d", pinned: true }];
  const { pinned, rest } = pinnedFirst(list);
  assert.deepEqual(pinned.map((n) => n.id), ["b", "d"]);
  assert.deepEqual(rest.map((n) => n.id), ["a", "c"]);
});

test("the token is read from the fragment and the whole fragment is removed from the address first", () => {
  const token = "A".repeat(43);
  assert.equal(tokenFromHash(`#${token}`), token);
  assert.equal(tokenFromHash(token), token);
  for (const bad of ["", "#", "#short", `#${token}&x=1`, `#${token}/`, `#${"A".repeat(101)}`, "#a b"]) assert.equal(tokenFromHash(bad), null, bad);

  const replaced: string[] = [];
  const onSent = (p: string) => p === "/app/sent";
  assert.equal(captureFragment({ pathname: "/app/sent", search: "", hash: `#${token}` }, (u) => replaced.push(u), onSent), token);
  assert.deepEqual(replaced, ["/app/sent"], "the address that stays has no fragment");
  replaced.length = 0;
  assert.equal(captureFragment({ pathname: "/app/sent", search: "?a=1", hash: "#nonsense here" }, (u) => replaced.push(u), onSent), null);
  assert.deepEqual(replaced, ["/app/sent?a=1"], "whatever the fragment held, it is gone");
  replaced.length = 0;
  assert.equal(captureFragment({ pathname: "/app/sent", search: "", hash: "" }, (u) => replaced.push(u), onSent), null);
  assert.equal(captureFragment({ pathname: "/app/c/x", search: "", hash: `#${token}` }, (u) => replaced.push(u), onSent), null);
  assert.deepEqual(replaced, [], "no change to any other page's address");
});
