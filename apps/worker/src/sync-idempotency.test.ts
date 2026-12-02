import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FakeEngine } from "../../../packages/freshrss/src/testing/fake-engine.ts";
import type { App } from "../../api/src/app.ts";
import { internalRouter } from "../../api/src/routes/internal.ts";
import { internalServer } from "../../api/src/server.ts";
import { enqueue, expireLeases } from "../../api/src/services/jobs.ts";
import { entry, makeOwner, makeSource, makeTestApp } from "../../api/src/testing.ts";
import { createHandlers, defaultMakeClient } from "./handlers.ts";
import { InternalApi, InternalApiError } from "./internal-api.ts";
import { createLogger } from "./log.ts";
import { Worker } from "./runner.ts";
import { EngineUserSecrets } from "./secrets.ts";

/*
 * What a job's retries and replays do to the product, against the real API (internal listener, real database): the same
 * sync work offered again adds nothing, and a worker that lost its lease can no longer change anything.
 */

const quiet = createLogger(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
    await wait(10);
  }
}

/** The API's internal listener on a real database, and the worker's client of it. */
async function realApi(env: Record<string, string> = {}) {
  const { app, cleanup } = makeTestApp(env);
  const server: Server = internalServer(app, internalRouter(app));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const api = new InternalApi({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: { get: () => app.serviceToken, invalidate() {} }, retryDelaysMs: [] });
  return {
    app, api,
    async close() {
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      cleanup();
    },
  };
}

const rows = (app: App, sql: string, ...params: string[]) => app.db.get<{ n: number }>(sql, ...params)!.n;
const itemCount = (app: App, accountId: string) => rows(app, "SELECT COUNT(*) AS n FROM items WHERE account_id = ?", accountId);
const jobRow = (app: App, id: string) => app.db.get<{ status: string; lease_id: string | null; result: string | null }>("SELECT status, lease_id, result FROM jobs WHERE id = ?", id)!;
const isLeaseLost = (e: unknown) => e instanceof InternalApiError && e.kind === "lease_lost";

test("the same sync batch posted twice adds its items once", async () => {
  const s = await realApi();
  try {
    const owner = makeOwner(s.app, { admin: false });
    makeSource(s.app, owner, "Example", "feed/1");
    enqueue(s.app, "engine.sync", { engineUserId: owner.engineUserId }, { accountId: owner.accountId });
    const [leased] = await s.api.lease(["engine.sync"], 1);
    const batch = {
      leaseId: leased!.leaseId, idempotencyKey: "replay-key-0000001", engineIdentity: "freshrss:test", done: false,
      entries: [entry("feed/1"), entry("feed/1"), entry("feed/1")], checkpoint: { continuation: null, newestCrawlUsec: null },
    };
    assert.equal((await s.api.submitBatch(owner.engineUserId, batch)).accepted, 3);
    assert.equal(itemCount(s.app, owner.accountId), 3);
    // The answer was lost on the way back, so the worker offers the batch again.
    assert.equal((await s.api.submitBatch(owner.engineUserId, batch)).duplicates, 3, "every entry is reported as one already seen");
    assert.equal(itemCount(s.app, owner.accountId), 3);
  } finally {
    await s.close();
  }
});

