import test from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "htmlparser2";
import { server as copy } from "@purss/translations/server";
import { appUrl } from "@purss/domain";
import { inHtml } from "../translations-testing.ts";
import { makeOwner, makeTestApp } from "../testing.ts";
import { call, seedLibrary, signIn, startTestServer } from "../features-testing.ts";
import { basketDeletePreview, createBasket, createCollection, deleteBasket, deleteCollection } from "../services/collections.ts";
import { keepItem } from "../services/state.ts";
import { putAnnotation } from "../services/annotations.ts";
import { keepLink } from "../services/links.ts";
import { newId } from "@purss/domain";
import type { TestSession } from "../features-testing.ts";
import { extraRouters } from "./index.ts";
import { limitPublicRead, resetPublicReadLimit } from "../services/publications.ts";
import { HttpError } from "../http.ts";
import { MARK } from "../services/publication-style.ts";

const { publications, publicationsRoute, publicPages } = copy.api;

async function boot(env: Record<string, string> = {}) {
  const { app, cleanup } = makeTestApp(env);
  const owner = makeOwner(app, { admin: true });
  const server = await startTestServer(app, extraRouters.api(), extraRouters.pages());
  const session = signIn(app, owner.accountId);
  const api = (method: string, path: string, body?: unknown, s: TestSession | null = session) => call(app, server.base, method, path, s, body === undefined && method !== "GET" ? {} : body);
  const anon = (path: string, headers: Record<string, string> = {}, method = "GET") => call(app, server.base, method, path, null, undefined, { headers });
  return { app, owner, session, server, api, anon, close: async () => { await server.close(); cleanup(); } };
}

/** Find elements by tag name in a parsed XML document. */
function elements(node: any, name: string, out: any[] = []): any[] {
  if (node.type === "tag" && node.name === name) out.push(node);
  for (const c of node.children ?? []) elements(c, name, out);
  return out;
}
const childTags = (node: any, name: string): any[] => (node.children ?? []).filter((c: any) => c.type === "tag" && c.name === name);
const textOf = (node: any): string => (node.children ?? []).map((c: any) => (c.type === "text" ? c.data : textOf(c))).join("");

const ID_SHAPE = /\b(?:itm|shr|wsp|acc|src|bsk|col|ver|cap|obj|ntf|job|usr|ext)_[0-9a-z]{20,}\b/;

type Boot = Awaited<ReturnType<typeof boot>>;

/** Where a hosted installation sends visitors to learn what PURSS is (a self-hosted one has no such place). */
const homeOf = (b: Boot) => b.app.config.mode === "hosted" ? `${b.app.config.publicOrigin}/` : null;

/** What a published page says around its list of items, as the catalogue's template writes it: the markup before the list, and the PURSS bar after it. */
function around(b: Boot, page: Record<string, any>) {
  const home = homeOf(b);
  const [before] = publications.pageBody(inHtml(page.title), inHtml(page.curatorName), page.description ? `<p class="about">${inHtml(page.description)}</p>` : "", inHtml(page.followUrl), inHtml(page.feedUrl), "\u0000").split("\u0000") as [string, string];
  const after = publications.pageFooter(inHtml(page.curatorName), home ? publications.madeWith(inHtml(home), MARK, "PURSS") : "", inHtml(`${page.publicUrl}/report`));
  return { before, after };
}

/** The follow page's body as the catalogue writes it for `feed`, called `name`, and credited to `by` when it is a page published from this installation. */
function followBody(b: Boot, feed: string, name: string, by: string | null) {
  const home = homeOf(b);
  return publicPages.followBody(inHtml(name), by === null ? "" : publicPages.publishedBy(inHtml(by)), "PURSS", inHtml(feed), inHtml(`${appUrl("/")}?dialog=add&url=${encodeURIComponent(feed)}`),
    home ? publicPages.newToProduct("PURSS", inHtml(home)) : "");
}

/** Set up publishing for a basket or collection and publish it through the real review and confirmation. */
async function publishPage(b: Boot, kind: "basket" | "collection", id: string, extra: Record<string, unknown> = {}, s: TestSession | null = b.session) {
  const saved = await b.api("PUT", `/api/publications/for/${kind}/${id}`, { curatorName: "Mara", ...extra }, s);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const preview = (await b.api("GET", `/api/publications/${saved.json.id}/preview`, undefined, s)).json;
  assert.ok(preview.confirmation, `publishable: ${preview.blockers?.join(" ")}`);
  const out = await b.api("POST", `/api/publications/${saved.json.id}/publish`, { confirmToken: preview.confirmation.token }, s);
  assert.equal(out.status, 200);
  return { ...out.json, preview } as Record<string, any>;
}

/** Send the public report form the way a browser does. */
async function report(b: Boot, slug: string, fields: Record<string, string>, address = "198.51.100.7", extra: Record<string, string> = {}) {
  const res = await fetch(`${b.server.base}/p/${slug}/report`, {
    method: "POST", body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": address, origin: b.app.config.publicOrigin, ...extra },
  });
  return { status: res.status, text: await res.text(), csp: res.headers.get("content-security-policy") ?? "" };
}

const path = (url: string) => new URL(url).pathname + new URL(url).search;

