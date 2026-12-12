import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { lookupLink } from "./link-lookup.ts";
import type { BridgeClient } from "./link-lookup.ts";
import { accountLinks, accountUrl, namedLikeSite, siteKeys, siteNames } from "./linked-accounts.ts";
import { fakeResponse, okDraft as ok, stubFetch as stub } from "./testing.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/linked-accounts/${name}`, import.meta.url), "utf8");
const NOW = () => new Date("2026-12-12T12:00:00Z");

test("account links: a channel, a profile, a publication or a show; never a video, a post or another page of the service", () => {
  const yes: [string, string][] = [
    ["https://youtube.com/@hankschannel", "https://www.youtube.com/@hankschannel"],
    ["https://m.youtube.com/channel/UCC8FSfSnbjiZ6vGr68ZLtzg", "https://www.youtube.com/channel/UCC8FSfSnbjiZ6vGr68ZLtzg"],
    ["https://www.youtube.com/c/nerdcon", "https://www.youtube.com/c/nerdcon"],
    ["https://bsky.app/profile/HankGreen.bsky.social", "https://bsky.app/profile/hankgreen.bsky.social"],
    ["https://www.instagram.com/bbnomula/", "https://www.instagram.com/bbnomula/"],
    ["https://astralcodexten.substack.com/", "https://astralcodexten.substack.com/"],
    ["https://substack.com/@scottalexander", "https://substack.com/@scottalexander"],
    ["https://podcasts.apple.com/us/podcast/dear-hank-john/id1002937870", "https://podcasts.apple.com/us/podcast/dear-hank-john/id1002937870"],
    ["https://someband.bandcamp.com", "https://someband.bandcamp.com/"],
    ["https://t.me/durov", "https://t.me/durov"],
    ["https:\\/\\/www.youtube.com\\/@escaped", "https://www.youtube.com/@escaped"],
  ];
  for (const [raw, want] of yes) assert.equal(accountUrl(raw), want, raw);
  for (const raw of [
    "https://www.youtube.com/watch?v=xh5GUtNa9bI", "https://youtu.be/2j8ALtAxOjE", "https://www.youtube.com/playlist?list=PL1", "https://www.youtube.com/@x/videos",
    "https://www.instagram.com/p/abc/", "https://www.instagram.com/explore/", "https://bsky.app/profile/x.bsky.social/post/3k", "https://astralcodexten.substack.com/p/post",
    "https://podcasts.apple.com/us/podcast/dear-hank-john/id1002937870?i=1000", "https://open.spotify.com/show/6e4HNBdPvjDOHKVf82oMEk", "https://www.tiktok.com/@x",
    "https://twitter.com/bbnomula", "https://www.facebook.com/bbnomula", "https://example.org/@someone", "https://someband.bandcamp.com/album/x",
  ]) assert.equal(accountUrl(raw), null, raw);
});

test("Hank Green's site: the accounts its script names, and only those named like the site are his by name", () => {
  const links = accountLinks("<html><head><title>Hank Green</title></head></html>", [fixture("hankgreen-content.txt")], "https://www.hankgreen.com/");
  const urls = links.map((l) => l.url);
  for (const u of ["https://www.youtube.com/@hankschannel", "https://www.youtube.com/@vlogbrothers", "https://bsky.app/profile/hankgreen.bsky.social", "https://www.instagram.com/hankgreen/"]) assert.ok(urls.includes(u), u);
  assert.ok(!urls.some((u) => /watch|playlist|spotify|tiktok/.test(u)), "no video, playlist or service without feeds");
  assert.equal(new Set(urls).size, urls.length, "each once");
  const keys = siteKeys("https://www.hankgreen.com/", ["Hank Green"]);
  assert.ok(namedLikeSite("https://www.youtube.com/@hankschannel", "Hank Green", keys), "the channel's title is the site's name");
  assert.ok(namedLikeSite("https://bsky.app/profile/hankgreen.bsky.social", "", keys), "the handle is");
  for (const [u, title] of [["https://www.youtube.com/@vlogbrothers", "vlogbrothers"], ["https://www.youtube.com/@scishow", "SciShow"], ["https://podcasts.apple.com/us/podcast/dear-hank-john/id1002937870", "Dear Hank & John"]]) {
    assert.ok(!namedLikeSite(u!, title!, keys), `${title} is another account the site links to`);
  }
});

