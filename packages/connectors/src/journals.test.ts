import assert from "node:assert/strict";
import { test } from "node:test";
import { server } from "@purss/translations/server";
import { lookupLink, LINKED_JOURNAL_NOTE, OJS_ANNOUNCEMENTS_NOTE } from "./link-lookup.ts";
import { WHOLE_SITE_NOTE } from "./feed-choice.ts";
import { doiFromArticleUrl, doiFromInput, DUKE_MESSAGE, EARLY_NOTE, ISSUES_NOTE, isPublisherHost, journalFromUrl, journalTitle, normalIssn, planJournal, readCrossrefJournalSearch, readCrossrefWork } from "./journals.ts";
import { crossrefJournalSearchUrl } from "./crossref.ts";
import { planKnownFeeds } from "./known-feeds.ts";
import type { SafeFetchResult } from "./safe-fetch.ts";
import { articlesRss as rss, crossrefRouter, fakeFailure, fakeResponse, jsonResponse as json, okDraft as ok, ownFeed as feed, stubFetch as stub } from "./testing.ts";

const copy = server.sources.connectors;

const NOW = () => new Date("2026-11-14T12:00:00Z");
const feedUrls = (u: string): string[] | null => {
  const p = planKnownFeeds(new URL(u));
  return p && "feeds" in p ? p.feeds.map((f) => f.feedUrl) : null;
};

const forbidden = (url: string) => fakeResponse(url, "<html><body>Just a moment…</body></html>", "text/html", 403);
const rdfFeed = (url: string, title: string) => fakeResponse(url, `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel rdf:about="${url}"><title>${title}</title><link>${url}</link><description>Table of contents</description></channel><item rdf:about="${url}/article"><title>New article</title><link>${url}/article</link><dc:date>2026-11-19T12:00:00Z</dc:date></item></rdf:RDF>`, "application/xml;charset=UTF-8");
const page = (url: string, html: string) => fakeResponse(url, html, "text/html; charset=utf-8");

test("ISSNs: the check digit decides, with or without the hyphen, X as the last digit", () => {
  assert.equal(normalIssn("1548-1433"), "15481433");
  assert.equal(normalIssn("15481433"), "15481433");
  assert.equal(normalIssn("0000-006x"), "0000006X");
  assert.equal(normalIssn("1548-1434"), null, "wrong check digit");
  assert.equal(normalIssn("2026-1114"), null, "a date is not an ISSN");
  assert.equal(normalIssn("1548143"), null);
});

type WalledJournal = {
  platform: string;
  /** The journal's pages as people paste them: the platform refuses automated readers on every one (403). A DOI is looked up instead. */
  pages: string[];
  /** Routes of the lookup besides the pages: what Crossref says of a DOI. */
  more?: Record<string, SafeFetchResult>;
  feed: string;
  /** How the platform titles its feed. */
  feedTitle: string;
  rdf?: boolean;
  /** The journal's name once the platform's decoration is dropped. */
  title: string;
  publisher: string;
  /** The Crossref choice offered after the journal's own feed: the ISSN it is asked under, and what Crossref's journal search says when the lookup must search by name. */
  crossref?: { issn: string; search?: Record<string, unknown> };
};

const crossrefItem = (title: string, publisher: string, print: string, electronic?: string) => ({ title, publisher, ISSN: [print, ...(electronic ? [electronic] : [])], "issn-type": [{ type: "print", value: print }, ...(electronic ? [{ type: "electronic", value: electronic }] : [])] });
const wileyWork = "https://api.crossref.org/works/10.1111%2Faman.70137";
const elsevierWork = "https://api.crossref.org/works/10.1016%2Fj.neuropsychologia.2026.1";