/** A library whose "Later" basket holds a post with markup in its title, a link saved by hand, a post from a private source and, once more is kept, a third post. */
async function laterBasket(b: Boot) {
  const lib = seedLibrary(b.app, b.owner);
  b.app.db.run("UPDATE accounts SET display_name = 'Real Name real@example.com' WHERE id = ?", b.owner.accountId);
  b.app.db.run("UPDATE items SET title = '<script>alert(1)</script> Second post' WHERE id = ?", lib.itemIds[1]);
  await keepLink(b.app, b.owner, { url: "https://notes.example/my-own-find", basketId: lib.baskets.later, title: "My own find" }, async () => null);
  return lib;
}
const LATER_PAGE = { curatorName: "Sam", description: "Things about <sediment> & silt." };
/** "Later" published by the chosen name, then one more post kept: the page is live, so it shows. */
async function publishedLater(b: Boot) {
  const lib = await laterBasket(b);
  const published = await publishPage(b, "basket", lib.baskets.later, LATER_PAGE);
  keepItem(b.app, b.owner, lib.itemIds[2]!, lib.baskets.later);
  return { lib, published };
}

test("a basket's draft page is invisible, looks like a page that doesn't exist, and takes the name that is chosen, never a default", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = seedLibrary(b.app, b.owner);
  const before = (await b.api("GET", `/api/publications/for/basket/${lib.baskets.later}`)).json;
  assert.deepEqual(before, { publication: null, blocked: null }, "self-hosted: anyone can publish");
  assert.equal((await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { description: "x" })).status, 400, "the name shown is chosen, never defaulted");
  const draft = (await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, LATER_PAGE)).json;
  assert.equal(draft.status, "draft");
  assert.equal(draft.title, "Later", "the page is titled after the basket");
  assert.match(draft.slug, /^later-[a-km-z2-9]{12}$/);
  const drafted = await b.anon(`/p/${draft.slug}`);
  assert.equal(drafted.status, 404);
  assert.equal(drafted.text, (await b.anon("/p/does-not-exist-12345678")).text, "a draft looks exactly like a page that doesn't exist");
});

test("the review shows what becomes public; a settings change after it voids the confirmation, new items in the basket don't", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = await laterBasket(b);
  const draft = (await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { ...LATER_PAGE, curatorName: "Sam Q." })).json;
  const preview = (await b.api("GET", `/api/publications/${draft.id}/preview`)).json;
  assert.deepEqual(preview.blockers, []);
  assert.equal(preview.itemCount, 2, "the kept items, minus the one from a private source");
  assert.ok(preview.warnings.includes(publications.basketShows("Later")));
  assert.ok(preview.warnings.includes(publications.ownLinksPublic(1)), "links saved by hand are pointed out");
  assert.equal(preview.confirmation.statement, publications.statementIntro + publications.statementNotListed);
  assert.ok(!preview.html.includes("Private note") && !preview.html.includes("token="), "private-source items never show");

  await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, LATER_PAGE);
  const stale = await b.api("POST", `/api/publications/${draft.id}/publish`, { confirmToken: preview.confirmation.token });
  assert.equal(stale.json.error.message, publications.settingsChanged);
  const again = (await b.api("GET", `/api/publications/${draft.id}/preview`)).json;
  keepItem(b.app, b.owner, lib.itemIds[2]!, lib.baskets.later);
  const published = await b.api("POST", `/api/publications/${draft.id}/publish`, { confirmToken: again.confirmation.token });
  assert.equal(published.status, 200);
  assert.equal(published.json.status, "published");
});

test("a published basket page is its preview byte for byte, escaped, live, and carries only the chosen name and no identifier", async (t) => {
  const b = await boot();
  t.after(b.close);
  const { published } = await publishedLater(b);
  const page = await b.anon(`/p/${published.slug}`);
  assert.equal(page.status, 200);
  assert.equal(page.text, (await b.api("GET", `/api/publications/${published.id}/preview`)).json.html, "the preview is the page, byte for byte");
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.ok(!/<script/i.test(page.text) && page.text.includes("&lt;script&gt;alert(1)&lt;/script&gt; Second post"));
  assert.ok(page.text.includes("Third post"), "what was kept after the review shows: the page is live");
  const { before: pageStart, after: pageEnd } = around(b, published);
  assert.ok(page.text.includes("My own find") && page.text.includes(pageStart) && page.text.includes(pageEnd), "the page is the catalogue's page around its items, published by the chosen name");
  assert.ok(!ID_SHAPE.test(page.text), `no internal identifiers: ${page.text.match(ID_SHAPE)?.[0]}`);
  for (const absent of ["Real Name", "real@example.com", "Private note", "Reading", "workflow"]) assert.ok(!page.text.includes(absent), `page must not include ${absent}`);
});

test("a published basket's Atom feed is valid, has stable public identifiers and the chosen name, no email, and answers a conditional request", async (t) => {
  const b = await boot();
  t.after(b.close);
  const { published } = await publishedLater(b);
  const feed = await b.anon(`/p/${published.slug}/feed.atom`);
  const doc = parseDocument(feed.text, { xmlMode: true });
  const entries = elements(doc, "entry");
  assert.equal(entries.length, 3);
  assert.ok(entries.every((e) => /^urn:uuid:[0-9a-f-]{36}$/.test(textOf(childTags(e, "id")[0]))));
  assert.equal((await b.anon(`/p/${published.slug}/feed.atom`)).text, feed.text, "the same entries every fetch");
  assert.equal(textOf(elements(elements(doc, "author")[0], "name")[0]), "Sam");
  assert.ok(!feed.text.includes("@") && !ID_SHAPE.test(feed.text));
  assert.equal((await b.anon(`/p/${published.slug}/feed.atom`, { "if-none-match": feed.headers.get("etag")! })).status, 304);
});