test("names: a generic title word or a short name never makes an account the site's", () => {
  const keys = siteKeys("https://www.example.com/", siteNames("<title>Home | News</title>", "https://www.example.com/"));
  assert.deepEqual(keys, ["example"]);
  assert.ok(!namedLikeSite("https://www.youtube.com/@homenews", "Home News", keys));
  assert.ok(!namedLikeSite("https://www.youtube.com/@abc", "ABC", siteKeys("https://abc.example/", [])), "three letters are too few to tell");
});

const channel = "https://www.youtube.com/channel/UCC8FSfSnbjiZ6vGr68ZLtzg";
const channelFeed = "https://www.youtube.com/feeds/videos.xml?channel_id=UCC8FSfSnbjiZ6vGr68ZLtzg";
const videos = (title: string) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>${title}</title><link rel="alternate" href="${channel}"/><author><name>${title}</name></author>${[1, 2, 3].map((i) => `<entry><id>yt:video:v${i}</id><yt:videoId>v${i}</yt:videoId><title>Video ${i}</title><link rel="alternate" href="https://www.youtube.com/watch?v=v${i}"/><published>2026-12-0${i}T10:00:00Z</published></entry>`).join("")}</feed>`;
/** The bridge reads every Instagram account as one called after its key. */
const instagram: BridgeClient = async (t) => ({ status: 200, body: Buffer.from(`<?xml version="1.0"?><rss version="2.0"><channel><title>${t.key}</title><link>https://www.instagram.com/${t.key}/</link><description>x</description>${[1, 2].map((i) => `<item><title>Post ${i}</title><link>https://www.instagram.com/p/${t.key}${i}/</link><guid>${t.key}${i}</guid><pubDate>Mon, 0${i} Dec 2026 10:00:00 GMT</pubDate></item>`).join("")}</channel></rss>`) });

test("bbno$'s site has no feed: its YouTube channel and Instagram are offered, none chosen; the label's Instagram it also links to is not", async () => {
  const page = "https://bbnomula.com/";
  const { fetch } = stub({ [page]: fakeResponse(page, fixture("bbnomula.html"), "text/html"), [channelFeed]: fakeResponse(channelFeed, videos("bbno$"), "application/atom+xml") });
  const d = ok(await lookupLink(page, { fetch, now: NOW, bridge: instagram, bridgeServes: (s) => s.id === "instagram" }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.route, c.linkedAccount, c.matchesPage]).sort(), [["bbno$", "linked-account", true, false], ["bbnomula", "linked-account", true, false]]);
  assert.ok(!d.candidates.some((c) => c.title === "funjob.ca"));
});

test("an account the page vouches for (rel=me) is offered whatever its name; one it only links to, named otherwise, is not", async () => {
  const page = "https://writer.example/";
  const rss = (u: string, title: string) => fakeResponse(u, `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>https://bsky.app/</link><description>x</description><item><title>Post</title><link>${u}/1</link><guid>${u}1</guid><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`, "application/rss+xml");
  const html = `<html><head><title>Jane Doe</title></head><body><a rel="me" href="https://bsky.app/profile/pseudonym.bsky.social">Bluesky</a><a href="https://bsky.app/profile/friend.bsky.social">A friend</a></body></html>`;
  const { fetch } = stub({
    [page]: fakeResponse(page, html, "text/html"),
    "https://bsky.app/profile/pseudonym.bsky.social/rss": rss("https://bsky.app/profile/pseudonym.bsky.social/rss", "Pseudonym"),
    "https://bsky.app/profile/friend.bsky.social/rss": rss("https://bsky.app/profile/friend.bsky.social/rss", "A friend"),
  });
  const d = ok(await lookupLink(page, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => c.feedUrl), ["https://bsky.app/profile/pseudonym.bsky.social/rss"]);

  const others = stub({ [page]: fakeResponse(page, html.replace(' rel="me"', ""), "text/html") });
  const e = await lookupLink(page, { fetch: others.fetch, now: NOW });
  assert.ok(!e.ok && e.reason === "nofeed", "accounts that aren't the site's leave the answer as it was");
});

