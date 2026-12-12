import assert from "node:assert/strict";
import { test } from "node:test";
import { lookupLink } from "./link-lookup.ts";
import { JSTOR_TITLES_URL, jstorJournalCode, jstorTitles, readJstorTitles } from "./jstor.ts";
import { crossrefRouter, fakeResponse, okDraft as ok, ownFeed as feed, stubFetch as stub } from "./testing.ts";

const NOW = () => new Date("2026-12-12T12:00:00Z");

const HEAD = "publication_title\tprint_identifier\tonline_identifier\tdate_first_issue_online\tnum_first_vol_online\tnum_first_issue_online\tdate_last_issue_online\tnum_last_vol_online\tnum_last_issue_online\ttitle_url\tfirst_author\ttitle_id\tembargo_info\tcoverage_depth\tnotes\tpublisher_name\tpublication_type";
const row = (title: string, print: string, online: string, code: string, publisher: string) => `${title}\t${print}\t${online}\t\t\t\t\t\t\thttps://www.jstor.org/journal/${code}\t\t${code}\t\tfulltext\t\t${publisher}\tserial`;
const TITLES = [
  HEAD,
  row("The Journal of American Folklore", "0021-8715", "1535-1882", "jamerfolk", "University of Illinois Press"),
  // A journal in two collections is listed twice.
  row("The Journal of American Folklore", "0021-8715", "1535-1882", "jamerfolk", "University of Illinois Press"),
  row("American Anthropologist", "0002-7294", "1548-1433", "ameranth", "Wiley"),
  row("Labor History", "0023-656X", "", "anti-union", "Taylor & Francis"),
].join("\n");

const titlesList = () => fakeResponse(JSTOR_TITLES_URL, TITLES, "text/plain");
/** JSTOR's answer to an automated reader: a challenge page, with 200. */
const challenge = (url: string) => fakeResponse(url, "<!DOCTYPE html><html><head><title>Client Challenge</title></head><body></body></html>", "text/html");

test("JSTOR's title list: each journal by its code, its ISSNs once, print first", () => {
  const titles = readJstorTitles(TITLES);
  assert.deepEqual(titles.get("jamerfolk"), { title: "The Journal of American Folklore", publisher: "University of Illinois Press", issns: ["00218715", "15351882"] });
  assert.deepEqual(titles.get("anti-union")?.issns, ["0023656X"]);
  assert.equal(readJstorTitles("not\ta\tlist").size, 0);
  assert.equal(jstorJournalCode(new URL("https://www.jstor.org/journal/jamerfolk")), "jamerfolk");
  assert.equal(jstorJournalCode(new URL("https://jstor.org/journal/Anti-Union/")), "anti-union");
  for (const u of ["https://www.jstor.org/stable/541471", "https://www.jstor.org/journal/", "https://example.org/journal/jamerfolk"]) assert.equal(jstorJournalCode(new URL(u)), null, u);
});

test("a JSTOR journal page: its articles through Crossref, from the ISSNs JSTOR's title list gives", async () => {
  const page = "https://www.jstor.org/journal/jamerfolk";
  const { fetch, calls } = stub({ [JSTOR_TITLES_URL]: titlesList(), [page]: challenge(page) });
  const { bridge, asked } = crossrefRouter({ "00218715": "The Journal of American Folklore" });
  const d = ok(await lookupLink(page, { fetch, bridge, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl]), [["The Journal of American Folklore", "bridge:crossref/00218715"]]);
  assert.deepEqual(asked, ["crossref/00218715"]);
  assert.deepEqual(calls, [JSTOR_TITLES_URL, page], "JSTOR has no feeds: none of its usual addresses is guessed at");
  // The list is read once, and kept for the next lookup.
  await lookupLink("https://www.jstor.org/journal/ameranth", { fetch, bridge, now: NOW });
  assert.equal(calls.filter((u) => u === JSTOR_TITLES_URL).length, 1);
});

test("a JSTOR journal page of a Wiley journal: the journal's Wiley feed, with Crossref's after it", async () => {
  const page = "https://www.jstor.org/journal/ameranth";
  const wiley = "https://onlinelibrary.wiley.com/feed/00027294/most-recent";
  const { fetch } = stub({ [JSTOR_TITLES_URL]: titlesList(), [page]: challenge(page), [wiley]: feed(wiley, "Wiley: American Anthropologist: Table of Contents") });
  const { bridge } = crossrefRouter({ "00027294": "American Anthropologist" });
  const d = ok(await lookupLink(page, { fetch, bridge, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.alternative ?? false]), [["American Anthropologist", wiley, false], ["American Anthropologist", "bridge:crossref/00027294", true]]);
});

test("a JSTOR journal the list doesn't name, or a list that can't be read: the page is looked at like any other", async () => {
  const page = "https://www.jstor.org/journal/unknowncode";
  const { fetch } = stub({ [JSTOR_TITLES_URL]: titlesList(), [page]: challenge(page) });
  const d = await lookupLink(page, { fetch, now: NOW });
  assert.ok(!d.ok && d.reason === "nofeed");
  const broken = stub({ [page]: challenge(page) });
  const e = await lookupLink(page, { fetch: broken.fetch, now: NOW });
  assert.ok(!e.ok && e.reason === "nofeed");
});

test("the title list: read once a day, and a list that can't be read keeps the one read before and is asked for again later", async () => {
  const key = {};
  let reads = 0;
  const list = readJstorTitles(TITLES);
  const day = 24 * 60 * 60 * 1000;
  assert.equal(await jstorTitles(key, async () => (reads++, list), 0), list);
  assert.equal(await jstorTitles(key, async () => (reads++, null), day - 1), list);
  assert.equal(reads, 1);
  assert.equal(await jstorTitles(key, async () => (reads++, null), day), list, "a failed read keeps the list it had");
  assert.equal(await jstorTitles(key, async () => (reads++, null), day + 60_000), list, "and doesn't ask again at once");
  assert.equal(reads, 2);
  assert.equal(await jstorTitles(key, async () => (reads++, list), day + 11 * 60_000), list);
  assert.equal(reads, 3);
});