test("a sync run again from the start after its checkpoint was lost adds nothing", async () => {
  const engine = new FakeEngine();
  const feed = engine.addFeed("https://example.org/feed.xml", "Example");
  for (let i = 0; i < 8; i++) engine.addEntry({ id: (1_762_000_000n + BigInt(i * 30)) * 1_000_000n + BigInt(i), feedId: feed.id, title: `E${i}`, content: `<p>${i}</p>`, link: `https://example.org/${i}` });
  const engineServer = await engine.listen();
  const s = await realApi({ PURSS_ENGINE_URL: engineServer.baseUrl });
  const dir = mkdtempSync(path.join(tmpdir(), "purss-worker-replay-"));
  const secrets = new EngineUserSecrets(path.join(dir, "engine-users"));
  const worker = new Worker({
    api: s.api, log: quiet, concurrency: 1, pollIntervalMs: 20, maxBackoffMs: 200, drainTimeoutMs: 2000,
    handlers: createHandlers({
      api: s.api, secrets, secretsDir: dir, log: quiet, makeClient: defaultMakeClient(3000),
      admin: { ensureUser: async () => ({ created: true }), engineIdentity: async () => "freshrss:test", userExists: async () => true, deleteUser: async () => {} },
      syncPageSize: 3, syncOverlapSeconds: 0, syncMaxBatchBytes: 700_000, requestTimeoutMs: 3000,
    }),
  });
  const loop = worker.run();
  try {
    const owner = makeOwner(s.app, { admin: false });
    const username = s.app.db.get<{ username: string }>("SELECT username FROM engine_users WHERE id = ?", owner.engineUserId)!.username;
    engine.users.set(username, secrets.ensure(owner.engineUserId).apiPassword);
    makeSource(s.app, owner, "Example", "feed/1");

    const first = enqueue(s.app, "engine.sync", { engineUserId: owner.engineUserId }, { accountId: owner.accountId });
    await until(() => jobRow(s.app, first).status === "done");
    assert.equal(itemCount(s.app, owner.accountId), 8);
    const applied = rows(s.app, "SELECT COUNT(*) AS n FROM applied_batches");

    // The checkpoint's commit was lost, so the next run walks the whole feed again and offers every page a second time.
    s.app.db.run("DELETE FROM sync_checkpoints WHERE engine_user_id = ?", owner.engineUserId);
    const second = enqueue(s.app, "engine.sync", { engineUserId: owner.engineUserId }, { accountId: owner.accountId });
    await until(() => jobRow(s.app, second).status === "done");
    assert.equal((JSON.parse(jobRow(s.app, second).result!) as { entries: number }).entries, 8, "everything was offered again");
    assert.equal(itemCount(s.app, owner.accountId), 8);
    assert.equal(rows(s.app, "SELECT COUNT(*) AS n FROM applied_batches"), applied, "the replayed pages are recognised by their keys");
  } finally {
    await worker.drain();
    await loop;
    await engineServer.close();
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker that lost its lease cannot post a batch, complete or fail the job, whatever the new holder has done", async () => {
  const s = await realApi();
  try {
    const owner = makeOwner(s.app, { admin: false });
    makeSource(s.app, owner, "Example", "feed/1");
    const id = enqueue(s.app, "engine.sync", { engineUserId: owner.engineUserId }, { accountId: owner.accountId });
    const [slow] = await s.api.lease(["engine.sync"], 1);
    // The first worker stalls past its lease; the job is handed to a second one.
    s.app.db.run("UPDATE jobs SET lease_expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), id);
    assert.equal(expireLeases(s.app), 1);
    const [current] = await s.api.lease(["engine.sync"], 1);
    assert.equal(current!.id, id);
    assert.notEqual(current!.leaseId, slow!.leaseId);

    const staleBatch = { leaseId: slow!.leaseId, idempotencyKey: "stale-key-00000001", engineIdentity: "freshrss:test", done: true, entries: [entry("feed/1")], checkpoint: { continuation: null, newestCrawlUsec: null } };
    await assert.rejects(s.api.submitBatch(owner.engineUserId, staleBatch), isLeaseLost);
    await assert.rejects(s.api.complete(id, slow!.leaseId, { from: "slow" }), isLeaseLost);
    await assert.rejects(s.api.fail(id, slow!.leaseId, "slow worker gave up", false), isLeaseLost);
    assert.equal(itemCount(s.app, owner.accountId), 0, "the stale batch added nothing");
    assert.equal(rows(s.app, "SELECT COUNT(*) AS n FROM applied_batches"), 0);
    assert.deepEqual({ status: jobRow(s.app, id).status, lease: jobRow(s.app, id).lease_id }, { status: "leased", lease: current!.leaseId }, "the new holder's job is untouched");

    await s.api.complete(id, current!.leaseId, { from: "current" });
    await assert.rejects(s.api.complete(id, slow!.leaseId, { from: "slow" }), isLeaseLost);
    await assert.rejects(s.api.fail(id, slow!.leaseId, "slow worker gave up", true), isLeaseLost);
    assert.deepEqual({ status: jobRow(s.app, id).status, result: JSON.parse(jobRow(s.app, id).result!) }, { status: "done", result: { from: "current" } });
  } finally {
    await s.close();
  }
});
