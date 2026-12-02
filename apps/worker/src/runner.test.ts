import assert from "node:assert/strict";
import test from "node:test";
import type { FailureReason, JobKind } from "@purss/domain";
import { EngineError } from "@purss/freshrss";
import { InternalApi, InternalApiError } from "./internal-api.ts";
import { createLogger } from "./log.ts";
import { JobFailure, KeyedLock, Worker, abortableSleep, classify } from "./runner.ts";
import type { Handlers } from "./runner.ts";
import { FakeInternalApi } from "./testing/fake-internal-api.ts";

const quiet = createLogger(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
    await wait(10);
  }
}

async function harness(opts: { handlers: Handlers; kinds?: readonly JobKind[]; concurrency?: number; drainTimeoutMs?: number; leaseSeconds?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; pollIntervalMs?: number }) {
  const fake = new FakeInternalApi();
  if (opts.leaseSeconds) fake.leaseSeconds = opts.leaseSeconds;
  const srv = await fake.listen();
  const api = new InternalApi({ baseUrl: srv.url, token: { get: () => fake.token, invalidate() {} }, retryDelaysMs: [10, 10] });
  const worker = new Worker({
    api,
    handlers: opts.handlers,
    ...(opts.kinds ? { kinds: opts.kinds } : {}),
    log: quiet,
    concurrency: opts.concurrency ?? 2,
    pollIntervalMs: opts.pollIntervalMs ?? 20,
    maxBackoffMs: 200,
    drainTimeoutMs: opts.drainTimeoutMs ?? 2000,
    sleep: opts.sleep,
  });
  const loop = worker.run();
  return {
    fake,
    worker,
    async stop() {
      await worker.drain();
      await loop;
      await srv.close();
    },
  };
}

/** Runs `body` against a started worker and always stops it, so a failing assertion reports instead of leaving the worker and its server running. */
async function withHarness(opts: Parameters<typeof harness>[0], body: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>): Promise<void> {
  const h = await harness(opts);
  try {
    await body(h);
  } finally {
    await h.stop();
  }
}

const mark = (id = "eu1") => ({ engineUserId: id, externalIds: ["1"], read: true });

test("leases a job, validates its payload, runs the handler and reports completion with the result", async () => {
  let seen: unknown;
  await withHarness({ handlers: { "engine.mark_read": async ({ payload }) => { seen = payload; return { count: 1 }; } } }, async (h) => {
    const id = h.fake.enqueue("engine.mark_read", mark());
    await until(() => h.fake.calls.complete.length === 1);
    assert.deepEqual(seen, mark());
    assert.deepEqual(h.fake.calls.complete[0], { id, result: { count: 1 } });
    assert.equal(h.fake.calls.fail.length, 0);
  });
});

test("concurrency is bounded: never more jobs in flight than configured, and all jobs finish", async () => {
  let running = 0;
  let peak = 0;
  await withHarness({
    concurrency: 2,
    handlers: { "engine.mark_read": async () => { running++; peak = Math.max(peak, running); await wait(60); running--; return {}; } },
  }, async (h) => {
    for (let i = 0; i < 6; i++) h.fake.enqueue("engine.mark_read", mark(`eu${i}`));
    await until(() => h.fake.calls.complete.length === 6);
    assert.equal(peak, 2);
  });
});

test("long jobs are heartbeated until they finish", async () => {
  let beats = () => 0;
  // Heartbeat intervals shrink to milliseconds, so the test waits for beats rather than for a real lease to run down.
  const sleep = (ms: number, signal?: AbortSignal) => abortableSleep(Math.min(ms, 5), signal);
  await withHarness({ sleep, handlers: { "engine.mark_read": async () => { await until(() => beats() >= 3); return {}; } } }, async (h) => {
    beats = () => h.fake.calls.heartbeat.length;
    const id = h.fake.enqueue("engine.mark_read", mark());
    await until(() => h.fake.calls.complete.length === 1);
    assert.ok(h.fake.calls.heartbeat.length >= 3 && h.fake.calls.heartbeat.every((x) => x === id), `heartbeats: ${h.fake.calls.heartbeat.join(",")}`);
  });
});