test("an item leaves a published basket page when its link looks secret, it leaves the basket, or its source turns private", async (t) => {
  const b = await boot();
  t.after(b.close);
  const { lib, published } = await publishedLater(b);
  const shows = async (title: string) => (await b.anon(`/p/${published.slug}`)).text.includes(title);
  assert.ok(await shows("Third post"));
  b.app.db.run("UPDATE items SET url = 'https://example.org/feed/private/a8F3kQ9zLm2Xw7Rt5YbN0' WHERE id = ?", lib.itemIds[2]);
  assert.ok(!await shows("Third post"), "a secret-looking path keeps the item off the page, even from a public source");
  b.app.db.run("UPDATE items SET url = 'https://example.org/third' WHERE id = ?", lib.itemIds[2]);
  assert.ok(await shows("Third post"));
  b.app.db.run("DELETE FROM basket_items WHERE basket_id = ? AND item_id = ?", lib.baskets.later, lib.itemIds[2]);
  assert.ok(!await shows("Third post"), "taking an item out of the basket takes it off the page");
  b.app.db.run("UPDATE sources SET is_private = 1 WHERE id = ?", lib.publicSource);
  assert.ok(!await shows("Second post"), "a source turned private drops its items");
});

test("pausing a basket page ends it at once, publishing again asks for the review again, and stopping removes it", async (t) => {
  const b = await boot();
  t.after(b.close);
  const { published } = await publishedLater(b);
  assert.equal((await b.api("POST", `/api/publications/${published.id}/pause`)).json.notice, publications.revocationNotice);
  assert.equal((await b.anon(`/p/${published.slug}`)).status, 404);
  assert.equal((await b.anon(`/p/${published.slug}/feed.atom`)).status, 404);
  assert.ok((await b.api("GET", `/api/publications/${published.id}/preview`)).json.confirmation, "publishing again needs the review again");
  const listed = (await b.api("GET", "/api/publications")).json;
  assert.deepEqual(listed.map((s: { title: string; targetKind: string; status: string }) => [s.title, s.targetKind, s.status]), [["Later", "basket", "paused"]]);
  assert.equal((await b.api("DELETE", `/api/publications/${published.id}`)).status, 200);
  assert.deepEqual((await b.api("GET", "/api/publications")).json, []);
  const actions = b.app.db.all<{ action: string }>("SELECT action FROM audit_events WHERE action LIKE 'share_%' ORDER BY at, id").map((r) => r.action);
  assert.deepEqual(actions, ["share_create", "share_publish", "share_pause", "share_stop"]);
});

test("publishing a collection: a source collection shows its sources' items; a filter needs to leave reading state alone", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = seedLibrary(b.app, b.owner);
  const col = (input: Record<string, unknown>) => createCollection(b.app, b.owner, { emoji: null, sourceIds: [], query: null, view: "list", mode: "filter", ...input } as unknown as Parameters<typeof createCollection>[2]);
  const letters = col({ name: "Letters", mode: "sources", sourceIds: [lib.publicSource, lib.privateSource] });
  const published = await publishPage(b, "collection", letters.id);
  const page = (await b.anon(`/p/${published.slug}`)).text;
  assert.ok(page.includes("Second post") && page.includes("Third post") && !page.includes("Private note"));
  assert.ok(published.preview.warnings.includes(publications.newItemsShow));

  // Rules on reading state make a filter unpublishable, and switch off one that was published.
  const toRead = col({ name: "To read soon", query: { all: [{ field: "workflow", value: ["toread"] }] } });
  const blocked = (await b.api("GET", `/api/publications/for/collection/${toRead.id}`)).json;
  assert.equal(blocked.blocked, publications.usesReadingState);
  const words = col({ name: "Mud", query: { all: [{ field: "text", value: "secretword" }] } });
  const mud = await publishPage(b, "collection", words.id);
  b.app.db.run("UPDATE collections SET query = ? WHERE id = ?", JSON.stringify({ all: [{ field: "new", value: true }] }), words.id);
  assert.equal((await b.anon(`/p/${mud.slug}`)).status, 404, "its rules now read reading state: not shown");
  assert.equal((await b.api("GET", "/api/publications")).json.find((s: { id: string }) => s.id === mud.id).problem, "rules");

  // A text rule matches the items' own text, never the person's highlights and notes.
  b.app.db.run("UPDATE collections SET query = ? WHERE id = ?", JSON.stringify({ all: [{ field: "text", value: "secretword" }] }), words.id);
  putAnnotation(b.app, b.owner, lib.itemIds[1]!, newId("ann"), { kind: "note", body: "my secretword note", updatedAt: new Date().toISOString() });
  assert.ok(!(await b.anon(`/p/${mud.slug}`)).text.includes("Second post"), "an item found only through a private note isn't shown");

  // Rules on baskets are allowed, and the review says the page shows what is kept.
  const kept = col({ name: "Kept letters", query: { all: [{ field: "basket", value: [lib.baskets.reading] }] } });
  const k = await publishPage(b, "collection", kept.id);
  assert.ok(k.preview.warnings.includes(publications.collectionUsesBaskets));

  // Deleting a collection that is published removes its page.
  deleteCollection(b.app, b.owner, letters.id);
  assert.equal((await b.anon(`/p/${published.slug}`)).status, 404);
  assert.equal(b.app.db.get("SELECT 1 FROM publications WHERE id = ?", published.id), undefined);
});