const WALLED_JOURNALS: WalledJournal[] = [
  {
    platform: "Wiley, by the ISSN in the address",
    pages: ["https://onlinelibrary.wiley.com/journal/18344461", "https://onlinelibrary.wiley.com/toc/18344461/2026/37/3", "https://onlinelibrary.wiley.com/loi/18344461", "https://onlinelibrary.wiley.com/index/18344461", "https://onlinelibrary.wiley.com/page/journal/18344461/homepage/productinformation.html", "https://onlinelibrary.wiley.com/hub/journal/18344461/about/author-guidelines"],
    feed: "https://onlinelibrary.wiley.com/feed/18344461/most-recent", feedTitle: "Wiley: Oceania: Table of Contents", title: "Oceania", publisher: "Wiley",
    crossref: { issn: "18344461" },
  },
  {
    platform: "Wiley, by the journal's code",
    pages: ["https://onlinelibrary.wiley.com/journal/aman", "https://onlinelibrary.wiley.com/index/aman"],
    feed: "https://onlinelibrary.wiley.com/feed/aman/most-recent", feedTitle: "Wiley: American Anthropologist: Table of Contents", title: "American Anthropologist", publisher: "Wiley",
    crossref: { issn: "15481433", search: { message: { items: [crossrefItem("American Anthropologist", "Wiley", "0002-7294", "1548-1433")] } } },
  },
  {
    platform: "Wiley, a society's own address",
    pages: ["https://anthrosource.onlinelibrary.wiley.com/toc/15481433/current"],
    feed: "https://onlinelibrary.wiley.com/feed/15481433/most-recent", feedTitle: "Wiley: American Anthropologist: Table of Contents", title: "American Anthropologist", publisher: "Wiley",
  },
  {
    platform: "Wiley, a bare DOI",
    pages: ["10.1111/aman.70137", "doi:10.1111/aman.70137"],
    more: { [wileyWork]: json(wileyWork, { message: { publisher: "Wiley", "container-title": ["American Anthropologist"], "issn-type": [{ type: "print", value: "0002-7294" }, { type: "electronic", value: "1548-1433" }] } }) },
    feed: "https://onlinelibrary.wiley.com/feed/15481433/most-recent", feedTitle: "Wiley: American Anthropologist: Table of Contents", title: "American Anthropologist", publisher: "Wiley",
    crossref: { issn: "15481433" },
  },
  {
    platform: "Taylor & Francis",
    pages: ["https://www.tandfonline.com/journals/rhum20", "https://www.tandfonline.com/toc/rhum20/current"],
    feed: "https://www.tandfonline.com/feed/rss/rhum20", feedTitle: "tandf: Human Organization: Table of Contents", title: "Human Organization", publisher: "Taylor & Francis",
    crossref: { issn: "19383525", search: { message: { items: [crossrefItem("Human Organization", "Informa UK (Taylor & Francis)", "0018-7259", "1938-3525")] } } },
  },
  {
    platform: "SAGE, whose feed is RSS 1.0",
    pages: ["https://journals.sagepub.com/home/chd", "https://journals.sagepub.com/home/chd/", "https://journals.sagepub.com/toc/chd/current", "https://journals.sagepub.com/loi/chd"],
    feed: "https://journals.sagepub.com/action/showFeed?type=etoc&feed=rss&jc=chd", feedTitle: "SAGE Publications Ltd: Childhood: Table of Contents", rdf: true, title: "Childhood", publisher: "SAGE",
    crossref: { issn: "09075682", search: { message: { items: [{ title: "Childhood", publisher: "SAGE Publications", ISSN: ["0907-5682", "1461-7013"], "issn-type": [{ type: "print", value: "0907-5682" }, { type: null, value: "1461-7013" }] }] } } },
  },
  {
    platform: "University of Chicago Press",
    pages: ["https://www.journals.uchicago.edu/journals/ca/about", "https://www.journals.uchicago.edu/toc/ca/current"],
    feed: "https://www.journals.uchicago.edu/action/showFeed?type=etoc&feed=rss&jc=ca", feedTitle: "The University of Chicago Press: Current Anthropology: Table of Contents", title: "Current Anthropology", publisher: "University of Chicago Press",
  },
  {
    platform: "Berghahn",
    pages: ["https://www.berghahnjournals.com/view/journals/ajec/ajec-overview.xml", "https://www.berghahnjournals.com/view/journals/ajec/34/2/ajec.34.issue-2.xml"],
    feed: "https://www.berghahnjournals.com/journalissuetocrss/journals/ajec/ajec-overview.xml", feedTitle: "Anthropological Journal of European Cultures", title: "Anthropological Journal of European Cultures", publisher: "Berghahn",
  },
  {
    platform: "Berghahn, a journal's own subdomain",
    pages: ["https://social-analysis.berghahnjournals.com/"],
    feed: "https://www.berghahnjournals.com/journalissuetocrss/journals/social-analysis/social-analysis-overview.xml", feedTitle: "Social Analysis", title: "Social Analysis", publisher: "Berghahn",
  },
  {
    platform: "ScienceDirect, by DOI: the feed takes the print ISSN and Crossref the electronic one",
    pages: ["10.1016/j.neuropsychologia.2026.1"],
    more: { [elsevierWork]: json(elsevierWork, { message: { publisher: "Elsevier BV", "container-title": ["Neuropsychologia"], "issn-type": [{ type: "print", value: "0028-3932" }, { type: "electronic", value: "1873-3514" }] } }) },
    feed: "https://rss.sciencedirect.com/publication/science/00283932", feedTitle: "ScienceDirect Publication: Neuropsychologia", title: "Neuropsychologia", publisher: "Elsevier",
    crossref: { issn: "18733514" },
  },
  {
    platform: "IEEE",
    pages: ["https://ieeexplore.ieee.org/xpl/RecentIssue.jsp?punumber=34", "https://ieeexplore.ieee.org/xpl/tocresult.jsp?isnumber=11000001&punumber=34"],
    feed: "https://ieeexplore.ieee.org/rss/TOC34.XML", feedTitle: "IEEE Transactions on Pattern Analysis and Machine Intelligence - new TOC", title: "IEEE Transactions on Pattern Analysis and Machine Intelligence", publisher: "IEEE",
  },
  {
    platform: "IOP",
    pages: ["https://iopscience.iop.org/journal/1748-9326", "https://iopscience.iop.org/article/10.1088/1748-9326/aebe4d"],
    feed: "https://iopscience.iop.org/journal/rss/1748-9326", feedTitle: "Environmental Research Letters - latest papers", title: "Environmental Research Letters", publisher: "IOP Publishing",
  },
  {
    platform: "ACM",
    pages: ["https://dl.acm.org/journal/tods", "https://dl.acm.org/toc/tods/current"],
    feed: "https://dl.acm.org/action/showFeed?type=etoc&feed=rss&jc=tods", feedTitle: "Association for Computing Machinery: ACM Transactions on Database Systems: Table of Contents", title: "ACM Transactions on Database Systems", publisher: "ACM",
  },
  {
    platform: "MDPI",
    pages: ["https://www.mdpi.com/journal/sensors", "https://www.mdpi.com/journal/sensors/special_issues"],
    feed: "https://www.mdpi.com/rss/journal/sensors", feedTitle: "Sensors", title: "Sensors", publisher: "MDPI",
  },
  {
    platform: "PLOS",
    pages: ["https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3004123", "https://journals.plos.org/plosbiology/"],
    feed: "https://journals.plos.org/plosbiology/feed/atom", feedTitle: "PLOS Biology", title: "PLOS Biology", publisher: "PLOS",
  },
  {
    platform: "Science (AAAS): a journal's pages, its former host, an article and its DOI",
    pages: ["https://www.science.org/journal/sciadv", "https://www.science.org/toc/sciadv/current", "https://www.science.org/loi/sciadv", "https://advances.sciencemag.org/content/6/12/eaaz1234", "https://www.science.org/doi/10.1126/sciadv.adw8641", "https://www.science.org/doi/full/10.1126/sciadv.adw8641", "10.1126/sciadv.adw8641"],
    feed: "https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=sciadv", feedTitle: "AAAS: Science Advances: Table of Contents", rdf: true, title: "Science Advances", publisher: "AAAS",
  },
  {
    platform: "Science Translational Medicine, whose DOIs and feed name it differently",
    pages: ["https://stm.sciencemag.org/content/12/530/eaay1234", "https://www.science.org/doi/abs/10.1126/scitranslmed.adx1234", "https://www.science.org/journal/stm"],
    feed: "https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=stm", feedTitle: "AAAS: Science Translational Medicine: Table of Contents", rdf: true, title: "Science Translational Medicine", publisher: "AAAS",
  },
  {
    platform: "Frontiers",
    pages: ["https://www.frontiersin.org/journals/psychology", "https://www.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2026.1950288/full"],
    feed: "https://www.frontiersin.org/journals/psychology/rss", feedTitle: "Frontiers in Psychology | New and Recent Articles", title: "Frontiers in Psychology", publisher: "Frontiers",
  },
];

