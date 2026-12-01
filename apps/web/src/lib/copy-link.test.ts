import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { copyLinkEntries, copyableOriginal } from "./copy-link.ts";

const t = app.lib.copyLink;

function run() {
  const copied: [string, string][] = [];
  let shared = 0;
  const entries = copyLinkEntries({ purssLink: "https://work.example/app/?item=itm_1", copy: (text, message) => copied.push([text, message]), share: () => { shared++; } });
  for (const e of entries) if (e.type === undefined || e.type === "item") e.onSelect();
  return { labels: entries.map((e) => ("label" in e ? e.label : "")), copied, shared };
}
const original = (url: string | null, media: ItemDTO["media"] = null, linkIsMedia?: boolean) => copyableOriginal({ url, media, ...(linkIsMedia === undefined ? {} : { linkIsMedia }) });

test("an item's menu offers Share… and, separately, the PURSS link", () => {
  const r = run();
  assert.deepEqual(r.labels, [app.send.share.menu, t.private]);
  assert.equal(r.shared, 1, "Share… opens the chooser");
  assert.deepEqual(r.copied, [["https://work.example/app/?item=itm_1", t.privateCopied]], "only the PURSS link is copied straight from the menu");
});

test("Copy link in Share copies the original address", () => {
  assert.equal(original("https://example.org/post?utm=x"), "https://example.org/post?utm=x");
});

test("an item with no original address has nothing to copy", () => {
  assert.equal(original(null), null);
  assert.equal(original("javascript:alert(1)"), null, "an address that is not http(s) is not copied");
});

test("an episode whose link is its audio file has no original page to copy", () => {
  const file = "https://traffic.megaphone.fm/GLT2156782927.mp3";
  assert.equal(original(file, { url: file, kind: "audio", type: "audio/mpeg", length: null }), null);
  assert.equal(original("https://shows.acast.com/offmenu/episodes/sara-cox", { url: "https://sphinx.acast.com/x.mp3", kind: "audio", type: "audio/mpeg", length: null }),
    "https://shows.acast.com/offmenu/episodes/sara-cox", "an episode with a page copies the page");
});

test("a private source's file link, which the server says is its file, is never offered as the original", () => {
  // No `media` and no extension: only the server, which has the enclosures, can tell this address is the file, and it carries a token.
  const file = "https://cdn.example.org/play?id=7&token=s3cr3t";
  assert.equal(original(file, null, true), null, "the file's address is not copied");
  assert.equal(original("https://example.org/post", null, false), "https://example.org/post");
});