test("structured data vouches for the accounts of the page's own entities, not of an author or performer inside them", () => {
  const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
  const html =
    ld({ "@context": "https://schema.org", "@type": "Organization", sameAs: ["https://www.youtube.com/@venue"] }) +
    ld({ "@graph": [{ "@type": "WebSite", sameAs: "https://bsky.app/profile/venue.example" }] }) +
    ld({ "@type": "Event", performer: { "@type": "MusicGroup", sameAs: ["https://www.instagram.com/someband/"] } });
  assert.deepEqual(accountLinks(html, [], "https://venue.example/"), [
    { url: "https://www.youtube.com/@venue", vouched: true },
    { url: "https://bsky.app/profile/venue.example", vouched: true },
    { url: "https://www.instagram.com/someband/", vouched: false },
  ]);
});

test("names: whole names or their first words, never part of a word; a deeper page's title is not the site's name", () => {
  const front = (html: string, url = "https://time.example/") => {
    const names = siteNames(html, url);
    return { names, keys: siteKeys(url, names) };
  };
  const time = front("<title>Time</title>");
  assert.ok(!namedLikeSite("https://bsky.app/profile/nytimes.com", "The New York Times", time.keys, time.names), "Time isn't The New York Times");
  const kurz = front("<title>Kurzgesagt</title>", "https://kurzgesagt.org/");
  assert.ok(namedLikeSite("https://www.youtube.com/@kurzgesagt", "Kurzgesagt – In a Nutshell", kurz.keys, kurz.names), "the channel's first word is the site's name");
  const mkbhd = front(`<meta property="og:site_name" content="Marques Brownlee Official">`, "https://mkbhd.com/");
  assert.ok(namedLikeSite("https://www.youtube.com/@mkbhd", "Marques Brownlee", mkbhd.keys, mkbhd.names), "the site name's first words are the channel's");
  const venue = "https://quietvenue.example/events/hank-green";
  const guest = { names: siteNames(`<title>Hank Green | Quiet Venue</title><meta property="og:site_name" content="Quiet Venue">`, venue), url: venue };
  assert.deepEqual(guest.names, ["Quiet Venue"]);
  assert.ok(!namedLikeSite("https://bsky.app/profile/hankgreen.bsky.social", "Hank Green", siteKeys(venue, guest.names), guest.names), "the guest's name is the event page's title, not the venue's");
  assert.deepEqual(siteNames("<title>Hank Green | Quiet Venue</title>", venue), [], "a deeper page's title names that page");
});

test("structured data: a graph's website and the publisher it names vouch; a performer in the graph doesn't", () => {
  const graph = { "@context": "https://schema.org", "@graph": [
    { "@type": "WebSite", "@id": "#site", publisher: { "@id": "#org" } },
    { "@type": "Organization", "@id": "#org", sameAs: ["https://www.youtube.com/@venue"] },
    { "@type": "Event", performer: { "@id": "#guest" } },
    { "@type": "Person", "@id": "#guest", sameAs: ["https://bsky.app/profile/guest.example"] },
  ] };
  const links = accountLinks(`<script type="application/ld+json">${JSON.stringify(graph)}</script>`, [], "https://venue.example/");
  assert.deepEqual(links, [{ url: "https://www.youtube.com/@venue", vouched: true }, { url: "https://bsky.app/profile/guest.example", vouched: false }]);
});