test("when the lease is lost the handler is aborted and neither completion nor failure is reported", async () => {
  let aborted = false;
  const sleep = (ms: number, signal?: AbortSignal) => abortableSleep(Math.min(ms, 5), signal);
  await withHarness({
    sleep,
    handlers: {
      "engine.mark_read": async ({ signal }) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
        return { shouldNotBeReported: true };
      },
    },
  }, async (h) => {
    const id = h.fake.enqueue("engine.mark_read", mark());
    h.fake.loseLeaseOnHeartbeat.add(id);
    await until(() => aborted);
    await until(() => h.worker.inFlight === 0); // the handler has returned and the worker has settled the job
    assert.equal(h.fake.calls.complete.length, 0);
    assert.equal(h.fake.calls.fail.length, 0);
  });
});

test("failures are reported with the right retry decision and without secrets", async () => {
  await withHarness({
    handlers: {
      "engine.unsubscribe": async () => { throw new JobFailure("gone for good password=hunter2hunter2 https://user:pw@example.org/x?token=abc", false); },
      "engine.rename": async () => { throw new EngineError("network", "The engine could not be reached."); },
      "engine.sync": async () => { throw new Error("TypeError: secret stack token=abcdefabcdefabcdefabcdefabcdefabcdef"); },
    },
  }, async (h) => {
    h.fake.enqueue("engine.unsubscribe", { engineUserId: "eu1", streamId: "feed/1" });
    h.fake.enqueue("engine.rename", { engineUserId: "eu1", streamId: "feed/1", title: "t" });
    h.fake.enqueue("engine.sync", { engineUserId: "eu1" });
    await until(() => h.fake.calls.fail.length === 3);
    const unsub = h.fake.calls.fail.find((f) => f.error.startsWith("gone for good"))!;
    assert.equal(unsub.retryable, false);
    assert.ok(!unsub.error.includes("hunter2") && !unsub.error.includes("user:pw") && !unsub.error.includes("token=abc"), unsub.error);
    const net = h.fake.calls.fail.find((f) => f.error.includes("could not be reached"))!;
    assert.equal(net.retryable, true);
    const unexpected = h.fake.calls.fail.find((f) => f.error.includes("unexpected error"))!;
    assert.equal(unexpected.retryable, true);
    assert.ok(!unexpected.error.includes("abcdef"));
  });
});

test("a job kind without a handler or with a payload that breaks its contract fails permanently", async () => {
  await withHarness({ handlers: { "engine.mark_read": async () => ({}) }, kinds: ["engine.mark_read", "engine.sync"] }, async (h) => {
    h.fake.enqueue("engine.sync", { engineUserId: "eu1" }); // leased but has no handler
    h.fake.enqueue("engine.mark_read", { nonsense: true }); // payload violates the contract
    await until(() => h.fake.calls.fail.length === 2);
    assert.ok(h.fake.calls.fail.every((f) => f.retryable === false));
  });
});

test("lease errors back off with jitter, doubling up to a cap, and start over after a lease succeeds", async () => {
  const delays: number[] = [];
  const fake = new FakeInternalApi();
  fake.failLease = { status: 503, remaining: 5 };
  const srv = await fake.listen();
  const api = new InternalApi({ baseUrl: srv.url, token: { get: () => fake.token, invalidate() {} }, retryDelaysMs: [] });
  const worker = new Worker({
    api,
    handlers: { "engine.mark_read": async () => ({}) },
    log: quiet,
    concurrency: 1,
    pollIntervalMs: 10,
    maxBackoffMs: 80,
    drainTimeoutMs: 500,
    random: () => 0.5,
    sleep: async (ms) => {
      delays.push(ms);
      // The sixth sleep follows the first good lease: the engine goes down again for two more calls.
      if (delays.length === 6) fake.failLease = { status: 503, remaining: 2 };
      await wait(1);
    },
  });
  const loop = worker.run();
  try {
    await until(() => delays.length >= 9); // nine sleeps of the loop itself, before the drain adds its own
  } finally {
    await worker.drain();
    await loop;
    await srv.close();
  }
  // Half of the ceiling 10, 20, 40, 80, 80 (never below the poll interval, never above the cap), the poll interval after
  // a good lease, then the first ceilings again after the next two errors.
  assert.deepEqual(delays.slice(0, 9), [10, 10, 20, 40, 40, 10, 10, 10, 10]);
  assert.ok(delays.slice(9, -1).every((d) => d === 10), "the poll interval while leasing works (the last entry is the drain budget)");
});