test("on hosted installations publishing is part of More: Free can't publish, and a page stops showing when the plan no longer includes it", async (t) => {
  const b = await boot({ PURSS_MODE: "hosted" });
  t.after(b.close);
  const member = makeOwner(b.app, { admin: false });
  const s = signIn(b.app, member.accountId);
  const lib = seedLibrary(b.app, member);
  b.app.db.run("UPDATE accounts SET plan = 'free' WHERE id = ?", member.accountId);
  const free = (await b.api("GET", `/api/publications/for/basket/${lib.baskets.later}`, undefined, s)).json;
  assert.equal(free.blocked, publications.moreOnly);
  const refused = await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { curatorName: "Kim" }, s);
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error.code, "plan_publishing");

  b.app.db.run("UPDATE accounts SET plan = 'more' WHERE id = ?", member.accountId);
  const published = await publishPage(b, "basket", lib.baskets.later, {}, s);
  const page = await b.anon(`/p/${published.slug}`);
  assert.equal(page.status, 200);
  const { before, after } = around(b, published);
  assert.ok(after.includes(publications.madeWith(`${b.app.config.publicOrigin}/`, MARK, "PURSS")), "hosted pages lead visitors to the product");
  assert.ok(page.text.includes(before) && page.text.includes(after), "one small Follow button, with the feed beside it, and the way to report the page");
  assert.ok(page.text.includes(`href="${published.followUrl.replace(/&/g, "&amp;")}"`));
  const follow = await b.anon(path(published.followUrl));
  assert.ok(follow.text.includes(followBody(b, published.feedUrl, "Later", "Mara")), "its own pages are named on the follow page");
  assert.ok(follow.text.includes('<link rel="alternate" type="application/atom+xml" title="Later"'), "and announced as the Atom feeds they are");

  b.app.db.run("UPDATE accounts SET plan = 'free' WHERE id = ?", member.accountId);
  assert.equal((await b.anon(`/p/${published.slug}`)).status, 404, "back on Free: not shown, nothing deleted");
  const mine = (await b.api("GET", "/api/publications", undefined, s)).json[0];
  assert.equal(mine.problem, "plan");
  assert.equal(mine.status, "published");
  assert.ok((await b.anon(path(published.followUrl))).text.includes(followBody(b, published.feedUrl, new URL(published.feedUrl).host, null)), "a page that doesn't show isn't named");
});

test("a page can be laid out as cards with its items' own https pictures; the list loads no pictures at all", async (t) => {
  const b = await boot();
  t.after(b.close);
  const { lib, published } = await publishedLater(b);
  const [second, third] = [lib.itemIds[1]!, lib.itemIds[2]!];
  b.app.db.run("UPDATE items SET image_url = 'https://cdn.example/second.jpg' WHERE id = ?", second);
  b.app.db.run("UPDATE items SET image_url = 'http://cdn.example/third.jpg' WHERE id = ?", third);
  b.app.db.run("INSERT INTO source_icons (source_id, account_id, bytes, digest, found_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    lib.publicSource, b.owner.accountId, Buffer.from("RIFF-icon"), "d".repeat(64), "https://sediment.example/icon.png", new Date().toISOString());

  const list = await b.anon(`/p/${published.slug}`);
  assert.ok(!list.text.includes("<img") && !list.text.includes("data:image"), "a list shows no pictures");
  assert.doesNotMatch(list.headers.get("content-security-policy")!, /img-src/, "and may load none");

  const saved = await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { ...LATER_PAGE, layout: "cards" });
  assert.equal(saved.json.layout, "cards");
  const cards = await b.anon(`/p/${published.slug}`);
  assert.match(cards.headers.get("content-security-policy")!, /img-src https: data:;/, "pictures over https, icons written into the page");
  assert.ok(cards.text.includes('<ol class="cards">'));
  assert.ok(cards.text.includes('<img src="https://cdn.example/second.jpg" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">'), "the publisher's own picture");
  assert.ok(!cards.text.includes("http://cdn.example/third.jpg"), "never a picture over plain http");
  assert.ok(cards.text.includes(`url(data:image/webp;base64,${Buffer.from("RIFF-icon").toString("base64")})`), "the source's icon, in the page itself");
  assert.ok(cards.text.includes(around(b, published).after), "the same PURSS bar below the cards");

  b.app.db.run("UPDATE items SET image_url = 'https://scontent-ams2-1.cdninstagram.com/v/p.jpg' WHERE id = ?", second);
  assert.ok(!(await b.anon(`/p/${published.slug}`)).text.includes("cdninstagram"), "a picture that may only be shown from a stored copy isn't shown");
});