test("a walled publisher page or DOI: the journal's own feed, named after the journal, with Crossref's feed after it where Crossref has one", async () => {
  for (const j of WALLED_JOURNALS) {
    const routes: Record<string, SafeFetchResult> = { ...(j.more ?? {}), [j.feed]: j.rdf ? rdfFeed(j.feed, j.feedTitle) : feed(j.feed, j.feedTitle) };
    for (const input of j.pages) if (/^https?:/.test(input)) routes[input] = forbidden(input);
    if (j.crossref?.search) {
      const search = crossrefJournalSearchUrl(j.title);
      routes[search] = json(search, j.crossref.search);
    }
    const { fetch } = stub(routes);
    for (const input of j.pages) {
      const d = ok(await lookupLink(input, { fetch, now: NOW }));
      assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.via, c.origin]), [[j.title, j.feed, copy.labels.articlesFeed, copy.journals.origin(j.publisher)]], `${j.platform}: ${input}`);
    }
    if (!j.crossref) continue;
    const { bridge, asked } = crossrefRouter({ [j.crossref.issn]: j.title });
    const first = j.pages[0]!;
    const withCrossref = ok(await lookupLink(first, { fetch, bridge, now: NOW }));
    assert.deepEqual(withCrossref.candidates.map((c) => [c.title, c.feedUrl, c.alternative ?? false]), [[j.title, j.feed, false], [j.title, `bridge:crossref/${j.crossref.issn}`, true]], j.platform);
    assert.deepEqual(asked, [`crossref/${j.crossref.issn}`], `${j.platform}: Crossref is asked under the one ISSN`);
    // Where one choice fits, the journal's own feed stays ahead and nothing is fetched for Crossref's.
    const searches = stub(routes);
    const one = ok(await lookupLink(first, { fetch: searches.fetch, bridge, now: NOW, maxCandidates: 1 }));
    assert.deepEqual(one.candidates.map((c) => c.feedUrl), [j.feed], j.platform);
    assert.deepEqual(asked, [`crossref/${j.crossref.issn}`], `${j.platform}: an alternative that cannot fit the caller's limit is not fetched`);
    assert.ok(!searches.calls.some((u) => u.startsWith("https://api.crossref.org/journals?")), `${j.platform}: nor is the journal searched for`);
  }
});

test("Science: First Release is the Science journal's second feed; news pages get Science's news feed, its front page the news and the journal", async () => {
  const toc = "https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=science";
  const first = "https://www.science.org/action/showFeed?type=axatoc&feed=rss&jc=science";
  const news = "https://www.science.org/rss/news_current.xml";
  assert.deepEqual(feedUrls("https://www.science.org/journal/science"), [toc, first]);
  assert.deepEqual(feedUrls("https://science.sciencemag.org/content/370/6512/49"), [toc, first]);
  for (const u of ["https://www.science.org/news", "https://www.science.org/news/all-news", "https://www.science.org/content/article/some-story", "https://www.sciencemag.org/news/2020/03/some-story"]) assert.deepEqual(feedUrls(u), [news], u);
  assert.deepEqual(feedUrls("https://www.sciencemag.org/"), [news, toc]);
  assert.deepEqual(feedUrls("https://science.org"), [news, toc]);
  for (const u of ["https://www.science.org/journal/notajournal", "https://www.science.org/about", "https://www.science.org/doi/10.1126/science.ael6226", "https://unknown.sciencemag.org/content/1", "https://www.science.org/rss/news_current.xml"]) assert.equal(feedUrls(u), null, u);

  const { fetch } = stub({
    "https://www.science.org/journal/science": forbidden("https://www.science.org/journal/science"),
    [toc]: rdfFeed(toc, "AAAS: Science: Table of Contents"),
    [first]: rdfFeed(first, "AAAS: Table of Contents"),
  });
  const d = ok(await lookupLink("https://www.science.org/journal/science", { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.via]), [["Science", toc, copy.labels.articlesFeed], ["Science", first, copy.labels.earlyArticlesFeed]]);

  // The front page is Science's news first, chosen, with the journal after it; where one choice fits, the news.
  const front = stub({ "https://www.science.org/": forbidden("https://www.science.org/"), [news]: feed(news, "Latest News from Science Magazine"), [toc]: rdfFeed(toc, "AAAS: Science: Table of Contents") });
  const home = ok(await lookupLink("https://www.science.org/", { fetch: front.fetch, now: NOW }));
  assert.deepEqual(home.candidates.map((c) => [c.feedUrl, c.matchesPage ?? false]), [[news, true], [toc, false]]);
  const one = ok(await lookupLink("https://www.science.org/", { fetch: front.fetch, now: NOW, maxCandidates: 1 }));
  assert.deepEqual(one.candidates.map((c) => c.feedUrl), [news]);
});

test("journal pages are told from other pages of a publisher's site", () => {
  const sage = new URL("https://journals.sagepub.com/home/chd");
  assert.deepEqual(journalFromUrl(sage), { platform: "sage", id: "chd" });
  assert.equal(isPublisherHost("journals.sagepub.com"), true);
  assert.equal(planJournal(new URL("https://journals.sagepub.com/")), null);
  assert.equal(journalFromUrl(new URL("https://journals.sagepub.com/home/not-a-code")), null);
  assert.equal(journalFromUrl(new URL("https://notjournals.sagepub.com/home/chd")), null);
  assert.equal(isPublisherHost("notjournals.sagepub.com"), false);
  assert.equal(journalFromUrl(new URL("https://journals.sagepub.com/action/showFeed?type=etoc&feed=rss&jc=chd")), null, "the feed itself is not mistaken for a journal page");
});

test("a SAGE journal whose eTOC feed is unavailable doesn't guess at generic site feeds", async () => {
  const pageUrl = "https://journals.sagepub.com/home/chd";
  const feedUrl = "https://journals.sagepub.com/action/showFeed?type=etoc&feed=rss&jc=chd";
  const { fetch, calls } = stub({
    [pageUrl]: forbidden(pageUrl),
    [feedUrl]: fakeResponse(feedUrl, "Not found", "text/plain", 404),
  });
  const d = await lookupLink(pageUrl, { fetch, now: NOW });
  assert.ok(!d.ok && d.reason === "unreachable" && d.message === copy.discover.refused, JSON.stringify(d));
  assert.ok(!calls.some((u) => /\/(?:feed|rss|atom)(?:\.xml)?\/?$/.test(new URL(u).pathname)), "no conventional blog feed address was asked for");
});

