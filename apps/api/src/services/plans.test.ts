import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { newId, PLAN_LIMITS } from "@purss/domain";
import { makeOwner, makeSource, makeTestApp } from "../testing.ts";
import type { App, Principal } from "../app.ts";
import { HttpError } from "../http.ts";
import { createCollection } from "./collections.ts";
import { holdCandidate } from "./discovery-cache.ts";
import { applyImport, stageImport, streamExport } from "./portability.ts";
import { assignMissingPlans, planUsage } from "./plans.ts";
import { followSource, unfollowSource } from "./sources.ts";
import { updateAccount } from "./admin.ts";
import { OPTIONAL_SECTION_NAMES, SECTION_NAMES, sha256Hex } from "./archive-format.ts";

const { plans } = server.api;
const base = { collectionId: null, newCollectionName: null, markPrivate: false, fullText: false };
const hosted = () => makeTestApp({ PURSS_MODE: "hosted", PURSS_PUBLIC_ORIGIN: "https://purss.example" });

function hold(p: Principal, n: number): string {
  const token = newId("dsc");
  holdCandidate(token, p.accountId, {
    feedUrl: `https://example.org/new/${n}.xml`, siteUrl: "https://example.org/", title: `New ${n}`, kind: "feed",
    origin: "RSS feed", via: "Posts feed", cadence: null, samples: [], route: "feed-address", entry: "paste", summariesOnly: false, privateWarning: null,
  });
  return token;
}

const fill = (app: App, p: Principal, n: number, prefix = "feed") => { for (let i = 0; i < n; i++) makeSource(app, p, `Source ${i}`, `${prefix}/${i}`); };
const collection = (app: App, p: Principal, name: string) => createCollection(app, p, { name, emoji: null, mode: "sources", sourceIds: [], query: null, view: "list" });
/** Recompute the manifest after editing a section, as a foreign producer could. */
function rebuild(doc: any): any {
  const sections: Record<string, { count: number; sha256: string }> = {};
  for (const n of [...SECTION_NAMES, ...OPTIONAL_SECTION_NAMES]) if (doc[n] !== undefined) sections[n] = { count: Array.isArray(doc[n]) ? doc[n].length : 1, sha256: sha256Hex(JSON.stringify(doc[n])) };
  return { ...doc, manifest: { algorithm: "sha256", sections } };
}
const refused = (code: string) => (e: unknown) => e instanceof HttpError && e.status === 403 && e.code === code;

test("Free allows 100 followed sources; the 101st is refused, saved links and unfollowed sources don't count", (t) => {
  const { app, cleanup } = hosted();
  t.after(cleanup);
  const p = makeOwner(app, { admin: false });
  assert.equal(planUsage(app, p.accountId).plan, "free");
  fill(app, p, PLAN_LIMITS.free.sources! - 1);
  makeSource(app, p, "Saved links", "manual/1", { kind: "manual" });
  followSource(app, p, { ...base, token: hold(p, 1) });
  assert.deepEqual(planUsage(app, p.accountId).sources, { used: 100, limit: 100 });
  assert.throws(() => followSource(app, p, { ...base, token: hold(p, 2) }), refused("plan_limit"));
  assert.equal(planUsage(app, p.accountId).sources.used, 100, "nothing was added");

  const first = app.db.get<{ id: string }>("SELECT id FROM sources WHERE account_id = ? AND kind = 'feed' ORDER BY created_at LIMIT 1", p.accountId)!.id;
  unfollowSource(app, p, first);
  followSource(app, p, { ...base, token: hold(p, 2) });
  assert.equal(planUsage(app, p.accountId).sources.used, 100);
});

test("following again an address already followed is not a new source, even at the limit", (t) => {
  const { app, cleanup } = hosted();
  t.after(cleanup);
  const p = makeOwner(app, { admin: false });
  fill(app, p, PLAN_LIMITS.free.sources! - 1);
  const s = followSource(app, p, { ...base, token: hold(p, 7) });
  assert.equal(followSource(app, p, { ...base, token: hold(p, 7) }).id, s.id);
});

test("Free allows 5 collections, also when made while following; More 25 and Even More 50", (t) => {
  const { app, cleanup } = hosted();
  t.after(cleanup);
  const p = makeOwner(app, { admin: false });
  for (let i = 0; i < 5; i++) collection(app, p, `C${i}`);
  assert.throws(() => collection(app, p, "C5"), refused("plan_limit"));
  assert.throws(() => followSource(app, p, { ...base, token: hold(p, 1), newCollectionName: "Via follow" }), refused("plan_limit"));
  assert.equal(planUsage(app, p.accountId).sources.used, 0, "the refused follow added no source either");

  const admin = makeOwner(app);
  updateAccount(app, admin, p.accountId, { plan: "plus" });
  for (let i = 5; i < 25; i++) collection(app, p, `C${i}`);
  assert.deepEqual(planUsage(app, p.accountId).collections, { used: 25, limit: 25 });
  assert.throws(() => collection(app, p, "C25"), { message: server.api.plans.collectionsLimit("25", server.api.plans.proAllowsMore) });

  updateAccount(app, admin, p.accountId, { plan: "pro" });
  for (let i = 25; i < 50; i++) collection(app, p, `C${i}`);
  assert.deepEqual(planUsage(app, p.accountId).collections, { used: 50, limit: 50 });
  assert.throws(() => collection(app, p, "C50"), { message: server.api.plans.collectionsLimit("50", "") });
});

