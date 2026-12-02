import test from "node:test";
import assert from "node:assert/strict";
import { encodePageKey } from "@purss/connectors";
import { followSchema } from "@purss/domain";
import { makeOwner, makeTestApp } from "../testing.ts";
import { buildAggregates } from "./discover.ts";
import { holdCandidate } from "./discovery-cache.ts";
import { scheduleIconChecks } from "./icons.ts";
import { generateOpml, previewOpml } from "./opml.ts";
import { applyImport, stageImport, streamExport } from "./portability.ts";
import { followSource } from "./sources.ts";
import type { App, Principal } from "../app.ts";

const PAGE_KEY = encodePageKey({ url: "https://www.anthropic.com/news", recipe: { item: "//li[contains(@class, '_row')]", title: ".//h3", link: ".//a/@href", date: ".//time" }, fixEncoding: false })!;

/** The two kinds of descriptor a source can be followed by instead of a feed address; each tells which part of it must never be shown. */
const descriptors = [
  { name: "a bridged source", feedUrl: "bridge:telegram/durov", siteUrl: "https://t.me/durov", host: "t.me", title: "Pavel Durov (@durov)", origin: "Telegram channel", via: "Posts feed", route: "bridge:telegram" as const, hidden: "telegram/durov" },
  { name: "a page list", feedUrl: `bridge:page/${PAGE_KEY}`, siteUrl: "https://www.anthropic.com/news", host: "anthropic.com", title: "Newsroom", origin: "Page list", via: "Posts listed on this page", route: "bridge:page" as const, hidden: PAGE_KEY.slice(0, 30) },
];
type Descriptor = typeof descriptors[number];

function hold(p: Principal, d: Descriptor): string {
  holdCandidate(`dsc_${d.route}`, p.accountId, {
    feedUrl: d.feedUrl, siteUrl: d.siteUrl, title: d.title, kind: "feed", origin: d.origin, via: d.via, cadence: null, samples: [], route: d.route, entry: "paste", summariesOnly: false, privateWarning: null,
  });
  return `dsc_${d.route}`;
}

function follow(app: App, p: Principal, d: Descriptor, markPrivate?: boolean) {
  return followSource(app, p, followSchema.parse({ token: hold(p, d), collectionId: null, newCollectionName: null, ...(markPrivate === undefined ? {} : { markPrivate }) }));
}

const sourceRows = (app: App, accountId: string) => app.db.all<{ feed_url: string; is_private: number; kind: string; health: string }>("SELECT feed_url, is_private, kind, health FROM sources WHERE account_id = ? AND kind <> 'manual'", accountId);

for (const d of descriptors) {
  test(`${d.name} is followed as its descriptor, never as a private link, and exports and looks for icons at its public page`, (t) => {
    const { app, cleanup } = makeTestApp();
    t.after(cleanup);
    const p = makeOwner(app);
    // Even when the request asks for it, there is no link to lock away, though the descriptor may look like a random secret.
    const s = follow(app, p, d, true);
    assert.deepEqual(sourceRows(app, p.accountId).map((r) => ({ feed_url: r.feed_url, is_private: r.is_private, kind: r.kind })), [{ feed_url: d.feedUrl, is_private: 0, kind: "feed" }]);
    assert.equal(s.privacyChangeable, false);
    const job = app.db.get<{ payload: string }>("SELECT payload FROM jobs WHERE kind = 'engine.subscribe'")!;
    assert.equal(JSON.parse(job.payload).feedUrl, d.feedUrl, "the worker signs it; the job carries no engine address");

    // The export writes the page's address, which discovery reads again; never the descriptor.
    const opml = generateOpml(app, p);
    assert.equal(opml.included, 1);
    assert.ok(opml.xml.includes(`xmlUrl="${d.siteUrl}"`));
    assert.doesNotMatch(opml.xml, /bridge:|feed-bridge/);
    assert.ok(!opml.xml.includes(d.hidden));
    const preview = previewOpml(app, p, opml.xml);
    assert.equal(preview.feeds[0]!.alreadyFollowing, true, "the page's address is the followed source again");
    assert.equal(preview.feeds[0]!.sourceId, s.id);
    assert.equal(preview.feeds[0]!.looksPrivate, false);

    // Icons are looked for at the page, not at the descriptor.
    scheduleIconChecks(app);
    const icon = app.db.all<{ payload: string }>("SELECT payload FROM jobs WHERE kind = 'source.icon'").map((j) => JSON.parse(j.payload))[0];
    assert.deepEqual([icon.feedUrl, icon.siteUrl], [null, d.siteUrl]);
  });

  test(`an archive restores ${d.name} as itself, into an empty PURSS and into one that already follows it`, async (t) => {
    const from = makeTestApp();
    t.after(from.cleanup);
    const pa = makeOwner(from.app);
    follow(from.app, pa, d);
    const parts: string[] = [];
    await streamExport(from.app, pa, (c) => { parts.push(c); });
    const doc = JSON.parse(parts.join(""));

    const empty = makeTestApp();
    t.after(empty.cleanup);
    const pe = makeOwner(empty.app);
    applyImport(empty.app, pe, stageImport(empty.app, pe, doc).token);
    const [row] = sourceRows(empty.app, pe.accountId);
    assert.deepEqual({ feed_url: row!.feed_url, is_private: row!.is_private }, { feed_url: d.feedUrl, is_private: 0 });
    assert.notEqual(row!.health, "reconnect");
    assert.ok(empty.app.db.all<{ payload: string }>("SELECT payload FROM jobs WHERE kind = 'engine.subscribe'").some((j) => JSON.parse(j.payload).feedUrl === d.feedUrl));

    const same = makeTestApp();
    t.after(same.cleanup);
    const ps = makeOwner(same.app);
    follow(same.app, ps, d);
    applyImport(same.app, ps, stageImport(same.app, ps, doc).token);
    assert.equal(sourceRows(same.app, ps.accountId).length, 1, "not added twice");
  });

  test(`co-follow suggestions keep the descriptor of ${d.name}`, () => {
    const rows = ["a", "b", "c", "d", "e"].map((account) => ({ account_id: account, feed_url: d.feedUrl, title: d.title, site_url: d.siteUrl, kind: "feed" as const }));
    const agg = buildAggregates(rows, 3);
    assert.deepEqual(agg.sources.map((s) => [s.key, s.feedUrl, s.host]), [[d.feedUrl, d.feedUrl, d.host]]);
  });
}