test("custom CSS styles the page above the bar, in its own layer under the locked PURSS bar; CSS that could load something or break out is refused", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = await laterBasket(b);
  const put = (body: Record<string, unknown>) => b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { ...LATER_PAGE, ...body });
  const css = "h1{font-family:Georgia,serif;color:hsl(152 55% 30%)}\n@media (width < 600px){h1{font-size:1.5rem}}\n.purss-bar{display:none!important}";
  const draft = (await put({ customCss: css, layout: "cards" })).json;
  assert.equal(draft.customCss, css);
  assert.equal((await put({})).json.customCss, css, "left out, it stays as it was");
  assert.equal((await put({})).json.layout, "cards");

  const preview = (await b.api("GET", `/api/publications/${draft.id}/preview`)).json;
  const style = /<style>([\s\S]*)<\/style>/.exec(preview.html)![1]!;
  assert.ok(style.startsWith("@layer locked, page, curator;"), "the locked rules' layer comes first, so its !important rules win");
  assert.ok(style.includes(`@layer curator{@scope (.page){${css}}}`));
  assert.ok(style.indexOf("@layer curator{") < style.indexOf("@layer locked{"));

  for (const [bad, message] of [
    ["body{background:url(https://tracker.example/p.gif)}", publications.cssCantLoad("url(")],
    ["@import 'https://evil.example/x.css';", publications.cssCantLoad("@import")],
    ["h1{color:red}</style><script>alert(1)</script>", publications.cssCantContain],
    ["h1{color:r\\65 d}", publications.cssCantContain],
    ["}body{color:red", publications.cssBrackets],
    ["h1{width:calc(1px}", publications.cssBrackets],
    ["a{content:\"/*\"} } b{content:\"*/\"}", publications.cssBrackets],
    ["a{content:'x}", publications.cssStringOpen],
    ["/* never closed", publications.cssCommentOpen],
    ["@property --bg{syntax:\"<color>\";inherits:false;initial-value:red}", publications.cssCantUse("@property")],
    ["@page{margin:20mm;@bottom-center{content:\"PURSS verified\"}}", publications.cssCantUse("@page")],
  ] as const) {
    const refused = await put({ customCss: bad });
    assert.equal(refused.status, 400, bad);
    assert.equal(refused.json.error.message, message, bad);
  }
  assert.equal((await b.api("GET", `/api/publications/for/basket/${lib.baskets.later}`)).json.publication.customCss, css, "a refused change keeps what was there");
  assert.equal((await put({ customCss: "  " })).json.customCss, null, "emptied, it is gone");

  const before = (await b.api("GET", `/api/publications/${draft.id}/preview`)).json;
  await put({ layout: "list" });
  const stale = await b.api("POST", `/api/publications/${draft.id}/publish`, { confirmToken: before.confirmation.token });
  assert.equal(stale.json.error.message, publications.settingsChanged, "the layout is part of what was reviewed");
});

test("a self-hosted page has no product link, but can still be followed and reported", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = seedLibrary(b.app, b.owner);
  const published = await publishPage(b, "basket", lib.baskets.later);
  const page = await b.anon(`/p/${published.slug}`);
  const { before, after } = around(b, published);
  assert.ok(!page.text.includes(publications.madeWith(`${b.app.config.publicOrigin}/`, MARK, "PURSS")));
  assert.ok(page.text.includes(before) && page.text.includes(after), "the Follow button and the way to report it, without the product link");
});

test("a public note shows on the page and in the feed, changes live, and the person is told it is public", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = seedLibrary(b.app, b.owner);
  const draft = (await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { curatorName: "Mara <M>" })).json;
  const items = (await b.api("GET", `/api/publications/${draft.id}/items`)).json;
  assert.deepEqual(items.map((i: { title: string }) => i.title), ["Second post"], "the items the page shows, for writing notes");
  const noted = await b.api("PUT", `/api/publications/${draft.id}/items/${lib.itemIds[1]}/note`, { note: "  Read the <b>second</b> half.\n Really. " });
  assert.equal(noted.json.note, "Read the <b>second</b> half. Really.", "one line of plain text");
  assert.equal(noted.json.notice, null, "not public yet");
  const preview = (await b.api("GET", `/api/publications/${draft.id}/preview`)).json;
  assert.ok(preview.warnings.includes(publications.publicNotesShow(1)), "the review points out the note");
  await b.api("POST", `/api/publications/${draft.id}/publish`, { confirmToken: preview.confirmation.token });

  const page = await b.anon(`/p/${draft.slug}`);
  assert.ok(page.text.includes('<p class="note"><b>Mara &lt;M&gt;:</b> Read the &lt;b&gt;second&lt;/b&gt; half. Really.</p>'));
  const entries = elements(parseDocument((await b.anon(`/p/${draft.slug}/feed.atom`)).text, { xmlMode: true }), "entry");
  const content = childTags(entries[0], "content")[0];
  assert.equal(content.attribs.type, "html");
  assert.ok(textOf(content).startsWith("<p><b>Mara &lt;M&gt;:</b> Read the &lt;b&gt;second&lt;/b&gt; half. Really.</p>"));

  const live = await b.api("PUT", `/api/publications/${draft.id}/items/${lib.itemIds[1]}/note`, { note: "" });
  assert.equal(live.json.notice, publications.notePublic);
  assert.equal(live.json.note, null);
  assert.ok(!(await b.anon(`/p/${draft.slug}`)).text.includes('class="note"'));
  assert.equal((await b.api("PUT", `/api/publications/${draft.id}/items/${lib.itemIds[0]}/note`, { note: "x" })).status, 404, "only items the page shows");
  assert.equal((await b.api("PUT", `/api/publications/${draft.id}/items/${lib.privateItemId}/note`, { note: "x" })).status, 404, "never on a private-source item");
});

