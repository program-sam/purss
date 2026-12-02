import assert from "node:assert/strict";
import { test } from "node:test";
import { server } from "@purss/translations/server";
import { BUSY_MESSAGE, COMMENTS_ONLY_MESSAGE, lookupLink, MISSING_HOST_MESSAGE, TIMEOUT_MESSAGE } from "./link-lookup.ts";
import type { FetchFn } from "./link-lookup.ts";
import { EMAIL_MESSAGE, NAME_MESSAGE, normalizeInput, wwwAlternative } from "./input.ts";
import { noFeedMessage } from "./platforms.ts";
import { fakeFailure, fakeResponse, okDraft as ok, stubFetch as stub, WEEKLY, weeklyRss as rss } from "./testing.ts";
import type { FetchRoute } from "./testing.ts";
import type { SafeFetchResult } from "./safe-fetch.ts";

const copy = server.sources.connectors;

const NOW = () => new Date("2026-11-03T12:00:00Z");

const atom = (title: string, tag = "v1") => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title><link href="https://github.com/"/><entry><title>${tag}</title><id>${tag}</id><link href="https://github.com/a/b/releases/tag/${tag}"/><updated>2026-11-02T10:00:00Z</updated></entry></feed>`;

const feedRes = (url: string, body: string, type = "application/rss+xml") => fakeResponse(url, body, type);
const page = (url: string, html: string) => fakeResponse(url, html, "text/html");

// ---------- platforms without feeds ----------

test("platforms that publish no feeds are named at once, without any request, and keeping the link stays possible", async () => {
  const urls: [string, string][] = [
    ["https://www.instagram.com/someone/", "Instagram"],
    ["https://instagr.am/p/abc", "Instagram"],
    ["https://www.tiktok.com/@creator", "TikTok"],
    ["https://vm.tiktok.com/abc", "TikTok"],
    ["https://www.facebook.com/page", "Facebook"],
    ["https://m.facebook.com/page", "Facebook"],
    ["https://fb.watch/abc", "Facebook"],
    ["https://x.com/user", "X (Twitter)"],
    ["https://twitter.com/user", "X (Twitter)"],
    ["https://mobile.twitter.com/user", "X (Twitter)"],
    ["https://www.threads.net/@user", "Threads"],
    ["https://chat.whatsapp.com/abc", "WhatsApp"],
    ["https://wa.me/31612345678", "WhatsApp"],
    ["https://discord.gg/abc", "Discord"],
    ["https://discord.com/invite/abc", "Discord"],
    ["https://signal.group/#abc", "Signal"],
    ["https://t.me/channel", "Telegram"],
    ["https://www.snapchat.com/add/x", "Snapchat"],
    ["https://www.twitch.tv/streamer", "Twitch"],
    ["https://sacredbonesrecords.bandcamp.com/", "Bandcamp"],
    ["https://sacredbonesrecords.bandcamp.com/album/x", "Bandcamp"],
    ["https://open.spotify.com/show/abc", "Spotify"],
    ["https://www.linkedin.com/company/x", "LinkedIn"],
  ];
  for (const [url, name] of urls) {
    const { fetch, calls } = stub({});
    const d = await lookupLink(url, { fetch, now: NOW });
    assert.ok(!d.ok, url);
    assert.equal(d.reason, "unsupported", url); // the Add source dialog offers 'Keep this link' for this reason
    assert.equal(d.message, noFeedMessage(name), url);
    assert.deepEqual(calls, [], `${url} was not asked for a feed`);
  }
});

// ---------- known services ----------

test("Reddit, whose feed addresses answer with nothing to follow, is named at once without asking it, its old feed addresses too", async () => {
  for (const url of ["https://www.reddit.com/r/modeltrains/", "reddit.com/u/spez", "https://old.reddit.com/user/spez", "https://www.reddit.com/r/modeltrains/.rss", "https://redd.it/abc"]) {
    const { fetch, calls } = stub({});
    const d = await lookupLink(url, { fetch, now: NOW });
    assert.ok(!d.ok && d.reason === "unsupported" && d.message === server.sources.connectors.platforms.noFeed("Reddit"), url);
    assert.deepEqual(calls, [], `${url} was not asked`);
  }
});

test("GitHub: a repository link offers Releases and Tags", async () => {
  const rel = "https://github.com/BurntSushi/ripgrep/releases.atom";
  const tags = "https://github.com/BurntSushi/ripgrep/tags.atom";
  // A tag without a release makes the Tags feed a choice of its own.
  const { fetch } = stub({ [rel]: feedRes(rel, atom("Release notes from ripgrep"), "application/atom+xml"), [tags]: feedRes(tags, atom("Tags from ripgrep", "v1-rc"), "application/atom+xml") });
  const d = ok(await lookupLink("https://github.com/BurntSushi/ripgrep", { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.via, c.feedUrl]), [
    [copy.known.releases("BurntSushi/ripgrep"), copy.labels.releasesFeed, rel],
    [copy.known.tags("BurntSushi/ripgrep"), copy.labels.tagsFeed, tags],
  ]);
  // Every tag a release: the two feeds list the same entries, so they are one choice.
  const same = stub({ [rel]: feedRes(rel, atom("Release notes from ripgrep"), "application/atom+xml"), [tags]: feedRes(tags, atom("Tags from ripgrep"), "application/atom+xml") });
  assert.deepEqual(ok(await lookupLink("https://github.com/BurntSushi/ripgrep", { fetch: same.fetch, now: NOW })).candidates.map((c) => c.via), [copy.labels.releasesFeed]);
  // A repository that does not exist is the ordinary 404, in plain words.
  const missing = await lookupLink("https://github.com/nobody/nothing-here", { fetch: stub({}).fetch, now: NOW });
  assert.ok(!missing.ok);
  assert.equal(missing.message, copy.discover.notFoundAt(404));
});

test("Apple Podcasts: the iTunes lookup supplies the feed, and the feed goes through the same fetcher", async () => {
  const lookup = "https://itunes.apple.com/lookup?id=1234567890&entity=podcast&country=nl";
  const feed = "https://feeds.example.net/show.xml";
  const { fetch, calls } = stub({
    [lookup]: fakeResponse(lookup, JSON.stringify({ resultCount: 1, results: [{ feedUrl: feed, collectionName: "Show" }] }), "text/javascript; charset=utf-8"),
    [feed]: feedRes(feed, `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Show</title><itunes:author>a</itunes:author><item><title>Ep</title><enclosure url="https://a.example/1.mp3" type="audio/mpeg"/><pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>`),
  });
  const c = ok(await lookupLink("https://podcasts.apple.com/nl/podcast/de-show/id1234567890", { fetch, now: NOW })).candidates[0]!;
  assert.equal(c.kind, "podcast");
  assert.equal(c.feedUrl, feed);
  assert.deepEqual(calls, [lookup, feed]);
  // A show with no public feed (or an unusable one) is explained.
  const hidden = await lookupLink("https://podcasts.apple.com/nl/podcast/de-show/id1234567890", { fetch: stub({ [lookup]: fakeResponse(lookup, JSON.stringify({ resultCount: 1, results: [{}] }), "application/json") }).fetch, now: NOW });
  assert.ok(!hidden.ok);
  assert.equal(hidden.message, copy.known.appleNoFeed);
  // The address the lookup names is checked like any other: a private one is refused, not fetched.
  const evil = { ...stub({ [lookup]: fakeResponse(lookup, JSON.stringify({ results: [{ feedUrl: "http://127.0.0.1/feed" }] }), "application/json") }) };
  const { safeFetch } = await import("./safe-fetch.ts");
  const guarded: FetchFn = (url, o) => (url === lookup ? evil.fetch(url, o) : safeFetch(url, o));
  const refused = await lookupLink("https://podcasts.apple.com/nl/podcast/de-show/id1234567890", { fetch: guarded, now: NOW });
  assert.ok(!refused.ok);
  assert.equal(refused.reason, "blocked");
});

test("Substack: a profile's publication comes from Substack's profile record, read whole, and its feed through the same fetcher", async () => {
  const record = "https://substack.com/api/v1/user/ellereadslibrarybooks/public_profile";
  const feedUrl = "https://ellesshelflife.substack.com/feed";
  const sizes: (number | undefined)[] = [];
  const { fetch, calls } = stub({
    [record]: (u) => fakeResponse(u, JSON.stringify({ handle: "ellereadslibrarybooks", primaryPublication: { subdomain: "ellesshelflife", custom_domain: null }, publicationUsers: [{ role: "admin", is_primary: true, public: true, publication: { subdomain: "ellesshelflife", custom_domain: null } }], subscriptions: [{ publication: { subdomain: "other" } }] }), "application/json"),
    [feedUrl]: feedRes(feedUrl, rss("Elle Reads Library Books", WEEKLY, "https://ellesshelflife.substack.com")),
  });
  const sized: FetchFn = (u, o) => { sizes.push(o?.maxBytes); return fetch(u, o); };
  const d = ok(await lookupLink("https://substack.com/@ellereadslibrarybooks", { fetch: sized, now: NOW }));
  assert.deepEqual(calls, [record, feedUrl]);
  assert.ok(sizes[0]! > 1024 * 1024, "a profile record runs past a megabyte");
  assert.deepEqual(d.candidates.map((c) => [c.feedUrl, c.title]), [[feedUrl, "Elle Reads Library Books"]]);
  const none = await lookupLink("https://substack.com/@nobody", { fetch: stub({ "https://substack.com/api/v1/user/nobody/public_profile": (u) => fakeResponse(u, `{"error":"profile not found"}`, "application/json", 404) }).fetch, now: NOW });
  assert.ok(!none.ok);
  assert.equal(none.message, copy.substack.noProfile);
});

test("a section page on a custom-domain Substack offers its section feed as the page's own, not as the whole site's", async () => {
  const pageUrl = "https://news.example.com/s/community-wisdom";
  const feedUrl = "https://news.example.com/feed?sectionId=75201";
  const { fetch } = stub({
    [pageUrl]: page(pageUrl, `<html><head><title>Community wisdom</title><link rel="alternate" type="application/rss+xml" href="/feed?sectionId=75201" title="News"/></head><body></body></html>`),
    [feedUrl]: feedRes(feedUrl, rss("News: Community wisdom", WEEKLY, "https://news.example.com")),
  });
  const c = ok(await lookupLink(pageUrl, { fetch, now: NOW })).candidates[0]!;
  assert.equal(c.feedUrl, feedUrl);
  assert.notEqual(c.via, copy.labels.wholeSiteFeed);
  assert.equal(c.note, undefined);
});

test("Substack, Medium, Tumblr, Blogger, WordPress, Vimeo and Pinterest are followed through their known feed paths", async () => {
  const cases: [string, string][] = [
    ["https://astralcodexten.substack.com/p/a-post", "https://astralcodexten.substack.com/feed"],
    ["https://medium.com/@someone", "https://medium.com/feed/@someone"],
    ["https://medium.com/netflix-techblog", "https://medium.com/feed/netflix-techblog"],
    ["https://staff.tumblr.com/", "https://staff.tumblr.com/rss"],
    ["https://buzz.blogspot.com/", "https://buzz.blogspot.com/feeds/posts/default"],
    ["https://en-blog.wordpress.com/", "https://en-blog.wordpress.com/feed/"],
    ["https://vimeo.com/staff", "https://vimeo.com/staff/videos/rss"],
    ["https://www.pinterest.com/someone/recipes/", "https://www.pinterest.com/someone/recipes.rss"],
  ];
  for (const [input, feedUrl] of cases) {
    const { fetch, calls } = stub({ [feedUrl]: feedRes(feedUrl, rss("Some Blog", WEEKLY, "https://some.example")) });
    const c = ok(await lookupLink(input, { fetch, now: NOW })).candidates[0]!;
    assert.equal(c.feedUrl, feedUrl, input);
    assert.equal(c.title, "Some Blog", input);
    assert.deepEqual(calls, [feedUrl], input);
  }
});

// ---------- honest failures ----------

const BARE = `<html><head><title>Plain</title></head><body>Hello</body></html>`;

test("a probe that times out is never reported as 'nothing to follow'", async () => {
  const slow = stub({ "https://plain.example/": page("https://plain.example/", BARE) });
  const timing: FetchFn = async (url, o) => (url === "https://plain.example/" ? slow.fetch(url, o) : fakeFailure("timeout"));
  const d = await lookupLink("https://plain.example/", { fetch: timing, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.reason, "timeout");
  assert.equal(d.message, TIMEOUT_MESSAGE);
  assert.notEqual(d.message, copy.discover.noFeed);
  // A site that is limiting requests is not 'no feed' either.
  const limiting: FetchFn = async (url, o) => (url === "https://plain.example/" ? slow.fetch(url, o) : fakeResponse(url, "slow down", "text/html", 429));
  const b = await lookupLink("https://plain.example/", { fetch: limiting, now: NOW });
  assert.ok(!b.ok);
  assert.equal(b.reason, "unreachable");
  assert.equal(b.message, BUSY_MESSAGE);
  // Only when every probe really answered 'no' is it 'no feed'.
  const none = await lookupLink("https://plain.example/", { fetch: slow.fetch, now: NOW });
  assert.ok(!none.ok);
  assert.equal(none.reason, "nofeed");
});

test("the first request timing out says the same kind of thing", async () => {
  const d = await lookupLink("https://slow.example/", { fetch: async () => fakeFailure("timeout"), now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.reason, "timeout");
  assert.equal(d.message, TIMEOUT_MESSAGE);
  const aborted = await lookupLink("https://slow.example/", { fetch: async () => fakeFailure("aborted"), now: NOW });
  assert.ok(!aborted.ok && aborted.message === TIMEOUT_MESSAGE);
});

test("a host that does not resolve says it does not exist", async () => {
  const gone = (): SafeFetchResult => ({ ok: false, reason: "unreachable", message: copy.fetch.notFound, detail: "dns ENOTFOUND" });
  const d = await lookupLink("https://no-such-label.example/", { fetch: async () => gone(), now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.reason, "unreachable");
  assert.equal(d.message, MISSING_HOST_MESSAGE);
  // Through the real fetch layer: a resolver that finds nothing.
  const real = await lookupLink("https://no-such-label.example/", { resolver: async () => { throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); }, now: NOW });
  assert.ok(!real.ok);
  assert.equal(real.message, MISSING_HOST_MESSAGE);
  // A resolver that merely fails is not 'does not exist'.
  const flaky = await lookupLink("https://flaky.example/", { resolver: async () => { throw Object.assign(new Error("again"), { code: "EAI_AGAIN" }); }, now: NOW });
  assert.ok(!flaky.ok);
  assert.notEqual(flaky.message, MISSING_HOST_MESSAGE);
});

// ---------- things that are not links ----------

test("an email address and a name each say what they are and what to paste instead", async () => {
  for (const input of ["someone@example.com", "first.last+news@sub.example.co.uk", "mailto:someone@example.com"]) {
    const n = normalizeInput(input);
    assert.ok(!n.ok, input);
    assert.equal(n.message, EMAIL_MESSAGE, input);
    const d = await lookupLink(input, { fetch: stub({}).fetch });
    assert.ok(!d.ok && d.reason === "invalid" && d.message === EMAIL_MESSAGE, input);
  }
  assert.equal(EMAIL_MESSAGE, copy.input.email);
  for (const input of ["Veritasium", "linus tech tips", "Mr. Beast", "the verge"]) {
    const n = normalizeInput(input);
    assert.ok(!n.ok, input);
    assert.equal(n.message, NAME_MESSAGE, input);
  }
  assert.equal(NAME_MESSAGE, copy.input.name);
  // Not names: addresses, two addresses, @handles, and the host names that must stay refused as private.
  assert.ok(normalizeInput("example.com").ok);
  assert.equal((normalizeInput("https://a.example https://b.example") as { message: string }).message, copy.input.notSingle);
  assert.equal((normalizeInput("@somebody") as { message: string }).message, copy.input.bareHandle);
  const local = normalizeInput("localhost");
  assert.ok(!local.ok && local.reason === "blocked");
});

// ---------- sections, whole sites, directories and names ----------

test("a section page uses the section's own feed before any guess at the whole site", async () => {
  const pageUrl = "https://news.example/world/france";
  const own = "https://news.example/world/france/rss";
  const { fetch, calls } = stub({
    [pageUrl]: page(pageUrl, BARE),
    [own]: feedRes(own, rss("France | The News", WEEKLY, "https://news.example")),
    "https://news.example/rss": feedRes("https://news.example/rss", rss("The News", WEEKLY, "https://news.example")),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.feedUrl, c.via]), [[own, copy.labels.sectionFeed]]);
  assert.ok(!calls.includes("https://news.example/rss") && !calls.includes("https://news.example/feed"), "the site root was not probed");
});

test("a site-wide feed found for a section page is never picked silently: it says it is the whole site", async () => {
  const pageUrl = "https://news.example/world/france";
  const whole = "https://news.example/rss";
  const { fetch } = stub({ [pageUrl]: page(pageUrl, BARE), [whole]: feedRes(whole, rss("The News", WEEKLY, "https://news.example")) });
  const c = ok(await lookupLink(pageUrl, { fetch, now: NOW })).candidates;
  assert.equal(c.length, 1);
  assert.equal(c[0]!.via, copy.labels.wholeSiteFeed);
  assert.equal(c[0]!.note, copy.feedChoice.wholeSiteNote);
  // The section's advertised feed did not answer: the whole-site feed says why it is what is offered.
  const html = `<html><head><link rel="alternate" type="application/rss+xml" title="France" href="/world/france/rss"></head><body></body></html>`;
  const timing: FetchFn = async (url, o) => (url === "https://news.example/world/france/rss" ? fakeFailure("timeout") : stub({ [pageUrl]: page(pageUrl, html), [whole]: feedRes(whole, rss("The News", WEEKLY, "https://news.example")) }).fetch(url, o));
  const t = ok(await lookupLink(pageUrl, { fetch: timing, now: NOW })).candidates[0]!;
  assert.equal(t.via, copy.labels.wholeSiteFeed);
  assert.equal(t.note, copy.feedChoice.wholeSiteFallbackNote);
  // On the front page the same feed is simply the site's feed.
  const front = "https://news.example/";
  const f = ok(await lookupLink(front, { fetch: stub({ [front]: page(front, BARE), [whole]: feedRes(whole, rss("The News", WEEKLY, "https://news.example")) }).fetch, now: NOW })).candidates[0]!;
  assert.equal(f.via, copy.labels.postsFeed);
  assert.equal(f.note, undefined);
});

test("a site-wide feed that answers from another host than the page's is still the whole site's", async () => {
  const pageUrl = "https://en.blog.example/category/news/";
  const html = `<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/feed/"></head><body></body></html>`;
  const { fetch } = stub({ [pageUrl]: page(pageUrl, html), "https://en.blog.example/feed/": feedRes("https://example.net/blog/feed/", rss("Blog", WEEKLY, "https://example.net/blog")) });
  const c = ok(await lookupLink(pageUrl, { fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => [x.via, x.feedUrl]), [[copy.labels.wholeSiteFeed, "https://example.net/blog/feed/"]]);
});

