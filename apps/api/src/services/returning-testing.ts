import type { App, Principal } from "../app.ts";
import { makeOwner, makeTestApp } from "../testing.ts";
import { nowIso } from "../http.ts";
import { insertItem } from "./item-store.ts";
import type { NewItem } from "./item-store.ts";

/* TEST ONLY: an account with a source to read, the clock helpers and the readers of New markers and notifications that the tests of what brings a person back share. */

export const DAY = 86_400_000;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
export const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

export type Owner = Principal & { engineUserId: string };

export function setup(env: Record<string, string> = {}) {
  const { app, cleanup } = makeTestApp(env);
  const p = makeOwner(app);
  return { app, p, cleanup };
}

let serial = 0;
export function addItem(app: App, p: Owner, sourceId: string | null, over: Partial<NewItem> = {}): string {
  serial++;
  return app.db.tx(() => insertItem(app, {
    accountId: p.accountId, sourceId, kind: "article", title: `Item ${serial}`, url: `https://example.org/r/${serial}`, author: null,
    summaryHtml: `<p>About ${serial}</p>`, contentHtml: null, imageUrl: null, durationSeconds: null, doi: null, curatorNote: null,
    publishedAt: null, discoveredAt: nowIso(), enclosures: [], isNew: true, reason: "test", ...over,
  })).id;
}

export const fresh = (app: App, id: string) => app.db.get<{ is_new: number }>("SELECT is_new FROM item_state WHERE item_id = ?", id)!.is_new === 1;
export const revision = (app: App, id: string) => app.db.get<{ revision: number }>("SELECT revision FROM item_state WHERE item_id = ?", id)!.revision;
export const notes = (app: App) => app.db.all<{ title: string; body: string | null; source_id: string | null; kind: string; seen_at: string | null }>("SELECT title, body, source_id, kind, seen_at FROM notifications ORDER BY created_at, id");