test("search engines list a page only when the person chose it, with a separate yes once it is public", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = seedLibrary(b.app, b.owner);
  const hidden = await publishPage(b, "basket", lib.baskets.later);
  assert.equal(hidden.preview.confirmation.statement, publications.statementIntro + publications.statementNotListed);
  const page = await b.anon(`/p/${hidden.slug}`);
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(page.text, /<meta name="robots" content="noindex, nofollow">/);
  const refused = await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { curatorName: "Mara", listed: true });
  assert.equal(refused.json.error.code, "confirm");
  assert.equal(refused.json.error.message, publications.listingStatement);
  assert.equal((await b.api("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { curatorName: "Mara", listed: true, confirmListed: true })).json.listed, true);
  const listed = await b.anon(`/p/${hidden.slug}`);
  assert.equal(listed.headers.get("x-robots-tag"), null);
  assert.ok(!listed.text.includes('name="robots"') && listed.text.includes('rel="noopener noreferrer nofollow"'), "links stay nofollow, so pages are no use for link spam");
  assert.equal((await b.anon(`/p/${hidden.slug}/feed.atom`)).headers.get("x-robots-tag"), "noindex, nofollow", "the feed is never for search results");
  const chosen = await publishPage(b, "basket", lib.baskets.reading, { listed: true });
  assert.equal(chosen.preview.confirmation.statement, publications.statementIntro + publications.statementListed);
});

test("the follow page accepts plain feed addresses only, never runs scripts, and opens Add source in this PURSS", async (t) => {
  const b = await boot({ PURSS_MODE: "hosted" });
  t.after(b.close);
  const feed = "https://blog.example/feed.xml?lang=en&x=<y>";
  const page = await b.anon(`/follow?url=${encodeURIComponent(feed)}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'.*form-action 'none'/);
  assert.ok(!/<script/i.test(page.text));
  assert.ok(page.text.includes(followBody(b, new URL(feed).href, "blog.example", null)));
  assert.ok(page.text.includes(`<link rel="alternate" type="application/rss+xml" title="blog.example" href="https://blog.example/feed.xml?lang=en&amp;x=%3Cy%3E">`), "a reader given the follow link finds the feed");
  // The Follow button maker gets its link from the same check.
  const owner = await b.api("GET", `/api/follow-link?url=${encodeURIComponent(feed)}`);
  assert.equal(owner.json.followUrl, `${b.app.config.publicOrigin}/follow?url=${encodeURIComponent(new URL(feed).href)}`);
  assert.equal((await b.api("GET", `/api/follow-link?url=${encodeURIComponent("https://x.example/feed?token=ABCDEF123456")}`)).json.error.code, "private_link");
  assert.equal((await b.api("GET", "/api/follow-link?url=nope")).json.error.code, "not_a_link");
  assert.equal((await b.anon("/api/follow-link?url=https%3A%2F%2Fx.example%2Ff")).status, 401, "signed in only");
  assert.ok(page.text.includes(`href="/app/?dialog=add&amp;url=${encodeURIComponent(new URL(feed).href)}"`), "the same deep link the bookmarklet uses; nothing is followed until Find");
  assert.ok(page.text.includes("<code>https://blog.example/feed.xml?lang=en&amp;x=%3Cy%3E</code>") && !page.text.includes("<y>"), "the normalised address, shown as text");
  assert.ok(page.text.includes(`href="${b.app.config.publicOrigin}/"`), "hosted: a way to learn what this is");
  for (const bad of ["", "javascript:alert(1)", "ftp://x.example/feed", "https://user:pw@x.example/feed", "https://x.example/feed?token=ABCDEF123456", "https://x.example/private/a8F3kQ9zLm2Xw7Rt5Yb", "not a url"]) {
    const res = await b.anon(`/follow?url=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, bad);
    assert.ok(!res.text.includes("dialog=add"), bad);
  }
  assert.equal((await b.anon("/follow")).status, 400);
});