test("a smaller plan keeps what the account has and only stops new follows", (t) => {
  const { app, cleanup } = hosted();
  t.after(cleanup);
  const admin = makeOwner(app);
  const p = makeOwner(app, { admin: false });
  updateAccount(app, admin, p.accountId, { plan: "plus" });
  fill(app, p, 120);
  updateAccount(app, admin, p.accountId, { plan: "free" });
  assert.deepEqual(planUsage(app, p.accountId).sources, { used: 120, limit: 100 });
  assert.throws(() => followSource(app, p, { ...base, token: hold(p, 1) }), refused("plan_limit"));
});

test("self-hosted installs have no plans or limits; administrators on hosted installs are unlimited", (t) => {
  const self = makeTestApp();
  t.after(self.cleanup);
  const p = makeOwner(self.app, { admin: false });
  for (let i = 0; i < 6; i++) collection(self.app, p, `C${i}`);
  const c = planUsage(self.app, p.accountId);
  assert.deepEqual({ ...c, storage: { ...c.storage, used: 0 } }, { plan: null, sources: { used: 0, limit: null }, collections: { used: 6, limit: null }, storage: { used: 0, limit: null } });

  const h = hosted();
  t.after(h.cleanup);
  const admin = makeOwner(h.app);
  assert.equal(planUsage(h.app, admin.accountId).plan, "unlimited");
  for (let i = 0; i < 6; i++) collection(h.app, admin, `C${i}`);
});

test("on a hosted install, accounts from before plans get one when the API starts", (t) => {
  const { app, cleanup } = hosted();
  t.after(cleanup);
  const admin = makeOwner(app);
  const p = makeOwner(app, { admin: false });
  app.db.run("UPDATE accounts SET plan = NULL");
  assignMissingPlans(app);
  assert.equal(planUsage(app, admin.accountId).plan, "unlimited");
  assert.equal(planUsage(app, p.accountId).plan, "free");
});

test("an import that would follow more sources or add more collections than the plan allows is refused before anything is written", async (t) => {
  const from = makeTestApp();
  t.after(from.cleanup);
  const pa = makeOwner(from.app);
  fill(from.app, pa, 30, "theirs");
  for (let i = 0; i < 4; i++) collection(from.app, pa, `C${i}`);
  const parts: string[] = [];
  await streamExport(from.app, pa, (c) => { parts.push(c); });
  const doc = JSON.parse(parts.join(""));

  const { app, cleanup } = hosted();
  t.after(cleanup);
  const p = makeOwner(app, { admin: false });
  fill(app, p, 80);
  const preview = stageImport(app, p, doc);
  assert.equal(preview.overPlan, plans.sourcesLimit("100", plans.plusAllowsMore));
  assert.throws(() => applyImport(app, p, preview.token), refused("plan_limit"));
  assert.equal(planUsage(app, p.accountId).sources.used, 80, "nothing was imported");

  collection(app, p, "Mine");
  collection(app, p, "Mine too");
  app.db.run("DELETE FROM sources WHERE account_id = ? AND title LIKE 'Source 1%'", p.accountId);
  const again = stageImport(app, p, doc);
  assert.equal(again.overPlan, plans.collectionsLimit("5", plans.plusAllowsMore), "now the sources fit, but 2 + 4 collections don't");
});

test("an administrator is unlimited while they are one, whatever plan they keep for afterwards", (t) => {
  const { app, cleanup } = hosted();
  t.after(cleanup);
  const admin = makeOwner(app);
  const p = makeOwner(app, { admin: false });
  for (let i = 0; i < 4; i++) collection(app, p, `C${i}`);
  updateAccount(app, admin, p.accountId, { isAdmin: true });
  assert.equal(planUsage(app, p.accountId).plan, "unlimited");
  collection(app, p, "C4");
  updateAccount(app, makeOwner(app), p.accountId, { isAdmin: false });
  assert.equal(planUsage(app, p.accountId).plan, "free", "back on the plan they had");
  assert.throws(() => collection(app, p, "C5"), refused("plan_limit"));
});

test("an import whose records land on one source counts that source once", async (t) => {
  const from = makeTestApp();
  t.after(from.cleanup);
  const pa = makeOwner(from.app);
  makeSource(from.app, pa, "Shared", "shared");
  const parts: string[] = [];
  await streamExport(from.app, pa, (c) => { parts.push(c); });
  const doc = JSON.parse(parts.join(""));
  const twin = { ...doc.sources[0], id: "src_twin", feedUrl: `${doc.sources[0].feedUrl}/` };
  doc.sources.push(twin);

  const { app, cleanup } = hosted();
  t.after(cleanup);
  const p = makeOwner(app, { admin: false });
  fill(app, p, PLAN_LIMITS.free.sources! - 1);
  const shared = makeSource(app, p, "Shared", "shared");
  unfollowSource(app, p, shared);
  const preview = stageImport(app, p, rebuild(doc));
  assert.equal(preview.overPlan, null);
  applyImport(app, p, preview.token);
  assert.deepEqual(planUsage(app, p.accountId).sources, { used: 100, limit: 100 });
});

test("planUsage carries the storage allowance set for the account, whatever the mode", (t) => {
  const self = makeTestApp();
  t.after(self.cleanup);
  const p = makeOwner(self.app, { admin: false });
  self.app.db.run("INSERT INTO storage_accounts (account_id, used_bytes, allowance_bytes) VALUES (?, 0, ?) ON CONFLICT (account_id) DO UPDATE SET allowance_bytes = excluded.allowance_bytes", p.accountId, 1024 ** 3);
  const c = planUsage(self.app, p.accountId);
  assert.equal(c.plan, null);
  assert.equal(c.sources.limit, null, "no plan: no source limit");
  assert.equal(c.storage.limit, 1024 ** 3);
});