test("a linked Substack profile gives only the person's own publication, never one they only write for", async () => {
  const page = "https://janedoe.example/";
  const api = "https://substack.com/api/v1/user/janedoe/public_profile";
  const record = { id: 1, handle: "janedoe", name: "Jane Doe", primaryPublication: { id: 10, subdomain: "janesnotes", custom_domain: null }, publicationUsers: [
    { role: "admin", is_primary: true, public: true, publication: { subdomain: "janesnotes", custom_domain: null } },
    { role: "contributor", is_primary: false, public: true, publication: { subdomain: "sponsorweekly", custom_domain: null } },
  ] };
  const rss = (u: string) => fakeResponse(u, `<?xml version="1.0"?><rss version="2.0"><channel><title>Sponsor Weekly</title><link>https://sponsorweekly.substack.com/</link><description>x</description><item><title>Post</title><link>https://sponsorweekly.substack.com/p/1</link><guid>s1</guid><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`, "application/rss+xml");
  const { fetch } = stub({
    [page]: fakeResponse(page, `<html><head><title>Jane Doe</title></head><body><a href="https://substack.com/@janedoe">Substack</a></body></html>`, "text/html"),
    [api]: fakeResponse(api, JSON.stringify(record), "application/json"),
    "https://sponsorweekly.substack.com/feed": rss("https://sponsorweekly.substack.com/feed"),
  });
  const d = await lookupLink(page, { fetch, now: NOW });
  assert.ok(!d.ok && d.reason === "nofeed", "her own publication didn't answer, and the one she writes for isn't hers");
});

test("a fediverse profile the page vouches for is looked up as its handle", async () => {
  const page = "https://writer.example/";
  const wf = "https://mastodon.social/.well-known/webfinger?resource=acct%3AMastodon%40mastodon.social";
  const social = (name: string) => readFileSync(new URL(`./fixtures/social/${name}`, import.meta.url), "utf8");
  const { fetch } = stub({
    [page]: fakeResponse(page, `<html><head><title>A writer</title></head><body><a rel="me" href="https://mastodon.social/@Mastodon">Mastodon</a></body></html>`, "text/html"),
    [wf]: fakeResponse(wf, social("mastodon-webfinger.json"), "application/jrd+json"),
    "https://mastodon.social/@Mastodon": fakeResponse("https://mastodon.social/@Mastodon", social("mastodon-profile.html"), "text/html"),
    "https://mastodon.social/@Mastodon.rss": fakeResponse("https://mastodon.social/@Mastodon.rss", social("mastodon.rss"), "application/rss+xml"),
  });
  const d = ok(await lookupLink(page, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.feedUrl, c.route, c.linkedAccount]), [["https://mastodon.social/@Mastodon.rss", "linked-account", true]]);
});

test("a page chosen by a query is not the front page: its title doesn't name the site", async () => {
  assert.deepEqual(siteNames("<title>Hank Green | Quiet Venue</title>", "https://quietvenue.example/?p=123"), []);
  assert.deepEqual(siteNames("<title>Quiet Venue</title>", "https://quietvenue.example/?utm_source=x"), ["Quiet Venue"]);
  const page = "https://quietvenue.example/?p=123";
  const html = `<html><head><title>Hank Green | Quiet Venue</title></head><body><a href="https://bsky.app/profile/hankgreen.bsky.social">Our guest</a></body></html>`;
  const rss = "https://bsky.app/profile/hankgreen.bsky.social/rss";
  const { fetch } = stub({ [page]: fakeResponse(page, html, "text/html"), [rss]: fakeResponse(rss, `<?xml version="1.0"?><rss version="2.0"><channel><title>Hank Green</title><link>https://bsky.app/</link><description>x</description><item><title>Post</title><link>${rss}/1</link><guid>h1</guid><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`, "application/rss+xml") });
  const d = await lookupLink(page, { fetch, now: NOW });
  assert.ok(!d.ok && d.reason === "nofeed");
});

test("structured data: a website typed with schema.org's full address vouches like one typed WebSite", () => {
  const graph = { "@graph": [{ "@type": "https://schema.org/WebSite", sameAs: ["https://www.youtube.com/@venue"] }] };
  assert.deepEqual(accountLinks(`<script type="application/ld+json">${JSON.stringify(graph)}</script>`, [], "https://venue.example/"), [{ url: "https://www.youtube.com/@venue", vouched: true }]);
});
