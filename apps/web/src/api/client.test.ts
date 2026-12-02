import test from "node:test";
import assert from "node:assert/strict";
import { api, configureClient, setCsrf } from "./client.ts";

const csrfRefused = () => new Response(JSON.stringify({ error: { code: "csrf", message: "Refresh the page." } }), { status: 403, headers: { "content-type": "application/json" } });

test("a request refused for a stale CSRF token refreshes it once and goes again with the new one", async (t) => {
  const sent: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("x-purss-csrf"));
    return sent.length === 1 ? csrfRefused() : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  });
  setCsrf("old");
  configureClient({ onSessionLost: () => {}, refreshCsrf: async () => "new" });
  assert.deepEqual(await api("/api/x", { method: "POST", body: {} }), { ok: true });
  assert.deepEqual(sent, ["old", "new"]);
});

test("a request whose time is up does not wait for the CSRF refresh, nor go again after it", { timeout: 5_000 }, async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls += 1; return csrfRefused(); });
  let finishRefresh!: (token: string) => void;
  configureClient({ onSessionLost: () => {}, refreshCsrf: () => new Promise<string>((resolve) => { finishRefresh = resolve; }) });
  const controller = new AbortController();
  const request = api("/api/x", { method: "POST", body: {}, signal: controller.signal });
  await new Promise((r) => setImmediate(r));
  controller.abort(new DOMException("Timed out", "TimeoutError"));
  await assert.rejects(request, (e: unknown) => e instanceof DOMException && e.name === "TimeoutError");
  finishRefresh("new");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, "not sent again after giving up");
});