test("a page that lists the site's feeds is followed one step, and the feeds are named after the site", async () => {
  const home = "https://www.rtv.example/";
  const html = `<html><head><title>Het laatste nieuws uit de regio - RTV Example</title></head><body><a href="/rss-feeds">RSS feeds</a></body></html>`;
  const list = `<html><body><ul><li><a href="/rss/nieuws.xml">Nieuws</a></li><li><a href="https://feeds.rtv.example/sport">Sport</a></li></ul></body></html>`;
  const { fetch } = stub({
    [home]: page(home, html),
    "https://www.rtv.example/rss-feeds": page("https://www.rtv.example/rss-feeds", list),
    "https://www.rtv.example/rss/nieuws.xml": feedRes("https://www.rtv.example/rss/nieuws.xml", rss("Nieuws", WEEKLY, "https://www.rtv.example")),
    "https://feeds.rtv.example/sport": feedRes("https://feeds.rtv.example/sport", rss("Sport", WEEKLY.slice(0, 4), "https://www.rtv.example")),
  });
  const c = ok(await lookupLink(home, { fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => x.title), ["RTV Example – Nieuws", "RTV Example – Sport"]);
});

test("a feed-looking link that opens the site's feeds page is read as that page once, and the address it shows for copying is followed before any long guessing", async () => {
  // De Correspondent: no advertised feed; the footer's RSS icon leads to /rss, a page with the feed address in a read-only box.
  const home = "https://news.example/";
  const html = `<html><head><title>News Example</title></head><body><footer><a href="https://news.example/rss"><svg></svg></a></footer></body></html>`;
  const list = `<html><head><title>RSS-feeds - News Example</title></head><body><a href="/rss">RSS</a><form><input readonly name="rss-link" type="text" value="https://news.example/feed/v1/publications"></form></body></html>`;
  const { fetch, calls } = stub({
    [home]: page(home, html),
    "https://news.example/rss": page("https://news.example/rss", list),
    "https://news.example/feed/v1/publications": feedRes("https://news.example/feed/v1/publications", rss("News Example", WEEKLY, "https://news.example")),
  });
  const c = ok(await lookupLink(home, { fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => x.feedUrl), ["https://news.example/feed/v1/publications"]);
  assert.equal(calls.filter((u) => u === "https://news.example/rss").length, 1);
  assert.ok(!calls.includes("https://news.example/comic/rss"), calls.join("\n"));
});

test("a conventional address that answers with the site's feeds page is read as one, and a feed address shown in code or on a copy button counts", async () => {
  const home = "https://paper.example/";
  const list = `<html><body><p>Copy into your reader:</p><pre><code> https://paper.example/feeds/all.xml </code></pre><button data-clipboard-text="https://feeds.paper.example/sport">Copy</button>
    <input type="search" value="https://paper.example/about"></body></html>`;
  const { fetch, calls } = stub({
    [home]: page(home, `<html><head><title>Paper</title></head><body></body></html>`),
    "https://paper.example/rss": page("https://paper.example/rss", list),
    "https://paper.example/feeds/all.xml": feedRes("https://paper.example/feeds/all.xml", rss("Paper", WEEKLY, "https://paper.example")),
    "https://feeds.paper.example/sport": feedRes("https://feeds.paper.example/sport", rss("Paper Sport", WEEKLY.slice(0, 4), "https://paper.example")),
  });
  const c = ok(await lookupLink(home, { fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => x.feedUrl).sort(), ["https://feeds.paper.example/sport", "https://paper.example/feeds/all.xml"]);
  assert.ok(!calls.includes("https://paper.example/about"), "an address that does not look like a feed is not asked for");
});

test("a site that answers a guessed address with 'too many requests' gets no more guesses", async () => {
  const home = "https://strict.example/";
  const homePage = page(home, `<html><head><title>Strict</title></head><body></body></html>`);
  // The same site when its guessed address is a plain 404 is asked for all its usual addresses.
  const plain = stub({ [home]: homePage });
  const none = await lookupLink(home, { fetch: plain.fetch, now: NOW, retryDelayMs: 0 });
  assert.ok(!none.ok && none.reason === "nofeed");
  const { fetch, calls } = stub({ [home]: homePage, "https://strict.example/feed": fakeResponse("https://strict.example/feed", "<html>Slow down</html>", "text/html", 429) });
  const d = await lookupLink(home, { fetch, now: NOW, retryDelayMs: 0 });
  assert.ok(!d.ok);
  assert.equal(d.message, BUSY_MESSAGE);
  assert.ok(calls.length < plain.calls.length, `${calls.length} requests after a 429, ${plain.calls.length} when every guess is a 404`);
});

test("generic feed names become the site's name; a page's own feed link name is cleaned", async () => {
  const home = "https://blog.example/";
  const html = `<html><head><title>Dan's Blog</title><meta property="og:site_name" content="Dan's Blog">
    <link rel="alternate" type="application/rss+xml" title="Dan's Blog » Feed" href="/feed/"></head><body></body></html>`;
  const { fetch } = stub({ [home]: page(home, html), "https://blog.example/feed/": feedRes("https://blog.example/feed/", rss("Feed")) });
  const c = ok(await lookupLink(home, { fetch, now: NOW })).candidates[0]!;
  assert.equal(c.title, "Dan's Blog");
});

test("comment feeds are not offered next to a posts feed, and a page whose only feed is for comments goes on looking for its posts", async () => {
  const home = "https://blog.example/";
  const both = `<html><head><link rel="alternate" type="application/rss+xml" title="Comments for Blog" href="/comments/feed/"><link rel="alternate" type="application/rss+xml" title="Blog" href="/feed/"></head></html>`;
  const routes = { "https://blog.example/feed/": feedRes("https://blog.example/feed/", rss("Blog")), "https://blog.example/comments/feed/": feedRes("https://blog.example/comments/feed/", rss("Comments for Blog", WEEKLY.slice(0, 2))) };
  const c = ok(await lookupLink(home, { fetch: stub({ [home]: page(home, both), ...routes }).fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => x.via), [copy.labels.postsFeed]);
  // LitHub: the page advertises only a comments feed (that of its front page); the posts feed is at the usual address.
  const only = `<html><head><link rel="alternate" type="application/rss+xml" title="Literary Hub &raquo; Literary Hub Home Comments Feed" href="/home-page/feed/"></head></html>`;
  const lit = { "https://blog.example/home-page/feed/": feedRes("https://blog.example/home-page/feed/", rss("Literary Hub Home Comments", WEEKLY.slice(0, 2))), "https://blog.example/feed": feedRes("https://blog.example/feed", rss("Blog")) };
  const found = ok(await lookupLink(home, { fetch: stub({ [home]: page(home, only), ...lit }).fetch, now: NOW })).candidates;
  assert.deepEqual(found.map((x) => [x.via, x.feedUrl]), [[copy.labels.postsFeed, "https://blog.example/feed"]], "the comments feed is not offered, the posts feed is");
  // Nothing else to find: the answer is that there are only comments, not a comments feed passed off as the site's posts.
  const none = await lookupLink(home, { fetch: stub({ [home]: page(home, only), "https://blog.example/home-page/feed/": lit["https://blog.example/home-page/feed/"] }).fetch, now: NOW });
  assert.ok(!none.ok);
  assert.deepEqual([none.reason, none.message], ["nofeed", COMMENTS_ONLY_MESSAGE]);
  // Pasted as an address of its own, a comments feed is followed, and labelled.
  const direct = ok(await lookupLink("https://blog.example/home-page/feed/", { fetch: stub(lit).fetch, now: NOW })).candidates;
  assert.deepEqual(direct.map((x) => [x.via, x.feedUrl]), [[copy.labels.commentsFeed, "https://blog.example/home-page/feed/"]]);
});

test("a link to an empty \"Subscribe\" feed is the site's sign-up, not its posts: the search goes on; one the page advertises as its own, or a feed with posts, stays", async () => {
  const blog = "https://www.family.example/en/blog";
  const sub = "https://www.family.example/en/blog/subscribe.rss";
  const empty = `<?xml version="1.0"?><rss version="2.0"><channel><title>Subscribe</title><link>https://www.family.example/en/blog</link><description>x</description></channel></rss>`;
  const linked = `<html><head><title>Family Blog</title></head><body><a href="/en/blog/subscribe.rss">RSS</a></body></html>`;
  const posts = { "https://www.family.example/en/blog/feed": feedRes("https://www.family.example/en/blog/feed", rss("Family Blog")) };
  const withPosts = ok(await lookupLink(blog, { fetch: stub({ [blog]: page(blog, linked), [sub]: feedRes(sub, empty), ...posts }).fetch, now: NOW })).candidates;
  assert.deepEqual(withPosts.map((x) => x.feedUrl), ["https://www.family.example/en/blog/feed"]);
  const nothing = await lookupLink(blog, { fetch: stub({ [blog]: page(blog, linked), [sub]: feedRes(sub, empty) }).fetch, now: NOW });
  assert.ok(!nothing.ok && nothing.reason === "nofeed", JSON.stringify(nothing));
  // The same feed with posts in it is a feed; advertised by the page it is meant; pasted by the person it is followed.
  const full = rss("Subscribe");
  assert.deepEqual(ok(await lookupLink(blog, { fetch: stub({ [blog]: page(blog, linked), [sub]: feedRes(sub, full) }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [sub]);
  const advertised = `<html><head><link rel="alternate" type="application/rss+xml" title="Updates" href="/en/blog/subscribe.rss"></head></html>`;
  assert.deepEqual(ok(await lookupLink(blog, { fetch: stub({ [blog]: page(blog, advertised), [sub]: feedRes(sub, empty) }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [sub]);
  assert.deepEqual(ok(await lookupLink(sub, { fetch: stub({ [sub]: feedRes(sub, empty) }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [sub]);
});

test("a wiki article does not offer the whole wiki's recent changes as its feed; the special page itself and a pasted feed address still do", async () => {
  const article = "https://en.wiki.example/wiki/Example";
  const changes = "https://en.wiki.example/w/index.php?title=Special:RecentChanges&feed=atom";
  const head = `<meta name="generator" content="MediaWiki 1.44.0"><link rel="alternate" type="application/atom+xml" title="Wiki Atom feed" href="/w/index.php?title=Special:RecentChanges&amp;feed=atom">`;
  const articlePage = `<html><head><title>Example - Wiki</title>${head}</head><body><p>An example.</p></body></html>`;
  const recent = atom("Wiki - Recent changes [en]", "r1");
  const noFeed = await lookupLink(article, { fetch: stub({ [article]: page(article, articlePage), [changes]: feedRes(changes, recent, "application/atom+xml") }).fetch, now: NOW });
  assert.ok(!noFeed.ok && noFeed.reason === "nofeed", "the article has no feed of its own");
  // The page of an article's own history is its feed, and is not taken for the wiki's.
  const history = "https://en.wiki.example/w/index.php?title=Example&action=history&feed=atom";
  const own = `<html><head><meta name="generator" content="MediaWiki 1.44.0"><link rel="alternate" type="application/atom+xml" title="History" href="/w/index.php?title=Example&amp;action=history&amp;feed=atom"></head></html>`;
  assert.deepEqual(ok(await lookupLink(article, { fetch: stub({ [article]: page(article, own), [history]: feedRes(history, atom("Example history"), "application/atom+xml") }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [history]);
  // The recent-changes page offers its own feed, and a pasted feed address is followed as ever.
  const special = "https://en.wiki.example/wiki/Special:RecentChanges";
  const specialPage = `<html><head><title>Recent changes</title>${head}</head></html>`;
  assert.deepEqual(ok(await lookupLink(special, { fetch: stub({ [special]: page(special, specialPage), [changes]: feedRes(changes, recent, "application/atom+xml") }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [changes]);
  assert.deepEqual(ok(await lookupLink(changes, { fetch: stub({ [changes]: feedRes(changes, recent, "application/atom+xml") }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [changes]);
  // A site that is not a wiki and happens to use such an address keeps it.
  const plain = `<html><head><link rel="alternate" type="application/atom+xml" title="All" href="/w/index.php?title=Special:RecentChanges&amp;feed=atom"></head></html>`;
  assert.deepEqual(ok(await lookupLink(article, { fetch: stub({ [article]: page(article, plain), [changes]: feedRes(changes, recent, "application/atom+xml") }).fetch, now: NOW })).candidates.map((x) => x.feedUrl), [changes]);
});

test("a Discourse forum offers its latest topics first, and says the posts feed is every reply", async () => {
  const home = "https://forum.example/";
  const html = `<html><head><meta name="generator" content="Discourse 3.3.0"><link rel="alternate" type="application/rss+xml" title="Latest posts" href="https://forum.example/posts.rss"></head><body></body></html>`;
  const { fetch } = stub({
    [home]: page(home, html),
    "https://forum.example/posts.rss": feedRes("https://forum.example/posts.rss", rss("Example Forum - Latest posts", WEEKLY, "https://forum.example")),
    "https://forum.example/latest.rss": feedRes("https://forum.example/latest.rss", rss("Example Forum - Latest topics", WEEKLY.slice(0, 3), "https://forum.example")),
  });
  const c = ok(await lookupLink(home, { fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => [x.via, x.feedUrl]), [
    [copy.labels.latestTopics, "https://forum.example/latest.rss"],
    [copy.labels.allReplies, "https://forum.example/posts.rss"],
  ]);
  assert.equal(c[1]!.note, copy.discover.allRepliesNote);
});

// ---------- a single video ----------

test("a YouTube video link offers to keep the video, with its title, channel and picture, and the channel second", async () => {
  const CH = "UCaaaaaaaaaaaaaaaaaaaaaa";
  const watch = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  const oembed = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`;
  const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${CH}`;
  const body = JSON.stringify({ title: "A Very Good Video", author_name: "The Channel", author_url: `https://www.youtube.com/channel/${CH}`, thumbnail_url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" });
  const yt = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>The Channel</title><yt:channelId>${CH}</yt:channelId><link rel="alternate" href="https://www.youtube.com/channel/${CH}"/><entry><id>yt:video:dQw4w9WgXcQ</id><yt:videoId>dQw4w9WgXcQ</yt:videoId><title>A Very Good Video</title><link rel="alternate" href="${watch}"/><published>2026-11-01T10:00:00+00:00</published></entry></feed>`;
  const { fetch } = stub({ [oembed]: fakeResponse(oembed, body, "application/json"), [feedUrl]: fakeResponse(feedUrl, yt, "text/xml") });
  const d = ok(await lookupLink("https://youtu.be/dQw4w9WgXcQ?si=abc", { fetch, now: NOW, retryDelayMs: 0 }));
  assert.deepEqual(d.keep, { url: watch, kind: "video", title: "A Very Good Video", siteName: "YouTube", author: "The Channel", imageUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" });
  assert.equal(d.candidates[0]!.feedUrl, feedUrl);
  assert.equal(d.candidates[0]!.via, copy.labels.relatedChannelConfirm);
  // The video can be kept even when its channel's feed cannot be found.
  const noChannel = stub({ [oembed]: fakeResponse(oembed, JSON.stringify({ title: "Orphan", author_name: "Someone" }), "application/json") });
  const k = ok(await lookupLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ", { fetch: noChannel.fetch, now: NOW, retryDelayMs: 0 }));
  assert.equal(k.keep?.title, "Orphan");
  assert.deepEqual(k.candidates, []);
  // A video YouTube will not describe is still the old 'which channel' answer, with nothing to keep.
  const gone = await lookupLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ", { fetch: stub({}).fetch, now: NOW, retryDelayMs: 0 });
  assert.ok(!gone.ok);
});

// ---------- known services: sections and trouble ----------

test("a category page of a known blog service offers the category's own feed first and labels the blog's feed as the whole site", async () => {
  const category = "https://writer.wordpress.com/category/science/feed/";
  const whole = "https://writer.wordpress.com/feed/";
  const { fetch, calls } = stub({ [category]: feedRes(category, rss("Science – Writer", WEEKLY, "https://writer.wordpress.com")), [whole]: feedRes(whole, rss("Writer", WEEKLY.slice(0, 4), "https://writer.wordpress.com")) });
  const c = ok(await lookupLink("https://writer.wordpress.com/category/science/", { fetch, now: NOW })).candidates;
  assert.deepEqual(c.map((x) => [x.via, x.feedUrl]), [[copy.labels.sectionFeed, category], [copy.labels.wholeSiteFeed, whole]]);
  assert.equal(c[0]!.note, undefined);
  assert.equal(c[1]!.note, copy.feedChoice.wholeSiteNote);
  assert.deepEqual([...calls].sort(), [category, whole].sort(), "only the two feeds were asked for");

  // The blog's feeds live on another host than its pages (WordPress.com and Blogger blogs often do): same answer.
  const moved = stub({
    [category]: feedRes("https://blog.example.net/category/science/feed/", rss("Science – Writer", WEEKLY, "https://blog.example.net")),
    [whole]: feedRes("https://blog.example.net/feed/", rss("Writer", WEEKLY.slice(0, 4), "https://blog.example.net")),
  });
  const m = ok(await lookupLink("https://writer.wordpress.com/category/science/", { fetch: moved.fetch, now: NOW })).candidates;
  assert.deepEqual(m.map((x) => x.via), [copy.labels.sectionFeed, copy.labels.wholeSiteFeed]);

  // The category has no feed of its own: only the blog's remains, and it says it is the whole blog and why.
  const only = stub({ [whole]: feedRes(whole, rss("Writer", WEEKLY, "https://writer.wordpress.com")) });
  const w = ok(await lookupLink("https://writer.wordpress.com/category/science/", { fetch: only.fetch, now: NOW })).candidates;
  assert.deepEqual(w.map((x) => x.via), [copy.labels.wholeSiteFeed]);
  assert.equal(w[0]!.note, copy.feedChoice.wholeSiteFallbackNote);

  // A tag page and a post page are not the front page either; the front page is simply the blog's feed.
  const t = ok(await lookupLink("https://writer.wordpress.com/2026/01/a-post/", { fetch: only.fetch, now: NOW })).candidates;
  assert.deepEqual(t.map((x) => x.via), [copy.labels.wholeSiteFeed]);
  const front = ok(await lookupLink("https://writer.wordpress.com/", { fetch: only.fetch, now: NOW })).candidates;
  assert.deepEqual([front[0]!.via, front[0]!.note], [copy.labels.postsFeed, undefined]);
  // A Blogger label page works the same way.
  const label = "https://buzz.blogspot.com/feeds/posts/default/-/Tips";
  const base = "https://buzz.blogspot.com/feeds/posts/default";
  const b = ok(await lookupLink("https://buzz.blogspot.com/search/label/Tips", { fetch: stub({ [label]: feedRes(label, rss("Tips", WEEKLY, "https://buzz.blogspot.com/tips")), [base]: feedRes(base, rss("Buzz", WEEKLY, "https://buzz.blogspot.com")) }).fetch, now: NOW })).candidates;
  assert.deepEqual(b.map((x) => x.via), [copy.labels.sectionFeed, copy.labels.wholeSiteFeed]);
});

test("a known service's feeds timing out are not 'nothing to follow' when the page has nothing else either", async () => {
  const rel = "https://github.com/acme/tool/releases.atom";
  const tags = "https://github.com/acme/tool/tags.atom";
  const repo = "https://github.com/acme/tool";
  const repoPage = page(repo, `<html><head><title>acme/tool</title></head><body>A repository</body></html>`);
  const run = async (failure: SafeFetchResult) => {
    const fetch: FetchFn = async (url) => (url === rel || url === tags ? failure : url === repo ? repoPage : fakeResponse(url, "nope", "text/html", 404));
    return lookupLink(repo, { fetch, now: NOW });
  };
  const timed = await run(fakeFailure("timeout"));
  assert.ok(!timed.ok);
  assert.equal(timed.reason, "timeout");
  assert.equal(timed.message, TIMEOUT_MESSAGE);
  const busy = await run(fakeResponse(rel, "slow down", "text/html", 429));
  assert.ok(!busy.ok);
  assert.equal(busy.reason, "unreachable");
  assert.equal(busy.message, BUSY_MESSAGE);
  // Feeds that really are not there remain 'no feed'; and a feed the page itself advertises still wins over the trouble.
  const gone = await run(fakeResponse(rel, "nope", "text/html", 404));
  assert.ok(!gone.ok);
  assert.equal(gone.reason, "nofeed");
  const advertised = `<html><head><link rel="alternate" type="application/atom+xml" title="Commits" href="/acme/tool/commits/main.atom"></head></html>`;
  const commits = "https://github.com/acme/tool/commits/main.atom";
  const fetch: FetchFn = async (url) => (url === rel || url === tags ? fakeFailure("timeout") : url === repo ? page(repo, advertised) : url === commits ? feedRes(commits, atom("Commits"), "application/atom+xml") : fakeResponse(url, "nope", "text/html", 404));
  assert.equal(ok(await lookupLink(repo, { fetch, now: NOW })).candidates[0]!.feedUrl, commits);
});

// ---------- which feed is the page's, names, usual feed paths ----------

const GUARDIAN_PAGE = "https://www.theguardian.com/football/series/footballweekly";
const podcastRss = (title: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>${title}</title><link>${GUARDIAN_PAGE}</link><description>x</description>${WEEKLY.map((d, i) => `<item><title>Episode ${i + 1}</title><guid>e${i}</guid><pubDate>${d}</pubDate><enclosure url="https://audio.example/e${i}.mp3" length="1000" type="audio/mpeg"/></item>`).join("")}</channel></rss>`;

test("a series page whose show is a podcast offers the podcast feed first and preselects it, with the articles second", async () => {
  const podcast = `${GUARDIAN_PAGE}/podcast.xml`;
  const articles = `${GUARDIAN_PAGE}/rss`;
  const { fetch } = stub({
    [podcast]: feedRes(podcast, podcastRss("Football Weekly"), "application/xml"),
    [articles]: feedRes(articles, rss("Football Weekly | The Guardian", WEEKLY, GUARDIAN_PAGE)),
  });
  const d = ok(await lookupLink(GUARDIAN_PAGE, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.kind, c.via, c.matchesPage]), [["podcast", copy.labels.podcastFeed, true], ["feed", copy.labels.postsFeed, false]]);
  assert.equal(d.candidates[1]!.note, copy.known.guardianPodcastNote);
  // A series that is no podcast has no podcast.xml: the articles are offered alone, as before.
  const only = stub({ [articles]: feedRes(articles, rss("Football Weekly | The Guardian", WEEKLY, GUARDIAN_PAGE)) });
  const a = ok(await lookupLink(GUARDIAN_PAGE, { fetch: only.fetch, now: NOW }));
  assert.deepEqual(a.candidates.map((c) => c.via), [copy.labels.postsFeed]);
  assert.equal(a.candidates[0]!.matchesPage, undefined);
});

const HUB_PAGE = "https://journals.example/journal/ns";
const HUB_LIST = "https://journals.example/webFeedsRss";
const hubFeeds = ["cnp:Cancer Nursing Practice", "en:Emergency Nurse", "ebn:Evidence-Based Nursing", "ldp:Learning Disability Practice", "mhp:Mental Health Practice", "nr:Nurse Researcher", "ncyp:Nursing Children and Young People", "nm:Nursing Management", "ns:Nursing Standard", "phc:Primary Health Care"].map((x) => x.split(":") as [string, string]);
function hubRoutes(pageTitle: string, pageUrl = HUB_PAGE): Record<string, FetchRoute> {
  const list = `<html><head><title>Journals</title></head><body>${hubFeeds.map(([id, name]) => `<a href="/feeds/${id}">${name}</a>`).join("")}</body></html>`;
  return {
    [pageUrl]: page(pageUrl, `<html><head><title>${pageTitle}</title></head><body><a href="/webFeedsRss">RSS</a></body></html>`),
    [HUB_LIST]: page(HUB_LIST, list),
    ...Object.fromEntries(hubFeeds.map(([id, name]) => [`https://journals.example/feeds/${id}`, feedRes(`https://journals.example/feeds/${id}`, rss(name, WEEKLY, `https://journals.example/${id}`))])),
  };
}

test("a hub page that lists many journals' feeds offers the journal that was pasted, even when it is far down the list", async () => {
  const d = ok(await lookupLink(HUB_PAGE, { fetch: stub(hubRoutes("Nursing Standard")).fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage]), [["Nursing Standard", true]], "only the page's own feed, preselected");
});

test("a hub page with none of the listed feeds being the pasted journal offers a few and preselects none", async () => {
  const other = "https://journals.example/journal/zz";
  const d = ok(await lookupLink(other, { fetch: stub(hubRoutes("Something Else Entirely", other)).fetch, now: NOW }));
  assert.ok(d.candidates.length > 1);
  assert.ok(d.candidates.every((c) => c.matchesPage === false), "none is shown to be the page's own");
});

test("a page's own advertised feeds are its own; a front page's conventional feed is the site's", async () => {
  const home = "https://blog.example/";
  const html = `<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/feed/"><link rel="alternate" type="application/rss+xml" title="Notes" href="/notes/feed/"></head></html>`;
  const routes = { "https://blog.example/feed/": feedRes("https://blog.example/feed/", rss("Blog")), "https://blog.example/notes/feed/": feedRes("https://blog.example/notes/feed/", rss("Notes", WEEKLY.slice(0, 3))) };
  const advertised = ok(await lookupLink(home, { fetch: stub({ [home]: page(home, html), ...routes }).fetch, now: NOW })).candidates;
  assert.deepEqual(advertised.map((c) => c.matchesPage), [true, true]);
  const probed = ok(await lookupLink(home, { fetch: stub({ [home]: page(home, BARE), "https://blog.example/feed": feedRes("https://blog.example/feed", rss("Blog")) }).fetch, now: NOW })).candidates;
  assert.deepEqual(probed.map((c) => c.matchesPage), [true]);
});

test("a section's feed called by the site's name is named after the section too", async () => {
  const pageUrl = "https://www.bbc.example/sport/football/teams/liverpool";
  const html = `<html><head><title>Liverpool - Football - BBC Sport</title><meta property="og:site_name" content="BBC Sport"><link rel="alternate" type="application/rss+xml" title="BBC Sport RSS feed" href="https://feeds.bbc.example/sport/football/teams/liverpool/rss.xml"></head></html>`;
  const feed = "https://feeds.bbc.example/sport/football/teams/liverpool/rss.xml";
  const { fetch } = stub({ [pageUrl]: page(pageUrl, html), [feed]: feedRes(feed, rss("BBC Sport RSS feed", WEEKLY, "https://www.bbc.example/sport")) });
  const c = ok(await lookupLink(pageUrl, { fetch, now: NOW })).candidates[0]!;
  assert.equal(c.title, "BBC Sport – Liverpool");
});

test("machine feed titles are tidied when the page names the source", async () => {
  const home = "https://qc.example/";
  const html = `<html><head><title>Questionable Content</title><meta property="og:site_name" content="Questionable Content"><link rel="alternate" type="application/rss+xml" title="Subscribe via RSS" href="/QCRSS.xml"></head></html>`;
  const { fetch } = stub({ [home]: page(home, html), "https://qc.example/QCRSS.xml": feedRes("https://qc.example/QCRSS.xml", rss("QC RSS v2", WEEKLY, "https://qc.example")) });
  assert.equal(ok(await lookupLink(home, { fetch, now: NOW })).candidates[0]!.title, "Questionable Content");
});

test("a front page that failed (500) or refused (403) still gets the site's usual feed addresses tried, and says so", async () => {
  const feed = "https://comic.example/comic/rss";
  for (const status of [500, 403]) {
    const { fetch } = stub({ "https://comic.example/": fakeResponse("https://comic.example/", "<html>broken</html>", "text/html", status), [feed]: feedRes(feed, rss("Comic", WEEKLY, "https://comic.example"), "application/xml") });
    const d = ok(await lookupLink("https://comic.example/", { fetch, now: NOW }));
    assert.equal(d.candidates[0]!.feedUrl, feed, String(status));
    assert.ok(d.candidates[0]!.note?.includes(copy.discover.didntOpen(copy.discover.frontPage, status)), String(d.candidates[0]!.note));
  }
  // A bot wall that answers 401 without naming a way to sign in (DataDome) is a refusal too, not a password prompt.
  const wall = stub({ "https://comic.example/": fakeResponse("https://comic.example/", "<html>captcha</html>", "text/html", 401), [feed]: feedRes(feed, rss("Comic", WEEKLY, "https://comic.example"), "application/xml") });
  assert.equal(ok(await lookupLink("https://comic.example/", { fetch: wall.fetch, now: NOW })).candidates[0]!.feedUrl, feed);
  const walled = await lookupLink("https://comic.example/", { fetch: stub({ "https://comic.example/": fakeResponse("https://comic.example/", "<html>captcha</html>", "text/html", 401) }).fetch, now: NOW });
  assert.ok(!walled.ok && walled.message === copy.discover.refused, "not 'asks for a username and password'");
  // A page inside the site that fails says "that page", not "front page".
  const inner = stub({ "https://comic.example/strip/12": fakeResponse("https://comic.example/strip/12", "<html>broken</html>", "text/html", 500), "https://comic.example/rss": feedRes("https://comic.example/rss", rss("Comic", WEEKLY, "https://comic.example")) });
  const i = ok(await lookupLink("https://comic.example/strip/12", { fetch: inner.fetch, now: NOW }));
  assert.equal(i.candidates[0]!.note, `${copy.discover.didntOpen(copy.discover.thatPage, 500)} ${copy.feedChoice.wholeSiteNote}`, "and the whole-site note stays");
  // Nothing found at the usual addresses either: the answer is the front page's own, as before.
  const none = stub({ "https://comic.example/": fakeResponse("https://comic.example/", "<html>broken</html>", "text/html", 500) });
  const d = await lookupLink("https://comic.example/", { fetch: none.fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.message, copy.discover.siteProblems(500));
  // A page that is not found is a typing mistake, not a reason to look around the site.
  const gone = stub({ "https://comic.example/": fakeResponse("https://comic.example/", "nope", "text/html", 404), "https://comic.example/feed": feedRes("https://comic.example/feed", rss("Comic")) });
  const g = await lookupLink("https://comic.example/", { fetch: gone.fetch, now: NOW });
  assert.ok(!g.ok && g.message === copy.discover.notFoundAt(404));
  assert.deepEqual(gone.calls, ["https://comic.example/"], "nothing else was asked for");
});

test("publisher software that names its feed after its format is found by the second wave of usual addresses", async () => {
  const home = "https://esurf.example/";
  const feed = "https://esurf.example/xml/rss2_0.xml";
  const { fetch, calls } = stub({ [home]: page(home, BARE), [feed]: feedRes(feed, rss("Earth Surface Dynamics", WEEKLY, home), "application/xml") });
  const d = ok(await lookupLink(home, { fetch, now: NOW }));
  assert.equal(d.candidates[0]!.feedUrl, feed);
  assert.ok(calls.includes("https://esurf.example/feed") && calls.includes("https://esurf.example/rss.php"), "the first wave was asked before the second");
  // A site that has none of them is "no feed" after the second wave too.
  const none = await lookupLink(home, { fetch: stub({ [home]: page(home, BARE) }).fetch, now: NOW });
  assert.ok(!none.ok && none.reason === "nofeed");
});

test("feed links in the page's own body: the one that is about this page is offered, the other journals' are not", async () => {
  const html = `<html><head><title>Nursing Standard</title></head><body>${hubFeeds.slice(0, 5).map(([id, name]) => `<a href="/feeds/${id}">${name} RSS</a>`).join("")}<a href="/feeds/ns">RSS</a></body></html>`;
  const routes = hubRoutes("x");
  delete routes[HUB_LIST];
  const d = ok(await lookupLink(HUB_PAGE, { fetch: stub({ ...routes, [HUB_PAGE]: page(HUB_PAGE, html) }).fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage]), [["Nursing Standard", true]]);
});

test("a hub of many journals' feeds offers the pasted journal when its slug is several words, however far down the list it is", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `Journal number ${i + 1}`);
  const slugOf = (n: string) => n.toLowerCase().replace(/ /g, "-");
  const own = "Nursing Standard";
  const all = [...names, own];
  const pageUrl = "https://journals.example/journal/nursing-standard";
  const list = `<html><head><title>Journals</title></head><body>${all.map((n) => `<a href="/feeds/${slugOf(n)}">${n === own ? "RSS" : `${n} RSS`}</a>`).join("")}</body></html>`;
  const routes: Record<string, FetchRoute> = {
    [pageUrl]: page(pageUrl, `<html><head><title>Something unrelated</title></head><body><a href="/webFeedsRss">RSS feeds</a></body></html>`),
    "https://journals.example/webFeedsRss": page("https://journals.example/webFeedsRss", list),
    ...Object.fromEntries(all.map((n) => [`https://journals.example/feeds/${slugOf(n)}`, feedRes(`https://journals.example/feeds/${slugOf(n)}`, rss(n, WEEKLY, "https://journals.example"))])),
  };
  const d = ok(await lookupLink(pageUrl, { fetch: stub(routes).fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage]), [[own, true]]);
});

// ---------- the cost of one lookup ----------

/** A site whose every address answers with a page on another host, as a login wall or a parked domain does. */
function elsewhereStub(front: SafeFetchResult) {
  const calls: string[] = [];
  const fetch: FetchFn = async (url) => {
    calls.push(url);
    if (url === "https://wall.example/") return front;
    return fakeResponse("https://login.example/sso", "<html><body>Sign in</body></html>", "text/html", 200, { redirects: [url] });
  };
  return { fetch, calls };
}

/** A request to the site itself, not the registry discovery asks last. */
const atSite = (url: string): boolean => !url.startsWith("https://www.wikidata.org/");

/** The requests a lookup made to the site itself, as against the registry it asks last. */
const siteCalls = (calls: string[]): string[] => calls.filter(atSite);

test("probing a site's usual addresses stops at the first batch of each wave when they all lead to another host", async () => {
  // The same site with plain 404s at its usual addresses is probed through every batch.
  const refused = fakeResponse("https://wall.example/", "<html>no</html>", "text/html", 403);
  const control = stub({ "https://wall.example/": refused });
  assert.ok(!(await lookupLink("https://wall.example/", { fetch: control.fetch, now: NOW })).ok);
  const { fetch, calls } = elsewhereStub(refused);
  const d = await lookupLink("https://wall.example/", { fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.message, copy.discover.refused);
  assert.ok(siteCalls(calls).length < siteCalls(control.calls).length, `${siteCalls(calls).length} requests when every address leads elsewhere, ${siteCalls(control.calls).length} when each is a 404`);
  assert.ok(calls.some((c) => !atSite(c)), "and, with nothing found, Wikidata is still asked");
  // The same for a page that opened but has no feed.
  const plainPage = fakeResponse("https://wall.example/", "<html><head><title>Plain</title></head></html>", "text/html");
  const openControl = stub({ "https://wall.example/": plainPage });
  await lookupLink("https://wall.example/", { fetch: openControl.fetch, now: NOW });
  const open = elsewhereStub(plainPage);
  const n = await lookupLink("https://wall.example/", { fetch: open.fetch, now: NOW });
  assert.ok(!n.ok);
  assert.ok(siteCalls(open.calls).length < siteCalls(openControl.calls).length);
});

test("the usual addresses are not followed through long redirect chains, and one lookup has a cap on what it asks", async () => {
  // A redirect chain of three hops from /feed ends at a real feed; a fetcher that honours the redirect limit it is given refuses it.
  const home = "https://chain.example/";
  const target = "https://chain.example/real-feed.xml";
  const hopped: FetchFn = async (url, o) => {
    if (url === home) return page(home, BARE);
    if (url === "https://chain.example/feed") {
      const redirects = [url, "https://chain.example/a", "https://chain.example/b"];
      return (o?.maxRedirects ?? 10) >= redirects.length ? feedRes(target, rss("Chain", WEEKLY, "https://chain.example"), "application/rss+xml") : fakeFailure("unreachable", "Too many redirects");
    }
    return fakeResponse(url, "nope", "text/html", 404);
  };
  const d = await lookupLink(home, { fetch: hopped, now: NOW });
  assert.ok(!d.ok && d.reason === "nofeed", "a feed behind three redirects at a conventional address is not found there");
  // Every address answers 404: the cap ends the probing, and what was found so far (nothing) is the answer.
  const calls: string[] = [];
  const answer = (url: string) => url === "https://plain.example/" ? fakeResponse(url, BARE, "text/html") : fakeResponse(url, "nope", "text/html", 404);
  const nothing: FetchFn = async (url) => { calls.push(url); return answer(url); };
  const capped = await lookupLink("https://plain.example/", { fetch: nothing, now: NOW, maxRequests: 7 });
  assert.ok(!capped.ok && capped.reason === "nofeed");
  // The cap is on what the site is asked; Wikidata gets its own small allowance after it (wikidata.test.ts).
  assert.ok(siteCalls(calls).length <= 7, `${calls.length} requests`);
  const unlimited: string[] = [];
  await lookupLink("https://plain.example/", { fetch: async (url) => { unlimited.push(url); return answer(url); }, now: NOW });
  assert.ok(unlimited.length > 7, "without the small cap the probing goes on");
});

test("one address that leads elsewhere ends that batch of usual addresses, not the whole lookup", async () => {
  const home = "https://odd.example/";
  const feed = "https://odd.example/comic/rss";
  const site = (feedLeadsElsewhere: boolean): { fetch: FetchFn; calls: string[] } => {
    const calls: string[] = [];
    const fetch: FetchFn = async (url) => {
      calls.push(url);
      if (url === home) return page(home, BARE);
      if (url === feed) return feedRes(feed, rss("Odd comic", WEEKLY, home), "application/xml");
      // /feed alone is sent to another host's page; the rest are plain 404s.
      if (feedLeadsElsewhere && url === "https://odd.example/feed") return fakeResponse("https://cdn.example/landing", "<html>x</html>", "text/html", 200, { redirects: [url] });
      return fakeResponse(url, "nope", "text/html", 404);
    };
    return { fetch, calls };
  };
  const odd = site(true);
  const d = ok(await lookupLink(home, { fetch: odd.fetch, now: NOW }));
  assert.equal(d.candidates[0]!.feedUrl, feed, "the second wave still ran and found it");
  const plain = site(false);
  ok(await lookupLink(home, { fetch: plain.fetch, now: NOW }));
  assert.ok(odd.calls.length < plain.calls.length, "the rest of the first wave was skipped");
});

test("redirects count toward the cap, and a lookup that hit the cap says so instead of 'took too long'", async () => {
  const home = "https://maze.example/";
  const maze = (redirected: boolean) => {
    const calls: string[] = [];
    // Every address answers after two redirects when `redirected`; the cap is a handful of requests.
    const fetch: FetchFn = async (url) => {
      calls.push(url);
      if (url === home) return page(home, BARE);
      return fakeResponse(url, "nope", "text/html", 404, redirected ? { redirects: [`${url}?a`, `${url}?b`] } : {});
    };
    return { fetch, calls };
  };
  const straight = maze(false);
  await lookupLink(home, { fetch: straight.fetch, now: NOW, maxRequests: 10 });
  const redirected = maze(true);
  const d = await lookupLink(home, { fetch: redirected.fetch, now: NOW, maxRequests: 10 });
  assert.ok(!d.ok);
  assert.ok(siteCalls(redirected.calls).length < siteCalls(straight.calls).length, "the redirects used the cap up");
  assert.equal(d.reason, "nofeed");
  assert.equal(d.message, copy.discover.cap);
  assert.notEqual(d.message, copy.discover.timeout);
  assert.notEqual(d.message, copy.discover.busy);
});

// ---------- a bare host that refuses, fails or does not answer ----------

/** A bot challenge in front of the bare name, as Cloudflare puts in front of spab.org.uk: every request is answered 403. */
const challenge = (url: string): SafeFetchResult => fakeResponse(url, "<html><title>Just a moment...</title></html>", "text/html", 403);
const WWW_HOME = `<html><head><title>SPAB</title><link rel="alternate" type="application/rss+xml" title="SPAB news" href="/news/rss.xml"></head></html>`;

test("a bare host that answers 403, fails or does not answer is asked again as www., and the site's feed found there is offered", async () => {
  const feed = "https://www.spab.example/news/rss.xml";
  const wwwOk = { "https://www.spab.example/": page("https://www.spab.example/", WWW_HOME), [feed]: feedRes(feed, rss("SPAB news", WEEKLY, "https://www.spab.example")) };
  const refusals: [string, (url: string) => SafeFetchResult][] = [
    ["a bot challenge (403)", challenge],
    ["a broken front (503)", (url) => fakeResponse(url, "down", "text/html", 503)],
    ["no connection", () => fakeFailure("unreachable", "We couldn't connect to that website.")],
    ["no such name", () => ({ ok: false, reason: "unreachable", message: "We couldn't find that website.", detail: "dns ENOTFOUND" })],
    ["a timeout", () => fakeFailure("timeout")],
  ];
  for (const [name, refuse] of refusals) {
    // Typed bare: https first, then http for each host.
    const bare = stub({ "https://spab.example/": refuse, "http://spab.example/": refuse, ...wwwOk });
    const d = ok(await lookupLink("spab.example", { fetch: bare.fetch, now: NOW }));
    assert.equal(d.candidates[0]!.feedUrl, feed, name);
    assert.equal(d.url, "https://spab.example/", `${name}: the answer is to what was typed`);
    assert.ok(!bare.calls.some((c) => /^https?:\/\/spab\.example\/(?!$)/.test(c)), `${name}: the bare host's usual addresses were not probed once www. had answered`);
    // Typed with a scheme and a path, the same host trouble is met the same way, and the path is kept.
    const inner = stub({ "https://spab.example/news": refuse, "https://www.spab.example/news": page("https://www.spab.example/news", WWW_HOME), [feed]: feedRes(feed, rss("SPAB news", WEEKLY, "https://www.spab.example")) });
    assert.equal(ok(await lookupLink("https://spab.example/news", { fetch: inner.fetch, now: NOW })).candidates[0]!.feedUrl, feed, `${name}: with a path`);
  }
});

test("when www. fails too, or is no better, the answer is the bare host's own, as before", async () => {
  // Both refuse: the 403's message, and the bare host's usual addresses are still looked at.
  const both = stub({ "https://spab.example/": challenge("https://spab.example/"), "https://www.spab.example/": challenge("https://www.spab.example/") });
  const d = await lookupLink("https://spab.example/", { fetch: both.fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.message, copy.discover.refused);
  assert.ok(both.calls.includes("https://spab.example/feed"), "the usual addresses of the bare host are tried after www. was");
  // www. does not exist: nothing changes for the person.
  const missing = stub({ "https://spab.example/": challenge("https://spab.example/") });
  const m = await lookupLink("https://spab.example/", { fetch: async (url) => (url.includes("//www.") ? { ok: false, reason: "unreachable", message: "x", detail: "dns ENOTFOUND" } : missing.fetch(url)), now: NOW });
  assert.ok(!m.ok && m.message === copy.discover.refused);
  // A www. that opens but has no feed says so, rather than the bare host's 403.
  const none = stub({ "https://spab.example/": challenge("https://spab.example/"), "https://www.spab.example/": page("https://www.spab.example/", BARE) });
  const n = await lookupLink("https://spab.example/", { fetch: none.fetch, now: NOW });
  assert.ok(!n.ok && n.reason === "nofeed");
  // A www. that sends people to another site (a login, a parked page) is not the site's own page.
  const away = elsewhereStub(challenge("https://wall.example/"));
  const a = await lookupLink("https://wall.example/", { fetch: away.fetch, now: NOW });
  assert.ok(!a.ok && a.message === copy.discover.refused);
});

test("what is no trouble of the host is not retried: a page that is not found, a site asking for slowness, a host that works", async () => {
  for (const status of [404, 410, 429, 401]) {
    const s = stub({ "https://spab.example/": fakeResponse("https://spab.example/", "x", "text/html", status, status === 401 ? { headers: { "www-authenticate": "Basic" } } : {}) });
    await lookupLink("https://spab.example/", { fetch: s.fetch, now: NOW });
    assert.deepEqual(s.calls.filter(atSite), ["https://spab.example/"], String(status));
  }
  const works = stub({ "https://spab.example/": page("https://spab.example/", WWW_HOME), "https://spab.example/news/rss.xml": feedRes("https://spab.example/news/rss.xml", rss("SPAB news")) });
  ok(await lookupLink("https://spab.example/", { fetch: works.fetch, now: NOW }));
  assert.ok(!works.calls.some((c) => c.includes("//www.")), "a host that answers is never asked for its www. form");
  // A name that already has it, or a number, a single word or a port, has none.
  // A port written after the name, even the default one that the address then leaves out, is the person's own name to the letter.
  for (const typed of ["https://www.spab.example/", "https://203.0.113.9/", "https://spab.example:8443/", "http://[2001:db8::1]/", "https://spab.example:443/", "http://spab.example:80/", "spab.example:443", "feed://spab.example:80/rss"]) {
    const s = stub({});
    await lookupLink(typed, { fetch: async (url) => { s.calls.push(url); return challenge(url); }, now: NOW, testAllowAddress: () => true });
    assert.ok(!s.calls.filter(atSite).some((c) => c.startsWith("https://www.www.") || (!typed.includes("www.") && c.includes("//www."))), typed);
  }
});

test("an explicit port stays known after the address drops a default one, and a name with a port has no www. form", () => {
  for (const typed of ["https://spab.example:443/", "http://spab.example:80/", "spab.example:443", "https://spab.example:8443/", "feed://spab.example:80/rss"]) {
    const n = normalizeInput(typed);
    assert.ok(n.ok, typed);
    assert.equal(n.explicitPort, true, typed);
    assert.equal(wwwAlternative(n), null, typed);
  }
  for (const typed of ["https://spab.example/", "http://spab.example/news", "spab.example", "feed://spab.example/rss"]) {
    const n = normalizeInput(typed);
    assert.ok(n.ok, typed);
    assert.equal(n.explicitPort, false, typed);
    assert.equal(wwwAlternative(n)?.url.startsWith("https://www.spab.example/"), true, typed);
  }
  assert.equal(normalizeInput("https://spab.example:443/")?.ok && (normalizeInput("https://spab.example:443/") as { url: string }).url, "https://spab.example/", "the address itself is still the clean one");
});

/** A fetcher whose bare host takes the connection and says nothing: it times out at once, and `asked` keeps the time each request was allowed. */
function hangingBare(answers: Record<string, SafeFetchResult>): { fetch: FetchFn; calls: string[]; allowedMs: Map<string, number | undefined> } {
  const calls: string[] = [];
  const allowedMs = new Map<string, number | undefined>();
  const fetch: FetchFn = async (url, o) => {
    calls.push(url);
    allowedMs.set(url, o?.timeoutMs);
    return answers[url] ?? fakeFailure("timeout");
  };
  return { fetch, calls, allowedMs };
}

test("a bare host that uses up its time on https is asked as www. before its plain-http form, and its first try is held to half the budget", async () => {
  const feed = "https://www.spab.example/news/rss.xml";
  const wwwOk = { "https://www.spab.example/": page("https://www.spab.example/", WWW_HOME), [feed]: feedRes(feed, rss("SPAB news", WEEKLY, "https://www.spab.example")) };
  const budgetMs = 1200;
  // Typed bare, so both https and http are tried for each host.
  const found = hangingBare(wwwOk);
  const d = ok(await lookupLink("spab.example", { fetch: found.fetch, now: NOW, timeoutMs: budgetMs }));
  assert.equal(d.candidates[0]!.feedUrl, feed, "the site's feed was found on www.");
  assert.ok(found.allowedMs.get("https://spab.example/")! <= budgetMs / 2, "the bare host may not take the time the other host needs");
  assert.ok(found.calls.indexOf("https://www.spab.example/") < (found.calls.indexOf("http://spab.example/") === -1 ? Infinity : found.calls.indexOf("http://spab.example/")), `www. before the bare host's http form: ${found.calls.join(" ")}`);
  // When www. says nothing either, the bare host's http form still gets its turn.
  const nothing = hangingBare({});
  const f = await lookupLink("spab.example", { fetch: nothing.fetch, now: NOW, timeoutMs: budgetMs });
  assert.ok(!f.ok);
  assert.equal(nothing.calls[0], "https://spab.example/");
  assert.equal(nothing.calls[1], "https://www.spab.example/", "the www. form is the second request, not the last");
  assert.ok(nothing.calls.includes("http://spab.example/"), "the plain-http form was tried after www.");
  // www. that fails at once leaves the bare host's http form its turn.
  const quick = hangingBare({ "https://www.spab.example/": fakeFailure("unreachable"), "http://www.spab.example/": fakeFailure("unreachable"), "http://spab.example/": page("http://spab.example/", WWW_HOME.replace("/news/rss.xml", "http://spab.example/news/rss.xml")), "http://spab.example/news/rss.xml": feedRes("http://spab.example/news/rss.xml", rss("SPAB news")) });
  const h = ok(await lookupLink("spab.example", { fetch: quick.fetch, now: NOW, timeoutMs: budgetMs }));
  assert.equal(h.candidates[0]!.feedUrl, "http://spab.example/news/rss.xml", "the plain-http form still answers when https and www. do not");
});

test("the www. form is judged like any pasted address: a name that resolves to a private address is refused before anything connects", async () => {
  const connected: string[] = [];
  const resolver = async (host: string): Promise<string[]> => {
    if (host === "www.spab.example") return ["10.0.0.7"];
    throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  };
  const d = await lookupLink("spab.example", { resolver, now: NOW, fetch: async (url, o) => { connected.push(url); return (await import("./safe-fetch.ts")).safeFetch(url, o); } });
  assert.ok(!d.ok);
  assert.equal(d.message, MISSING_HOST_MESSAGE, "the person is told what the typed name did");
  assert.ok(connected.includes("https://www.spab.example/"), "it was asked for, and the address rules stopped it");
  // An internal name has no www. form at all.
  assert.equal(wwwAlternative({ url: "https://intranet.local/", httpFallback: null }), null);
});

test("wwwAlternative: the www. form of a plain name, with its http fallback, and none for anything else", () => {
  assert.deepEqual(wwwAlternative({ url: "https://spab.org.uk/", httpFallback: "http://spab.org.uk/" }), { url: "https://www.spab.org.uk/", httpFallback: "http://www.spab.org.uk/" });
  assert.deepEqual(wwwAlternative({ url: "https://spab.org.uk/news?x=1", httpFallback: null }), { url: "https://www.spab.org.uk/news?x=1", httpFallback: null });
  assert.deepEqual(wwwAlternative({ url: "https://blog.example.com/", httpFallback: null })?.url, "https://www.blog.example.com/");
  for (const url of ["https://www.spab.org.uk/", "https://spab.org.uk:8443/", "https://localhost/", "https://203.0.113.9/", "https://[2001:db8::1]/", "https://intranet/", "https://printer.local/", "not a url"]) {
    assert.equal(wwwAlternative({ url, httpFallback: null }), null, url);
  }
});