test("journal rules take a code only from where the platform puts it, and leave feeds and other pages alone", () => {
  for (const u of [
    "https://onlinelibrary.wiley.com/journal/17576548", // check digit wrong
    "https://onlinelibrary.wiley.com/doi/10.1111/aman.70137", // an article: its DOI is read elsewhere
    "https://onlinelibrary.wiley.com/action/doSearch?q=15481433",
    "https://onlinelibrary.wiley.com/feed/15481433/most-recent", // already the feed
    "https://notwiley.com/journal/15481433",
    "https://www.tandfonline.com/doi/full/10.1080/00187259.2026.2739223",
    "https://www.tandfonline.com/feed/rss/rhum20",
    "https://www.berghahnjournals.com/journalissuetocrss/journals/ajec/ajec-overview.xml", // the feed itself
    "https://www.berghahnjournals.com/",
    "https://www.berghahnjournals.com/view/journals",
  ]) assert.equal(feedUrls(u), null, u);
});

test("journal names: the platform's decoration around the journal's name is dropped", () => {
  assert.equal(journalTitle("Wiley: American Anthropologist: Table of Contents"), "American Anthropologist");
  assert.equal(journalTitle("tandf: History and Anthropology: Table of Contents"), "History and Anthropology");
  assert.equal(journalTitle("The University of Chicago Press: Current Anthropology: Table of Contents"), "Current Anthropology");
  assert.equal(journalTitle("SAGE Publications Ltd: Childhood: Table of Contents"), "Childhood");
  assert.equal(journalTitle("Social Anthropology/Anthropologie sociale"), "Social Anthropology/Anthropologie sociale");
  assert.equal(journalTitle("Project MUSE®: Anthropological Quarterly - Latest Issues"), "Anthropological Quarterly");
  assert.equal(journalTitle("Wiley-Online-Library: Table of Contents"), null, "names only the platform");
  assert.equal(journalTitle(" "), null);
  for (const name of ["SAGE Publications Ltd: Childhood: Table of Contents", "SAGE Publications Inc: Childhood: Table of Contents", "SAGE Publications India Pvt Ltd: Childhood: Table of Contents"]) assert.equal(journalTitle(name), "Childhood", name);
  assert.equal(journalTitle("IEEE Transactions on Pattern Analysis and Machine Intelligence - new TOC"), "IEEE Transactions on Pattern Analysis and Machine Intelligence");
  assert.equal(journalTitle("Environmental Research Letters - latest papers"), "Environmental Research Letters");
  assert.equal(journalTitle("Frontiers in Psychology | New and Recent Articles"), "Frontiers in Psychology");
  assert.equal(journalTitle("Association for Computing Machinery: ACM Transactions on Database Systems: Table of Contents"), "ACM Transactions on Database Systems");
  assert.equal(journalTitle("tandf: Table of Contents"), null, "an early-articles feed that names no journal is named like the journal's main feed");
  assert.equal(journalTitle("Latest Results"), null, "Springer's search feed names no journal");
});

test("on the other platforms, addresses that are not a journal's own page give no feed", () => {
  for (const other of [
    "https://ieeexplore.ieee.org/document/11426947/", // an article: no publication number
    "https://iopscience.iop.org/journal/1748-9327", // a wrong check digit
    "https://link.springer.com/article/10.1007/s10551-026-06529-9",
    "https://www.mdpi.com/2072-6643/18/22/3854",
    "https://journals.plos.org/",
    "https://www.frontiersin.org/journals",
    "https://www.frontiersin.org/articles/10.3389/fpsyg.2026.1950288/full", // no journal name in the address
    "https://muse.jhu.edu/article/12345",
  ]) assert.equal(feedUrls(other), null, other);
});

test("a Springer journal's search feed is named after the journal its first article belongs to, as Crossref says", async () => {
  const pageUrl = "https://link.springer.com/journal/10853";
  const feedUrl = "https://link.springer.com/search.rss?facet-journal-id=10853&search-within=Journal&query=";
  const work = "https://api.crossref.org/works/10.1007%2Fs10853-026-12345-6";
  const body = `<?xml version="1.0"?><rss version="2.0"><channel><title>Latest Results</title><link>https://link.springer.com</link><description>x</description><item><title>An article</title><link>https://link.springer.com/article/10.1007/s10853-026-12345-6</link></item></channel></rss>`;
  const { fetch } = stub({
    [pageUrl]: forbidden(pageUrl),
    [feedUrl]: fakeResponse(feedUrl, body, "application/rss+xml"),
    [work]: json(work, { message: { publisher: "Springer Science and Business Media LLC", "container-title": ["Journal of Materials Science"], ISSN: ["0022-2461", "1573-4803"] } }),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.origin]), [["Journal of Materials Science", feedUrl, copy.journals.origin("Springer Nature")]]);
  // Linked from a society's page, the journal is named the same way.
  const society = "https://society.example.org/journal";
  const linked = stub({
    [society]: page(society, `<html><head><title>Our journal</title></head><body><a href="${pageUrl}">Journal of Materials Science</a></body></html>`),
    [feedUrl]: fakeResponse(feedUrl, body, "application/rss+xml"),
    [work]: json(work, { message: { publisher: "Springer Science and Business Media LLC", "container-title": ["Journal of Materials Science"], ISSN: ["0022-2461", "1573-4803"] } }),
  });
  assert.equal(ok(await lookupLink(society, { fetch: linked.fetch, now: NOW })).candidates[0]!.title, "Journal of Materials Science");
  // Crossref not answering: named for what it is, never "Latest Results".
  const down = stub({ [pageUrl]: forbidden(pageUrl), [feedUrl]: fakeResponse(feedUrl, body, "application/rss+xml"), [work]: fakeResponse(work, "busy", "text/plain", 503) });
  assert.equal(ok(await lookupLink(pageUrl, { fetch: down.fetch, now: NOW })).candidates[0]!.title, copy.journals.origin("Springer Nature"));
  assert.equal(doiFromArticleUrl(new URL("https://www.journals.sagepub.com/doi/10.1177/09567976261490829")), "10.1177/09567976261490829");
});