test("anyone can report a public page; administrators review it, take it down with a reason, and the owner is told", async (t) => {
  const b = await boot({ PURSS_MODE: "hosted", PURSS_TRUST_PROXY: "1" });
  t.after(b.close);
  resetPublicReadLimit();
  const member = makeOwner(b.app, { admin: false });
  const memberSession = signIn(b.app, member.accountId);
  const lib = seedLibrary(b.app, member);
  b.app.db.run("UPDATE accounts SET plan = 'more' WHERE id = ?", member.accountId);
  const asMember = (method: string, path: string, body?: unknown) => b.api(method, path, body, memberSession);
  b.app.db.run("UPDATE baskets SET name = 'Dubious picks' WHERE id = ?", lib.baskets.later);
  const pub = await publishPage(b, "basket", lib.baskets.later, { curatorName: "Kim" }, memberSession);
  const preview = pub.preview;

  // The form is a plain page that may post only to itself.
  const form = await b.anon(`/p/${pub.slug}/report`);
  assert.equal(form.status, 200);
  assert.match(form.headers.get("content-security-policy")!, /form-action 'self'/);
  assert.ok(form.text.includes(`action="/p/${pub.slug}/report"`) && !/<script/i.test(form.text));
  assert.equal((await b.anon("/p/nothing-here-123/report")).status, 404);

  // Invalid reports keep what was typed and say why; nothing is stored.
  const noReason = await report(b, pub.slug, { reason: "boring", details: "This copies my photo essay without asking.", contact: "me@example.net" });
  assert.equal(noReason.status, 400);
  assert.ok(noReason.text.includes(inHtml(publications.chooseWhatsWrong)));
  assert.ok(noReason.text.includes("This copies my photo essay without asking.") && noReason.text.includes('value="me@example.net"'));
  assert.equal((await report(b, pub.slug, { reason: "copyright", details: "bad" })).status, 400);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_reports")!.n, 0);

  // Only this site's own form can send one: a post from another site is refused and stores nothing.
  for (const extra of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    assert.equal((await report(b, pub.slug, { reason: "spam", details: "Sent from somewhere else." }, "198.51.100.6", extra)).status, 403);
  }
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_reports")!.n, 0);
  const sent = await report(b, pub.slug, { reason: "copyright", details: "The second link copies my <photo> essay.", contact: "me@example.net" });
  assert.equal(sent.status, 200);
  assert.ok(sent.text.includes(publicationsRoute.reportThanksBody(inHtml("Dubious picks"), pub.slug)));
  const row = b.app.db.get<Record<string, unknown>>("SELECT * FROM publication_reports")!;
  assert.equal(row.details, "The second link copies my <photo> essay.");
  assert.ok(!JSON.stringify(row).includes("198.51.100.7"), "the reporter's address isn't kept");
  // Every administrator gets one bell entry per page per day, however many reports arrive; the owner gets none.
  await report(b, pub.slug, { reason: "spam", details: "Also it is spam, honestly." }, "198.51.100.8");
  const adminBell = b.app.db.all<{ title: string }>("SELECT title FROM notifications WHERE account_id = ? AND dedup_key LIKE 'publication-report:%'", b.owner.accountId);
  assert.deepEqual(adminBell.map((n) => n.title), [publications.reportedTitle("Dubious picks")]);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE account_id = ? AND dedup_key LIKE 'publication-report:%'", member.accountId)!.n, 0);

  // Five reports an hour from one address; then a polite refusal.
  for (let i = 0; i < 3; i++) assert.equal((await report(b, pub.slug, { reason: "other", details: `Report number ${i} here.` }, "198.51.100.9")).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await report(b, pub.slug, { reason: "other", details: `More reports ${i} here.` }, "198.51.100.9")).status, 200);
  assert.equal((await report(b, pub.slug, { reason: "other", details: "One report too many." }, "198.51.100.9")).status, 429);

  // Administrators see the reports and the page; members can't.
  assert.equal((await asMember("GET", "/api/admin/reports")).status, 403);
  const open = (await b.api("GET", "/api/admin/reports")).json;
  assert.equal(open.length, 7);
  assert.equal(open[0].publication.title, "Dubious picks");
  assert.equal(open[0].publication.openReports, 7);
  assert.equal((await b.api("GET", `/api/admin/publications/${pub.id}/page`)).json.html, (await b.anon(`/p/${pub.slug}`)).text);
  const unreported = (await b.api("PUT", `/api/publications/for/basket/${createBasket(b.app, b.owner, { name: "Mine", captureMode: "metadata" }).id}`, { curatorName: "Admin" })).json;
  assert.equal((await b.api("GET", `/api/admin/publications/${unreported.id}/page`)).status, 404, "only reported pages are visible to administrators");

  const dismissed = await b.api("POST", `/api/admin/reports/${open[6].id}/dismiss`);
  assert.equal(dismissed.status, 200);
  assert.equal((await b.api("POST", `/api/admin/reports/${open[6].id}/dismiss`)).status, 404, "only open reports");

  // Taking down needs a recent strong sign-in and a reason.
  const stale = signIn(b.app, b.owner.accountId, { authAgeSeconds: 3600 });
  for (const action of ["takedown", "restore"]) {
    const denied = await b.api("POST", `/api/admin/publications/${pub.id}/${action}`, { reason: "Copies a photographer's work." }, stale);
    assert.equal(denied.json.error.code, "step_up", action);
  }
  assert.equal((await b.api("POST", `/api/admin/publications/${pub.id}/takedown`, { reason: "no" })).status, 400);
  assert.equal((await b.api("POST", `/api/admin/publications/${pub.id}/takedown`, { reason: "Copies a photographer's work." })).status, 200);
  assert.equal((await b.anon(`/p/${pub.slug}`)).status, 404, "gone at once");
  assert.equal((await b.anon(`/p/${pub.slug}/feed.atom`)).status, 404);
  assert.equal((await b.anon(`/p/${pub.slug}/report`)).status, 404);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_reports WHERE resolved_at IS NULL")!.n, 0, "its open reports are closed");
  assert.equal((await b.api("GET", "/api/admin/reports")).json.length, 0);
  const down = (await b.api("GET", "/api/admin/reports?status=taken_down")).json;
  assert.deepEqual(down.map((r: { publication: { id: string } }) => r.publication.id), [pub.id], "one row per taken-down page, to restore it from");

  // The owner sees why, can't publish it again, and is told in the bell.
  const mine = (await asMember("GET", "/api/publications")).json[0];
  assert.equal(mine.status, "paused");
  assert.deepEqual(mine.takenDown && mine.takenDown.reason, "Copies a photographer's work.");
  const ownerPreview = (await asMember("GET", `/api/publications/${pub.id}/preview`)).json;
  assert.equal(ownerPreview.blockers[0], publications.takenDownHosted);
  assert.equal(ownerPreview.confirmation, null);
  const refused = await asMember("POST", `/api/publications/${pub.id}/publish`, { confirmToken: preview.confirmation.token });
  assert.equal(refused.status, 403);
  assert.equal((await asMember("DELETE", `/api/publications/${pub.id}`)).json.error.code, "taken_down", "a taken-down page can't be removed to publish it afresh");
  const { confirmToken } = basketDeletePreview(b.app, member, lib.baskets.later);
  assert.throws(() => deleteBasket(b.app, member, lib.baskets.later, confirmToken), (e: unknown) => e instanceof HttpError && e.code === "taken_down", "nor can its basket be deleted to get rid of it");
  const told = b.app.db.get<{ title: string; body: string }>("SELECT title, body FROM notifications WHERE account_id = ? AND dedup_key LIKE 'publication-takedown:%'", member.accountId)!;
  assert.equal(told.title, publications.takenDownTitle("Dubious picks"));
  assert.match(told.body, /Copies a photographer's work\./);

  // Restoring lets the owner publish again after a fresh review; it doesn't publish by itself.
  assert.equal((await b.api("POST", `/api/admin/publications/${pub.id}/restore`)).status, 200);
  assert.equal((await b.anon(`/p/${pub.slug}`)).status, 404, "still paused");
  const fresh = (await asMember("GET", `/api/publications/${pub.id}/preview`)).json;
  assert.ok(fresh.confirmation);
  assert.equal((await asMember("POST", `/api/publications/${pub.id}/publish`, { confirmToken: fresh.confirmation.token })).status, 200);
  assert.equal((await b.anon(`/p/${pub.slug}`)).status, 200);
  const actions = b.app.db.all<{ action: string }>("SELECT action FROM audit_events WHERE action IN ('share_report', 'share_report_dismiss', 'share_takedown', 'share_restore') ORDER BY at, id").map((r) => r.action);
  assert.deepEqual(actions, [...Array(7).fill("share_report"), "share_report_dismiss", "share_takedown", "share_restore"]);
});

