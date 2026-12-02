import test from "node:test";
import assert from "node:assert/strict";
import type { SearchResult } from "@purss/domain";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../testing.ts";
import { applySyncBatch } from "../services/sync.ts";
import { call, signIn, startTestServer } from "../features-testing.ts";
import { extraRouters } from "./index.ts";
import { publicRouter } from "./public.ts";

async function boot(matches: number) {
  const { app, cleanup } = makeTestApp();
  const owner = makeOwner(app, { admin: false });
  makeSource(app, owner, "Tides", "feed/tides");
  applySyncBatch(app, owner.engineUserId, batch(Array.from({ length: matches }, (_, i) => entry("feed/tides", {
    title: `Tide table ${i + 1}`, summaryHtml: `<p>Low water at ${i + 1}.</p>`, publishedAt: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(),
  }))));
  const server = await startTestServer(app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
  return { app, session: signIn(app, owner.accountId), server, close: async () => { await server.close(); cleanup(); } };
}
const search = async (b: Awaited<ReturnType<typeof boot>>, query: string) => {
  const r = await call(b.app, b.server.base, "GET", `/api/search?${query}`, b.session);
  assert.equal(r.status, 200, r.text);
  return r.json as SearchResult;
};

test("a search answers with a few items and says whether there are more; asking for more returns them, to a ceiling, and nonsense falls back", async (t) => {
  const cases: { matches: number; query: string; items: number; hasMore: boolean; note: string }[] = [
    { matches: 120, query: "q=tide", items: 8, hasMore: true, note: "the search box starts with a few" },
    { matches: 120, query: "q=tide&limit=24", items: 24, hasMore: true, note: "asking for more" },
    { matches: 120, query: "q=tide&limit=100000", items: 100, hasMore: true, note: "a huge limit is capped, not refused, and there are still more" },
    { matches: 30, query: "q=tide&limit=100", items: 30, hasMore: false, note: "every match fits" },
    { matches: 30, query: "q=tide&limit=30", items: 30, hasMore: false, note: "exactly as many as there are" },
    { matches: 30, query: "q=tide&limit=29", items: 29, hasMore: true, note: "one short" },
    { matches: 3, query: "q=tide", items: 3, hasMore: false, note: "a few matches say there are no more" },
    { matches: 3, query: "q=tide&limit=0", items: 3, hasMore: false, note: "nonsense falls back to the first answer's size" },
    { matches: 3, query: "q=tide&limit=abc", items: 3, hasMore: false, note: "nonsense falls back to the first answer's size" },
    { matches: 3, query: "q=tide&limit=1", items: 1, hasMore: true, note: "a limit below the matches" },
    { matches: 3, query: "q=", items: 0, hasMore: false, note: "no words, no matches" },
  ];
  for (const matches of [...new Set(cases.map((c) => c.matches))]) {
    const b = await boot(matches);
    t.after(b.close);
    for (const c of cases.filter((x) => x.matches === matches)) {
      const answer = await search(b, c.query);
      assert.deepEqual([answer.items.length, answer.hasMore], [c.items, c.hasMore], `${matches} matches, ${c.query}: ${c.note}`);
    }
    if (matches === 120) {
      const first = await search(b, "q=tide");
      const more = await search(b, "q=tide&limit=24");
      assert.deepEqual(more.items.slice(0, 8).map((i) => i.id), first.items.map((i) => i.id), "the first answer's items stay where they were");
      assert.equal(new Set((await search(b, "q=tide&limit=100000")).items.map((i) => i.id)).size, 100, "none twice");
    }
  }
});