test("DOIs: bare, doi:, doi.org and walled article addresses; nothing else", () => {
  assert.deepEqual(doiFromInput("10.1111/aman.70137"), { doi: "10.1111/aman.70137", viaResolver: false });
  assert.deepEqual(doiFromInput("doi:10.1111/aman.70137"), { doi: "10.1111/aman.70137", viaResolver: false });
  assert.deepEqual(doiFromInput("https://doi.org/10.1017/s0010417526100644"), { doi: "10.1017/s0010417526100644", viaResolver: true });
  assert.deepEqual(doiFromInput("http://dx.doi.org/10.1080%2F00187259.2026.2739223"), { doi: "10.1080/00187259.2026.2739223", viaResolver: true });
  assert.deepEqual(doiFromInput("https://doi.org/10.1111/aman.70137?utm_source=alert#top"), { doi: "10.1111/aman.70137", viaResolver: true }, "an alert's tracking parameters are not part of the DOI");
  for (const s of ["10.1.1.1", "10.0.0.1/admin", "https://example.com/10.1111/x", "doi.org", "10.1111/a b"]) assert.equal(doiFromInput(s), null, s);
  assert.equal(doiFromArticleUrl(new URL("https://www.tandfonline.com/doi/full/10.1080/00187259.2026.2739223")), "10.1080/00187259.2026.2739223");
  assert.equal(doiFromArticleUrl(new URL("https://anthrosource.onlinelibrary.wiley.com/doi/10.1111/aman.70137")), "10.1111/aman.70137");
  assert.equal(doiFromArticleUrl(new URL("https://example.com/doi/10.1111/aman.70137")), null, "only platforms whose article pages are walled");
  assert.equal(doiFromArticleUrl(new URL("https://www.science.org/doi/abs/10.1126/science.ael6226?af=R")), "10.1126/science.ael6226");
  assert.equal(doiFromArticleUrl(new URL("https://www.jstor.org/stable/541471")), "10.2307/541471", "a JSTOR article number is its DOI under JSTOR's prefix");
  assert.equal(doiFromArticleUrl(new URL("https://www.jstor.org/stable/pdf/541471.pdf")), "10.2307/541471");
  assert.equal(doiFromArticleUrl(new URL("https://www.jstor.org/stable/10.1086/701234")), "10.1086/701234");
  assert.equal(doiFromArticleUrl(new URL("https://www.jstor.org/stable/pdf/10.1086/701234.pdf")), "10.1086/701234");
  for (const u of ["https://www.jstor.org/stable/", "https://www.jstor.org/stable/i123/extra", "https://www.jstor.org/journal/jamerfolk", "https://www.jstor.org/action/doBasicSearch?Query=x"]) assert.equal(doiFromArticleUrl(new URL(u)), null, u);
});

test("Crossref: a work's journal with the ISSN its publisher's feed takes first; a journal search counts only when exactly one title matches", () => {
  const work = { message: { publisher: "Wiley", "container-title": ["American Anthropologist"], "issn-type": [{ type: "print", value: "0002-7294" }, { type: "electronic", value: "1548-1433" }] } };
  assert.deepEqual(readCrossrefWork(work), { title: "American Anthropologist", publisher: "Wiley", issns: ["1548-1433", "0002-7294"], electronic: "1548-1433" });
  const elsevier = { message: { publisher: "Elsevier BV", "container-title": ["Journal of Anthropological Archaeology"], "issn-type": [{ type: "electronic", value: "1090-2686" }, { type: "print", value: "0278-4165" }] } };
  assert.deepEqual(readCrossrefWork(elsevier)?.issns, ["0278-4165", "1090-2686"]);
  assert.equal(readCrossrefWork(elsevier)?.electronic, "1090-2686", "Crossref's own records are asked for under the electronic one");
  const item = (title: string, publisher = "Elsevier") => ({ title, publisher, "issn-type": [{ type: "print", value: "0278-4165" }] });
  const slug = "journal-of-anthropological-archaeology";
  assert.equal(readCrossrefJournalSearch({ message: { items: [item("Journal of Anthropological Archaeology"), item("Journal of Historical Archaeology & Anthropological Sciences")] } }, slug)?.title, "Journal of Anthropological Archaeology");
  assert.equal(readCrossrefJournalSearch({ message: { items: [item("Journal of Anthropological Archaeology Review")] } }, slug), null, "a near miss is another journal");
  assert.equal(readCrossrefJournalSearch({ message: { items: [item("Journal of Anthropological Archaeology"), item("Journal of Anthropological Archaeology")] } }, slug), null, "two matches: can't tell which");
  assert.equal(readCrossrefJournalSearch({ message: { items: [item("Journal of Anthropological Archaeology", "Springer")] } }, slug), null, "not on ScienceDirect");
});

test("a walled publisher page whose journal feed doesn't answer: no guessing at blog feed addresses", async () => {
  const pageUrl = "https://www.tandfonline.com/journals/zzzz20";
  const { fetch, calls } = stub({ [pageUrl]: forbidden(pageUrl) });
  const d = await lookupLink(pageUrl, { fetch, now: NOW });
  assert.ok(!d.ok);
  assert.ok(!calls.some((u) => /\/(?:feed|rss|atom)(?:\.xml)?\/?$/.test(new URL(u).pathname)), "no conventional blog feed address was asked for");
});

test("a society's page for its journal: the journal's feed on the publisher's platform first, the society's own feed after it, labelled", async () => {
  const pageUrl = "https://society.example/social-anthropology/";
  const journalFeed = "https://www.berghahnjournals.com/journalissuetocrss/journals/saas/saas-overview.xml";
  const html = `<html><head><title>Social Anthropology/Anthropologie Sociale – Society</title><link rel="alternate" type="application/rss+xml" title="Society" href="/feed/"></head>
    <body><a href="https://www.berghahnjournals.com/view/journals/saas/34/2/saas.34.issue-2.xml">Latest issue</a>
    <a href="https://www.berghahnjournals.com/view/journals/saas/saas-overview.xml">Read the journal</a></body></html>`;
  const { fetch, calls } = stub({
    [pageUrl]: page(pageUrl, html),
    "https://society.example/feed/": fakeResponse("https://society.example/feed/", rss("Society", "https://society.example/"), "application/rss+xml"),
    [journalFeed]: feed(journalFeed, "Social Anthropology/Anthropologie sociale"),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.via, c.matchesPage, c.note ?? null]), [
    ["Social Anthropology/Anthropologie sociale", copy.labels.articlesFeed, true, null],
    ["Society", copy.labels.wholeSiteFeed, true, WHOLE_SITE_NOTE],
  ]);
  assert.equal(calls.filter((u) => u === journalFeed).length, 1, "two links to one journal: one probe");
});

