import assert from "node:assert/strict";
import { test } from "node:test";
import { server } from "@purss/translations/server";
import { generateOpml, parseOpml, OPML_MAX_OUTLINES } from "./opml.ts";

const copy = server.sources.connectors;

const SUBS = [
  { title: "Maya & Co. <Notes>", feedUrl: "https://maya.example/feed.xml", siteUrl: "https://maya.example/", folder: "Gardens" },
  { title: "Journal \"of\" Things", feedUrl: "https://journal.example/rss", siteUrl: null, folder: "Gardens" },
  { title: "Loose feed", feedUrl: "http://loose.example/atom", folder: null },
  { title: "Members only", feedUrl: "https://members.example/feed?token=abcdef123456789", folder: "Private" },
  { title: "Marked private", feedUrl: "https://ok.example/feed", private: true },
  { title: "Broken", feedUrl: "javascript:alert(1)" },
  { title: "Credentials", feedUrl: "https://user:pw@example.com/feed" },
];

test("OPML export writes validated fields only and leaves out private and credential-bearing sources", () => {
  const out = generateOpml(SUBS, { title: "My feeds", now: new Date("2026-11-03T12:00:00Z") });
  assert.equal(out.included, 3);
  assert.deepEqual(out.omitted, [
    { title: "Members only", reason: "private" },
    { title: "Marked private", reason: "private" },
    { title: "Broken", reason: "invalid" },
    { title: "Credentials", reason: "invalid" },
  ]);
  assert.match(out.xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<opml version="2.0">/);
  assert.match(out.xml, /<title>My feeds<\/title>/);
  assert.match(out.xml, /text="Maya &amp; Co\. &lt;Notes&gt;"/);
  assert.match(out.xml, /text="Journal &quot;of&quot; Things"/);
  assert.doesNotMatch(out.xml, /token=|abcdef123|user:pw|javascript:|members\.example|ok\.example/);
});

test("OPML export leaves out the feed of a private Ghost site, which anyone with its address can read", () => {
  const out = generateOpml([
    { title: "Open blog", feedUrl: "https://blog.example.com/rss/" },
    { title: "Private Ghost", feedUrl: "https://blog.example.com/0123456789abcdef0123456789abcd/rss/" },
    { title: "Private Ghost tag", feedUrl: "https://news.example.org/tag/news/0123456789abcdef0123456789abcd/rss/" },
    { title: "Pinboard private", feedUrl: "https://feeds.pinboard.in/rss/secret:6493a84f72d86e7de130/u:someone/private/" },
  ]);
  assert.equal(out.included, 1);
  assert.deepEqual(out.omitted.map((o) => o.title), ["Private Ghost", "Private Ghost tag", "Pinboard private"]);
  assert.doesNotMatch(out.xml, /0123456789abcdef|secret:/);
});

test("OPML round trip: export then import returns the same subscriptions and folders", () => {
  const out = generateOpml(SUBS.slice(0, 3));
  const parsed = parseOpml(out.xml);
  assert.ok(parsed.ok);
  assert.equal(parsed.title, copy.opml.title);
  assert.deepEqual(
    parsed.outlines.map((o) => [o.title, o.feedUrl, o.siteUrl, o.folder]),
    [
      ["Maya & Co. <Notes>", "https://maya.example/feed.xml", "https://maya.example/", "Gardens"],
      ['Journal "of" Things', "https://journal.example/rss", null, "Gardens"],
      ["Loose feed", "http://loose.example/atom", null, null],
    ],
  );
  assert.deepEqual(parsed.skipped, []);
});

test("OPML import: nested folders, alternative attributes, bad entries and duplicates are reported, not trusted", () => {
  const xml = `<?xml version="1.0"?><opml version="1.0"><head><title>Export from elsewhere</title></head><body>
    <outline text="Tech"><outline text="Deep"><outline type="rss" text="Nested" xmlUrl="https://nested.example/feed"/></outline></outline>
    <outline type="rss" title="Uses url attr" url="https://urlattr.example/rss"/>
    <outline text="No url folder only"/>
    <outline type="rss" text="Dup" xmlUrl="https://nested.example/feed"/>
    <outline type="rss" text="Localhost" xmlUrl="http://localhost:8080/feed"/>
    <outline type="rss" text="Private IP"  xmlUrl="http://127.0.0.1/feed"/>
    <outline type="rss" text="Login" xmlUrl="https://user:pw@login.example/feed"/>
    <outline type="rss" text="Script" xmlUrl="javascript:alert(1)"/>
    <outline type="rss" text="Secret" xmlUrl="https://secret.example/feed?token=abcdef123456789"/>
    <outline type="rss" text="Entities" xmlUrl="https://e.example/feed?a=1&amp;b=2" htmlUrl="https://e.example/"/>
  </body></opml>`;
  const r = parseOpml(xml);
  assert.ok(r.ok);
  assert.equal(r.title, "Export from elsewhere");
  assert.deepEqual(
    r.outlines.map((o) => [o.title, o.feedUrl, o.folder, o.looksPrivate]),
    [
      ["Nested", "https://nested.example/feed", "Tech / Deep", false],
      ["Uses url attr", "https://urlattr.example/rss", null, false],
      ["Secret", "https://secret.example/feed?token=abcdef123456789", null, true],
      ["Entities", "https://e.example/feed?a=1&b=2", null, false],
    ],
  );
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.reason, s.count]));
  assert.deepEqual(reasons, { duplicate: 1, "internal-address": 2, "has-login": 1, "not-a-web-address": 1 });
  assert.equal(r.truncated, false);
});

test("OPML import is bounded and robust", () => {
  const many = Array.from({ length: OPML_MAX_OUTLINES + 50 }, (_, i) => `<outline type="rss" text="f${i}" xmlUrl="https://f${i}.example/feed"/>`).join("");
  const r = parseOpml(`<opml><body>${many}</body></opml>`);
  assert.ok(r.ok);
  assert.equal(r.outlines.length, OPML_MAX_OUTLINES);
  assert.equal(r.truncated, true);
  const big = parseOpml("x".repeat(3 * 1024 * 1024));
  assert.ok(!big.ok);
  assert.equal(big.reason, "toolarge");
  for (const bad of ["", "   ", "<rss><channel/></rss>", "not xml at all", "<opml></opml>", "<opml><body></body></opml>"]) {
    const x = parseOpml(bad);
    assert.ok(!x.ok, bad);
  }
  const deep = parseOpml(`<opml><body>${"<outline text='x'>".repeat(5000)}</body></opml>`);
  assert.ok(!deep.ok);
  const lol = parseOpml(`<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lollollollollollollollollollol">]><opml><body><outline type="rss" text="&lol;&lol;&lol;" xmlUrl="https://x.example/f"/></body></opml>`);
  assert.ok(lol.ok);
  assert.ok(lol.outlines[0]!.title.length < 30, "DTD entities are not expanded");
  const withBytes = parseOpml(Buffer.from(`<opml><body><outline text="Café" xmlUrl="https://c.example/f"/></body></opml>`));
  assert.ok(withBytes.ok);
  assert.equal(withBytes.outlines[0]!.title, "Café");
});