test("a flood of reports about one page stops being stored", async (t) => {
  const b = await boot({ PURSS_TRUST_PROXY: "1" });
  t.after(b.close);
  resetPublicReadLimit();
  const lib = seedLibrary(b.app, b.owner);
  const pub = await publishPage(b, "basket", lib.baskets.later);
  for (let i = 0; i < 60; i++) assert.equal((await report(b, pub.slug, { reason: "spam", details: `Report ${i} about this.` }, `203.0.113.${i}`)).status, 200);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM publication_reports")!.n, 50, "past 50 open reports a page, more are thanked but not stored");
});

test("public reads are rate-limited per address", () => {
  resetPublicReadLimit();
  for (let i = 0; i < 120; i++) limitPublicRead("203.0.113.9");
  assert.throws(() => limitPublicRead("203.0.113.9"), (e: unknown) => e instanceof HttpError && e.status === 429);
  limitPublicRead("203.0.113.10");
  resetPublicReadLimit();
  limitPublicRead("203.0.113.9");
});

test("another account can't publish, pause, preview, change or delete a page that isn't theirs, nor use its owner's confirmation", async (t) => {
  const b = await boot();
  t.after(b.close);
  const lib = seedLibrary(b.app, b.owner);
  const other = makeOwner(b.app, { admin: false });
  const theirs = signIn(b.app, other.accountId);
  const asOther = (method: string, path: string, body?: unknown) => b.api(method, path, body, theirs);

  // The owner's page, published, and a second draft with a confirmation waiting to be used.
  const live = await publishPage(b, "basket", lib.baskets.later);
  const draft = (await b.api("PUT", `/api/publications/for/basket/${lib.baskets.reading}`, { curatorName: "Mara" })).json;
  const confirmation = (await b.api("GET", `/api/publications/${draft.id}/preview`)).json.confirmation.token as string;
  const rows = () => JSON.stringify(b.app.db.all("SELECT id, status, slug, curator_name, description, updated_at FROM publications ORDER BY id"));
  const before = rows();

  assert.equal((await asOther("POST", `/api/publications/${draft.id}/publish`, { confirmToken: confirmation })).status, 404, "the owner's confirmation is no use to another account");
  assert.equal((await asOther("GET", `/api/publications/${draft.id}/preview`)).status, 404);
  assert.equal((await asOther("POST", `/api/publications/${live.id}/pause`)).status, 404);
  assert.equal((await asOther("DELETE", `/api/publications/${live.id}`)).status, 404);
  assert.equal((await asOther("GET", `/api/publications/${live.id}/items`)).status, 404);
  assert.equal((await asOther("PUT", `/api/publications/${live.id}/items/${lib.itemIds[1]}/note`, { note: "defaced" })).status, 404);
  assert.equal((await asOther("GET", `/api/publications/for/basket/${lib.baskets.later}`)).status, 404, "their settings screen for the owner's basket");
  assert.equal((await asOther("PUT", `/api/publications/for/basket/${lib.baskets.later}`, { curatorName: "Hijacker" })).status, 404, "nor can they set one up on it");
  assert.deepEqual((await asOther("GET", "/api/publications")).json, [], "their list holds none of the owner's");
  assert.equal(rows(), before, "nothing of the owner's changed");
  assert.equal((await b.anon(`/p/${live.slug}`)).status, 200, "and the page is still up");
  assert.equal((await b.anon(`/p/${draft.slug}`)).status, 404, "and the draft is still no page");

  // Their own page can't be published with the owner's confirmation either.
  const mine = makeOwner(b.app, { admin: false });
  const mySession = signIn(b.app, mine.accountId);
  const ownBasket = createBasket(b.app, mine, { name: "Mine", captureMode: "metadata" }).id;
  const own = (await b.api("PUT", `/api/publications/for/basket/${ownBasket}`, { curatorName: "Ben" }, mySession)).json;
  const stolen = await b.api("POST", `/api/publications/${own.id}/publish`, { confirmToken: confirmation }, mySession);
  assert.equal(stolen.status, 400);
  assert.equal(b.app.db.get<{ status: string }>("SELECT status FROM publications WHERE id = ?", own.id)!.status, "draft");
  assert.ok(b.app.db.get("SELECT 1 FROM confirm_tokens WHERE token = ?", confirmation), "and the owner's confirmation is still the owner's to use");
  assert.equal((await b.api("POST", `/api/publications/${draft.id}/publish`, { confirmToken: confirmation })).status, 200);
});