test("a page linking to a journal that isn't shown to be its own: offered, not claimed, with a note saying where it came from", async () => {
  const pageUrl = "https://blog.example/reading-list";
  const journalFeed = "https://www.tandfonline.com/feed/rss/ghan20";
  const html = `<html><head><title>My reading list</title></head><body><a href="https://www.tandfonline.com/toc/ghan20/current">this issue</a></body></html>`;
  const { fetch } = stub({ [pageUrl]: page(pageUrl, html), [journalFeed]: feed(journalFeed, "tandf: History and Anthropology: Table of Contents") });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage, c.note]), [["History and Anthropology", false, LINKED_JOURNAL_NOTE]]);
});

test("an article page whose metadata names a Wiley journal: the journal's feed from its ISSN", async () => {
  const pageUrl = "https://mirror.example/article/1";
  const html = `<html><head><title>An article</title><meta name="citation_publisher" content="John Wiley &amp; Sons"><meta name="citation_issn" content="0002-7294"><meta name="citation_issn" content="1548-1433"></head><body></body></html>`;
  const right = "https://onlinelibrary.wiley.com/feed/15481433/most-recent";
  const { fetch } = stub({ [pageUrl]: page(pageUrl, html), [right]: feed(right, "Wiley: American Anthropologist: Table of Contents") });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.matchesPage]), [["American Anthropologist", right, true]]);
});

test("a DOI whose journal has no feed rule: its doi.org page is asked for as a web page, and an empty result names the journal", async () => {
  const work = "https://api.crossref.org/works/10.1080%2F00187259.2026.2739223";
  const resolver = "https://doi.org/10.1080/00187259.2026.2739223";
  const { fetch, requests } = stub({
    [work]: json(work, { message: { publisher: "Informa UK Limited", "container-title": ["Human Organization"], "issn-type": [{ type: "print", value: "0018-7259" }] } }),
    // doi.org hands a feed reader's usual request to Crossref's metadata service, which refuses it.
    [resolver]: (url, accept) => (accept?.startsWith("text/html") ? page(url, "<html><head><title>Article</title></head><body>An article</body></html>") : fakeResponse(url, "", "text/plain", 406)),
  });
  const d = await lookupLink("10.1080/00187259.2026.2739223", { fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.reason, "nofeed");
  assert.equal(d.message, copy.discover.articleInJournal("Human Organization (Informa UK Limited)"));
  assert.ok(requests.some((c) => c.url === resolver && c.accept?.startsWith("text/html")));
});

test("a doi.org address when Crossref fails: the address as given, asked for as a web page, and that page's feeds", async () => {
  const work = "https://api.crossref.org/works/10.5555%2Fx.1";
  const resolver = "https://doi.org/10.5555/x.1";
  const landing = "https://journal.example/article/1";
  const html = `<html><head><title>Article</title><link rel="alternate" type="application/rss+xml" title="Journal" href="https://journal.example/feed"></head></html>`;
  const { fetch } = stub({
    [work]: fakeResponse(work, "busy", "text/plain", 503),
    [resolver]: (_url, accept) => (accept?.startsWith("text/html") ? page(landing, html) : fakeResponse(resolver, "", "text/plain", 406)),
    "https://journal.example/feed": feed("https://journal.example/feed", "The Journal"),
  });
  const d = ok(await lookupLink("https://doi.org/10.5555/x.1", { fetch, now: NOW }));
  assert.equal(d.url, resolver);
  assert.deepEqual(d.candidates.map((c) => c.title), ["The Journal"]);
});

test("a ScienceDirect journal: Crossref's one exact match gives the print ISSN its feed takes", async () => {
  const pageUrl = "https://www.sciencedirect.com/journal/journal-of-anthropological-archaeology";
  const search = "https://api.crossref.org/journals?query=journal%20of%20anthropological%20archaeology&rows=5";
  const feedUrl = "https://rss.sciencedirect.com/publication/science/02784165";
  const { fetch } = stub({
    [pageUrl]: forbidden(pageUrl),
    [search]: json(search, { message: { items: [{ title: "Journal of Anthropological Archaeology", publisher: "Elsevier BV", "issn-type": [{ type: "electronic", value: "1090-2686" }, { type: "print", value: "0278-4165" }] }] } }),
    [feedUrl]: feed(feedUrl, ""),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.origin]), [["Journal of Anthropological Archaeology", feedUrl, copy.journals.origin("Elsevier")]]);
});

test("Duke University Press: its walled pages get a message saying how to find the feed", async () => {
  const pageUrl = "https://read.dukeupress.edu/public-culture";
  const { fetch } = stub({ [pageUrl]: forbidden(pageUrl) });
  const d = await lookupLink(pageUrl, { fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.message, DUKE_MESSAGE);
});

const SD_SEARCH = "https://api.crossref.org/journals?query=journal%20of%20archaeological%20science&rows=5";
const SD_FEED = "https://rss.sciencedirect.com/publication/science/03054403";

test("a society's page linking to its journal on ScienceDirect: Crossref gives the ISSN, and the journal's feed is offered as the page's own", async () => {
  const pageUrl = "https://society.example/publications/jas.html";
  const html = `<html><head><title>Journal of Archaeological Science | Society</title></head><body><a href="https://www.sciencedirect.com/journal/journal-of-archaeological-science">Journal of Archaeological Science</a></body></html>`;
  const { fetch } = stub({
    [pageUrl]: page(pageUrl, html),
    [SD_SEARCH]: json(SD_SEARCH, { message: { items: [{ title: "Journal of Archaeological Science", publisher: "Elsevier BV", "issn-type": [{ type: "print", value: "0305-4403" }] }] } }),
    [SD_FEED]: feed(SD_FEED, ""),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.matchesPage]), [["Journal of Archaeological Science", SD_FEED, true]]);
});