test("drain lets a running job finish, reports it, and leases nothing further", async () => {
  await withHarness({ concurrency: 1, handlers: { "engine.mark_read": async () => { await wait(300); return { done: true }; } } }, async (h) => {
    h.fake.enqueue("engine.mark_read", mark("eu1"));
    await until(() => h.fake.leased.size === 1);
    h.fake.enqueue("engine.mark_read", mark("eu2")); // queued behind it; must not be leased after drain starts
    const leasesBefore = h.fake.calls.lease;
    await h.worker.drain();
    assert.equal(h.fake.calls.complete.length, 1);
    assert.deepEqual(h.fake.calls.complete[0]!.result, { done: true });
    assert.equal(h.fake.queued.length, 1, "the second job stays queued for the next worker");
    assert.ok(h.fake.calls.lease - leasesBefore <= 1);
  });
});

test("when the drain budget runs out the job is interrupted and released as retryable", async () => {
  let sawAbort = false;
  await withHarness({
    drainTimeoutMs: 150,
    handlers: {
      "engine.sync": async ({ signal }) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => { sawAbort = true; resolve(); }, { once: true }));
        throw new Error("interrupted");
      },
    },
  }, async (h) => {
    h.fake.enqueue("engine.sync", { engineUserId: "eu1" });
    await until(() => h.fake.leased.size === 1);
    const started = Date.now();
    await h.worker.drain();
    assert.ok(Date.now() - started >= 140);
    assert.equal(sawAbort, true);
    assert.equal(h.fake.calls.fail.length, 1);
    assert.equal(h.fake.calls.fail[0]!.retryable, true);
    assert.match(h.fake.calls.fail[0]!.error, /stopped before this job finished/);
    assert.equal(h.fake.calls.complete.length, 0);
  });
});

test("KeyedLock runs one task per key at a time and different keys in parallel", async () => {
  const lock = new KeyedLock();
  const order: string[] = [];
  const task = (name: string, ms: number) => async () => { order.push(`${name}:start`); await wait(ms); order.push(`${name}:end`); };
  await Promise.all([lock.run("a", task("a1", 50)), lock.run("a", task("a2", 10)), lock.run("b", task("b1", 10))]);
  assert.ok(order.indexOf("a1:end") < order.indexOf("a2:start"));
  assert.ok(order.indexOf("b1:start") < order.indexOf("a1:end"));
  await assert.rejects(lock.run("a", async () => { throw new Error("x"); }));
  await lock.run("a", async () => order.push("after-failure"));
  assert.equal(order.at(-1), "after-failure");
});

test("classify gives every failure a retry decision and a reason the product can put into words", () => {
  const cases: Array<{ error: unknown; reason: FailureReason; retryable?: boolean }> = [
    { error: new EngineError("auth", "The engine rejected the account's API credentials."), reason: "other", retryable: false },
    { error: new EngineError("rate_limited", "x"), reason: "rate_limited", retryable: true },
    ...(["unavailable", "network", "timeout", "exec"] as const).map((kind) => ({ error: new EngineError(kind, "x"), reason: "unavailable" as const, retryable: true })),
    { error: new EngineError("api_disabled", "x"), reason: "unavailable" },
    { error: new EngineError("rejected", "x", { reason: "not_found" }), reason: "not_found" }, // a reason the engine boundary found wins over the kind
    { error: new JobFailure("nope", false), reason: "other", retryable: false },
    { error: new JobFailure("x", false, "too_large"), reason: "too_large", retryable: false },
    // The 413 that used to end an account's sync is named and never retried.
    { error: new InternalApiError("protocol", "The product API answered with an unexpected status (413).", 413), reason: "too_large", retryable: false },
    { error: new TypeError("bug"), reason: "other", retryable: true },
  ];
  for (const { error, reason, retryable } of cases) {
    const outcome = classify(error);
    const label = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    assert.equal(outcome.reason, reason, label);
    if (retryable !== undefined) assert.equal(outcome.retryable, retryable, label);
  }
});

test("the reason is passed to the API with the failure", async () => {
  await withHarness({ handlers: { "engine.rename": async () => { throw new EngineError("rejected", "There is no feed at that address (HTTP 404).", { reason: "not_found" }); } } }, async (h) => {
    h.fake.enqueue("engine.rename", { engineUserId: "eu1", streamId: "feed/1", title: "t" });
    await until(() => h.fake.calls.fail.length === 1);
    assert.equal(h.fake.calls.fail[0]!.reason, "not_found");
    assert.equal(h.fake.calls.fail[0]!.retryable, false);
  });
});
