import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { crossrefWorksToRss } from "./crossref.ts";
import type { BridgeClient, DiscoveryDraft, FetchFn } from "./link-lookup.ts";
import type { SafeFetchResult } from "./safe-fetch.ts";

/*
 * Test helpers shared by the connector tests. Not exported from the package index.
 * Everything binds to 127.0.0.1 and is reached through the in-process
 * `testAllowAddress` allowance of the fetch layer.
 */

export const allowLoopback = (ip: string): boolean => ip === "127.0.0.1";

export type TestServer = {
  url: string;
  origin: string;
  port: number;
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders }[];
  close: () => Promise<void>;
};

export async function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, server: TestServer) => void): Promise<TestServer> {
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    api.requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers });
    handler(req, res, api);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const api: TestServer = {
    url: `http://127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
    port,
    requests: [],
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  return api;
}

export function send(res: http.ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": type, ...headers });
  res.end(body);
}

/** A canned successful safeFetch result, for tests that stub the fetch layer. */
export function fakeResponse(url: string, body: string | Buffer, contentType: string, status = 200, extra: { redirects?: string[]; headers?: Record<string, string> } = {}): SafeFetchResult {
  const buf = typeof body === "string" ? Buffer.from(body) : body;
  return {
    ok: true,
    response: {
      url,
      requestedUrl: url,
      redirects: extra.redirects ?? [],
      status,
      headers: { "content-type": contentType, ...extra.headers },
      mediaType: contentType.split(";")[0]!.trim().toLowerCase(),
      contentType,
      body: buf,
      bytes: buf.length,
      truncated: false,
      remoteAddress: "93.184.216.34",
      fetchedAt: new Date().toISOString(),
    },
  };
}

export function fakeFailure(reason: "blocked" | "unreachable" | "toolarge" | "timeout" | "invalid" | "aborted", message = "failure"): SafeFetchResult {
  return { ok: false, reason, message, detail: `${reason} (test)` };
}

export const WEEKLY = ["Mon, 02 Nov 2026 10:00:00 GMT", "Mon, 26 Oct 2026 10:00:00 GMT", "Mon, 19 Oct 2026 10:00:00 GMT", "Mon, 12 Oct 2026 10:00:00 GMT", "Mon, 05 Oct 2026 10:00:00 GMT"];

/** An RSS feed with one dated entry per date, weekly by default; entries are told apart by `link`. */
export function weeklyRss(title: string, dates = WEEKLY, link = "https://x.example"): string {
  const items = dates.map((d, i) => `<item><title>${title} ${i + 1}</title><link>${link}/p${i + 1}</link><guid>g${i + 1}</guid><pubDate>${d}</pubDate><description>A teaser</description></item>`).join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>${link}/</link><description>x</description>${items}</channel></rss>`;
}

export type FetchRoute = SafeFetchResult | ((url: string, accept: string | undefined) => SafeFetchResult);

/** A fetcher for the lookup that answers from a table of addresses and gives any other address a 404 page. `calls` lists the addresses asked for, in order. */
export function stubFetch(routes: Record<string, FetchRoute>): { fetch: FetchFn; calls: string[]; requests: { url: string; accept: string | undefined }[] } {
  const calls: string[] = [];
  const requests: { url: string; accept: string | undefined }[] = [];
  const fetch: FetchFn = async (url, opts) => {
    calls.push(url);
    requests.push({ url, accept: opts?.accept });
    const route = routes[url];
    if (!route) return fakeResponse(url, "<html><body>Not found</body></html>", "text/html", 404);
    return typeof route === "function" ? route(url, opts?.accept) : route;
  };
  return { fetch, calls, requests };
}

export const jsonResponse = (url: string, data: unknown): SafeFetchResult => fakeResponse(url, JSON.stringify(data), "application/json");

/** A lookup that found something; the draft is printed when it did not. */
export function okDraft(d: DiscoveryDraft): Extract<DiscoveryDraft, { ok: true }> {
  assert.ok(d.ok, JSON.stringify(d));
  return d;
}

/** An RSS feed whose entries are its own: article N of `title`, linked under `link`, so two such feeds never share an entry. */
export function articlesRss(title: string, link = "https://journal.example/", numbers = [1, 2, 3]): string {
  const items = numbers.map((i) => `<item><title>Article ${i} of ${title}</title><link>${link}a${i}</link><guid>${link}a${i}</guid><pubDate>Mon, ${String(i).padStart(2, "0")} Nov 2026 10:00:00 GMT</pubDate></item>`).join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>${link}</link><description>x</description>${items}</channel></rss>`;
}

/** The answer of a feed at `url` whose entries are its own. */
export const ownFeed = (url: string, title: string): SafeFetchResult => fakeResponse(url, articlesRss(title, `${url}/`), "application/rss+xml");

/** Crossref's answer for a journal's works, shaped like the live API's (`message.items`). */
export function crossrefWorks(items: Record<string, unknown>[], journal = "New Directions for Child and Adolescent Development") {
  return { status: "ok", message: { items: items.map((i) => ({ "container-title": [journal], type: "journal-article", ...i })) } };
}

export const CROSSREF_ARTICLE = {
  DOI: "10.1155/cad/8705978",
  title: ["The Effects of Working Memory Updating on <i>Chinese</i> Reading Comprehension"],
  subtitle: ["A Longitudinal Study"],
  author: [{ given: "Li", family: "Wang" }, { given: "Mei", family: "Chen" }, { name: "Child Study Group" }],
  abstract: "<jats:title>Abstract</jats:title><jats:p>Working memory &amp; reading.</jats:p><jats:p>Second <jats:italic>paragraph</jats:italic>.</jats:p>",
  created: { "date-time": "2026-05-22T09:14:00Z" },
  "published-online": { "date-parts": [[2026, 5, 21]] },
};

/** A bridge router that answers Crossref sources with the journal's works converted, and records what it was asked. */
export function crossrefRouter(byIssn: Record<string, string>): { bridge: BridgeClient; asked: string[] } {
  const asked: string[] = [];
  const bridge: BridgeClient = async (t) => {
    asked.push(`${t.service.id}/${t.key}`);
    const journal = byIssn[t.key];
    if (t.service.id !== "crossref" || !journal) return { status: 404, body: Buffer.from("Not found.\n") };
    return { status: 200, body: Buffer.from(crossrefWorksToRss(crossrefWorks([CROSSREF_ARTICLE], journal), t.key)) };
  };
  return { bridge, asked };
}