test("a page's own journal from its metadata is still found when the page also links to another journal", async () => {
  const pageUrl = "https://mirror.example/article/2";
  const html = `<html><head><title>An article</title><meta name="citation_publisher" content="Wiley"><meta name="citation_issn" content="1548-1433"></head>
    <body><a href="https://www.tandfonline.com/toc/ghan20/current">see also</a></body></html>`;
  const wiley = "https://onlinelibrary.wiley.com/feed/15481433/most-recent";
  const tandf = "https://www.tandfonline.com/feed/rss/ghan20";
  const { fetch } = stub({ [pageUrl]: page(pageUrl, html), [wiley]: feed(wiley, "Wiley: American Anthropologist: Table of Contents"), [tandf]: feed(tandf, "tandf: History and Anthropology: Table of Contents") });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage]).sort(), [["American Anthropologist", true], ["History and Anthropology", false]]);
});

test("address words a page shares with a publisher's link (/journals) don't make the linked journal the page's own", async () => {
  const pageUrl = "https://library.example/journals";
  const tandf = "https://www.tandfonline.com/feed/rss/ghan20";
  const html = `<html><head><title>Our subscriptions</title></head><body><a href="https://www.tandfonline.com/journals/ghan20">one of many</a></body></html>`;
  const { fetch } = stub({ [pageUrl]: page(pageUrl, html), [tandf]: feed(tandf, "tandf: History and Anthropology: Table of Contents") });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage, c.note]), [["History and Anthropology", false, LINKED_JOURNAL_NOTE]]);
});

test("a DOI whose journal feed times out and whose page is busy: a retryable answer, not \"no feed\"", async () => {
  const work = "https://api.crossref.org/works/10.1111%2Faman.70137";
  const resolver = "https://doi.org/10.1111/aman.70137";
  const { fetch } = stub({
    [work]: json(work, { message: { publisher: "Wiley", "container-title": ["American Anthropologist"], "issn-type": [{ type: "electronic", value: "1548-1433" }] } }),
    "https://onlinelibrary.wiley.com/feed/15481433/most-recent": fakeFailure("timeout"),
    [resolver]: fakeResponse(resolver, "busy", "text/plain", 503),
  });
  const d = await lookupLink("10.1111/aman.70137", { fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.reason, "timeout");
  const busy = stub({
    [work]: json(work, { message: { publisher: "Informa UK Limited", "container-title": ["Human Organization"], "issn-type": [{ type: "print", value: "0018-7259" }] } }),
    [resolver]: fakeResponse(resolver, "slow down", "text/plain", 429),
  });
  const b = await lookupLink("10.1111/aman.70137", { fetch: busy.fetch, now: NOW });
  assert.ok(!b.ok);
  assert.equal(b.reason, "unreachable");
  assert.notEqual(b.message, copy.discover.articleInJournal("Human Organization (Informa UK Limited)"));
});

test("a journal the page links to and whose ISSN its metadata states is the page's own, once, and comes before journals it only links to", async () => {
  const pageUrl = "https://society.example/jas";
  const tandf = "https://www.tandfonline.com/feed/rss/ghan20";
  const html = `<html><head><title>Our journal</title><meta name="citation_publisher" content="Elsevier"><meta name="citation_issn" content="0305-4403"></head>
    <body><a href="https://www.tandfonline.com/toc/ghan20/current">see also</a> <a href="https://www.sciencedirect.com/journal/journal-of-archaeological-science">read it</a></body></html>`;
  const { fetch, calls } = stub({
    [pageUrl]: page(pageUrl, html),
    [SD_SEARCH]: json(SD_SEARCH, { message: { items: [{ title: "Journal of Archaeological Science", publisher: "Elsevier BV", "issn-type": [{ type: "print", value: "0305-4403" }] }] } }),
    [SD_FEED]: feed(SD_FEED, ""),
    [tandf]: feed(tandf, "tandf: History and Anthropology: Table of Contents"),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.matchesPage, c.note ?? null]), [["Journal of Archaeological Science", true, null], ["History and Anthropology", false, LINKED_JOURNAL_NOTE]]);
  assert.equal(calls.filter((u) => u === SD_FEED).length, 1);
  const one = ok(await lookupLink(pageUrl, { fetch, now: NOW, maxCandidates: 1 }));
  assert.deepEqual(one.candidates.map((c) => c.title), ["Journal of Archaeological Science"]);
});

test("a DOI that lands on a walled journal page whose feed times out: a retryable answer, not \"no feed\"", async () => {
  const work = "https://api.crossref.org/works/10.1080%2F00187259.2026.1";
  const resolver = "https://doi.org/10.1080/00187259.2026.1";
  const landing = "https://www.tandfonline.com/toc/rhum20/current";
  const { fetch } = stub({
    [work]: json(work, { message: { publisher: "Informa UK Limited", "container-title": ["Human Organization"], "issn-type": [{ type: "print", value: "0018-7259" }] } }),
    [resolver]: forbidden(landing),
    "https://www.tandfonline.com/feed/rss/rhum20": fakeFailure("timeout"),
  });
  const d = await lookupLink("10.1080/00187259.2026.1", { fetch, now: NOW });
  assert.ok(!d.ok);
  assert.equal(d.reason, "timeout");
});

const WILEY_MAIN = "https://onlinelibrary.wiley.com/feed/15481433/most-recent";
const WILEY_EARLY = "https://onlinelibrary.wiley.com/action/showFeed?jc=15481433&type=axatoc&feed=rss";
const wileyPage = "https://onlinelibrary.wiley.com/journal/15481433";

test("a journal with articles online that aren't in an issue yet: both feeds, each saying what it holds, the second named like the first", async () => {
  const { fetch } = stub({
    [WILEY_MAIN]: fakeResponse(WILEY_MAIN, rss("Wiley: American Anthropologist: Table of Contents", "https://onlinelibrary.wiley.com/doi/", [1, 2, 3]), "application/rss+xml"),
    [WILEY_EARLY]: fakeResponse(WILEY_EARLY, rss("Wiley-Online-Library: Table of Contents", "https://onlinelibrary.wiley.com/doi/", [7, 8]), "application/rss+xml"),
  });
  const d = ok(await lookupLink(wileyPage, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.via, c.note ?? null]), [
    ["American Anthropologist", copy.labels.articlesFeed, null],
    ["American Anthropologist", copy.labels.earlyArticlesFeed, EARLY_NOTE],
  ]);
});

test("a journal's second feed with the same articles as its main feed, or with none, is not offered as a choice", async () => {
  const same = rss("Wiley-Online-Library: Table of Contents", "https://onlinelibrary.wiley.com/doi/", [3, 1, 2]);
  for (const early of [same, rss("Wiley-Online-Library: Table of Contents", "https://onlinelibrary.wiley.com/doi/", [])]) {
    const { fetch } = stub({
      [WILEY_MAIN]: fakeResponse(WILEY_MAIN, rss("Wiley: American Anthropologist: Table of Contents", "https://onlinelibrary.wiley.com/doi/"), "application/rss+xml"),
      [WILEY_EARLY]: fakeResponse(WILEY_EARLY, early, "application/rss+xml"),
    });
    const d = ok(await lookupLink(wileyPage, { fetch, now: NOW }));
    assert.deepEqual(d.candidates.map((c) => c.via), [copy.labels.articlesFeed]);
  }
});

test("a subset is a choice of its own: an early-articles feed whose articles the main feed also carries is still offered", async () => {
  const { fetch } = stub({
    [WILEY_MAIN]: fakeResponse(WILEY_MAIN, rss("Wiley: Oceania: Table of Contents", "https://onlinelibrary.wiley.com/doi/", [1, 2, 3]), "application/rss+xml"),
    [WILEY_EARLY]: fakeResponse(WILEY_EARLY, rss("Wiley-Online-Library: Table of Contents", "https://onlinelibrary.wiley.com/doi/", [2, 3]), "application/rss+xml"),
  });
  const d = ok(await lookupLink(wileyPage, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => c.via), [copy.labels.articlesFeed, copy.labels.earlyArticlesFeed]);
});

test("a page's feeds in two formats with the same entries are one choice; feeds with the same name and newest entry but other entries are two", async () => {
  const pageUrl = "https://blog.example/";
  const html = `<html><head><title>Blog</title>
    <link rel="alternate" type="application/rss+xml" title="Blog" href="/rss">
    <link rel="alternate" type="application/atom+xml" title="Blog" href="/atom">
    <link rel="alternate" type="application/rss+xml" title="Blog" href="/everything"></head></html>`;
  const { fetch } = stub({
    [pageUrl]: page(pageUrl, html),
    "https://blog.example/rss": fakeResponse("https://blog.example/rss", rss("Blog", "https://blog.example/", [1, 2, 3]), "application/rss+xml"),
    "https://blog.example/atom": fakeResponse("https://blog.example/atom", rss("Blog", "https://blog.example/", [3, 2, 1]), "application/rss+xml"),
    "https://blog.example/everything": fakeResponse("https://blog.example/everything", rss("Blog", "https://blog.example/", [1, 2, 3, 4, 5]), "application/rss+xml"),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => c.feedUrl), ["https://blog.example/rss", "https://blog.example/everything"]);
});

test("an Open Journal Systems journal: its announcements are offered next to its articles, saying what they are", async () => {
  const pageUrl = "https://ojs.example/index.php/j/index";
  const articles = "https://ojs.example/index.php/j/gateway/plugin/WebFeedGatewayPlugin/atom";
  const news = "https://ojs.example/index.php/j/gateway/plugin/AnnouncementFeedGatewayPlugin/atom";
  const html = `<html><head><title>The Journal</title><link rel="alternate" type="application/atom+xml" href="${articles}"></head></html>`;
  const { fetch } = stub({
    [pageUrl]: page(pageUrl, html),
    [articles]: fakeResponse(articles, rss("The Journal", "https://ojs.example/index.php/j/article/view/"), "application/rss+xml"),
    [news]: fakeResponse(news, rss("The Journal: Announcements", "https://ojs.example/index.php/j/announcement/view/"), "application/rss+xml"),
  });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.via, c.note ?? null]), [["The Journal", copy.labels.postsFeed, null], ["The Journal: Announcements", copy.labels.announcementsFeed, OJS_ANNOUNCEMENTS_NOTE]]);
});

test("Project MUSE: a journal's articles and its issues, two feeds with nothing in common", async () => {
  const articles = "https://muse.jhu.edu/feeds/latest_articles?jid=10";
  const issues = "https://muse.jhu.edu/feeds/latest_issues?jid=10";
  const { fetch } = stub({
    [articles]: fakeResponse(articles, rss("Project MUSE®: Anthropological Quarterly - Latest Articles", "https://muse.jhu.edu/article/"), "application/rss+xml"),
    [issues]: fakeResponse(issues, rss("Project MUSE®: Anthropological Quarterly - Latest Issues", "https://muse.jhu.edu/issue/"), "application/rss+xml"),
  });
  const d = ok(await lookupLink("https://muse.jhu.edu/journal/10", { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.via, c.note ?? null]), [["Anthropological Quarterly", copy.labels.articlesFeed, null], ["Anthropological Quarterly", copy.labels.issuesFeed, ISSUES_NOTE]]);
});

test("an MDPI journal page: the journal's own feed, chosen, and MDPI's feed of all its journals after it, labelled as the whole site's", async () => {
  const pageUrl = "https://www.mdpi.com/journal/sensors";
  const journalFeedUrl = "https://www.mdpi.com/rss/journal/sensors";
  const all = "https://www.mdpi.com/rss";
  const { fetch } = stub({ [pageUrl]: forbidden(pageUrl), [journalFeedUrl]: feed(journalFeedUrl, "Sensors"), [all]: feed(all, "MDPI Publishing") });
  const d = ok(await lookupLink(pageUrl, { fetch, now: NOW }));
  assert.deepEqual(d.candidates.map((c) => [c.title, c.feedUrl, c.via, c.note ?? null]), [
    ["Sensors", journalFeedUrl, copy.labels.articlesFeed, null],
    ["MDPI Publishing", all, copy.labels.wholeSiteFeed, WHOLE_SITE_NOTE],
  ]);
  assert.ok(d.candidates.every((c) => c.matchesPage === undefined), "nothing claims the page, so the first (the journal's own feed) starts out chosen");
});
