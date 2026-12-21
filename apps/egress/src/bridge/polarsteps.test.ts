import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeRoutePath, bridgeService, parseFeed } from "@purss/connectors";
import type { FetchFn, SafeFetchResult } from "@purss/connectors";
import { BridgeLog } from "./log.ts";
import { polarstepsBackend } from "./polarsteps.ts";
import { BridgeRouter } from "./router.ts";

const polarsteps = bridgeService("polarsteps")!;
const SECRET = "k".repeat(43);

function answer(url: string, status: number, body: string, headers: Record<string, string> = {}): SafeFetchResult {
  return { ok: true, response: { url, requestedUrl: url, redirects: [], status, headers: { "content-type": "application/json", ...headers }, mediaType: "application/json", contentType: "application/json", body: Buffer.from(body), bytes: body.length, truncated: false, remoteAddress: "13.32.0.1", fetchedAt: "2026-12-21T12:00:00.000Z" } } as SafeFetchResult;
}

/** A made-up traveller, shaped like the live answer. */
const PROFILE = JSON.stringify({
  username: "SailingSam",
  first_name: "Sam",
  last_name: "Sails",
  trips: [{ id: 24000001, slug: "around-the-islands", steps: [
    { id: 251000002, name: "Into the wind", start_time: "2026-03-17T09:30:00+00:00", location: { locality: "Lake Frederick", full_detail: "Virginia, USA" } },
    { id: 251000001, name: "Setting off", start_time: "2026-03-15T08:00:00+00:00" },
  ] }],
});

function harness(reply: (url: string, n: number) => SafeFetchResult) {
  const clock = { now: 0 };
  const asked: { url: string; at: number; opts: Parameters<FetchFn>[1] }[] = [];
  const fetch: FetchFn = async (url, opts) => {
    asked.push({ url, at: clock.now, opts });
    return reply(url, asked.length);
  };
  const backend = polarstepsBackend({ fetch, now: () => clock.now, sleep: async (ms) => { clock.now += ms; } });
  return { backend, asked, clock };
}

test("Polarsteps is asked for the traveller's public profile, with the web app's API version, without following redirects", async () => {
  const { backend, asked } = harness((url) => answer(url, 200, PROFILE));
  const r = await backend.fetch(polarsteps, "sailingsam");
  assert.ok("status" in r && r.status === 200);
  assert.equal(parseFeed(r.body).items[0]!.url, "https://www.polarsteps.com/SailingSam/24000001-around-the-islands/251000002");
  assert.equal(asked[0]!.url, "https://api.polarsteps.com/users/byusername/sailingsam");
  assert.deepEqual(asked[0]!.opts?.headers, { "Polarsteps-Api-Version": "69" });
  assert.equal(asked[0]!.opts?.maxRedirects, 0);
  assert.equal(asked[0]!.opts?.maxBytes, 8 * 1024 * 1024);
});

test("travellers are asked one at a time, a second apart; after a 429 nobody is asked for at least five minutes", async () => {
  const { backend, asked, clock } = harness((url, n) => (n === 3 ? answer(url, 429, "", { "retry-after": "10" }) : answer(url, 200, PROFILE)));
  await Promise.all(["a", "b", "c"].map((k) => backend.fetch(polarsteps, k)));
  assert.deepEqual(asked.map((a) => a.at), [0, 1000, 2000]);
  clock.now += 60_000;
  const waiting = await backend.fetch(polarsteps, "d");
  assert.ok("status" in waiting && waiting.status === 429);
  assert.equal(asked.length, 3, "nothing was asked during the wait");
  clock.now = 2000 + 5 * 60_000;
  await backend.fetch(polarsteps, "d");
  assert.equal(asked.length, 4);
});

test("through the router: steps keep their ids; an unknown traveller or an answer that isn't a profile is a failure, never an empty feed", async () => {
  const log = new BridgeLog({ now: () => 0 });
  const make = (reply: SafeFetchResult) => new BridgeRouter({ secret: SECRET, backends: [polarstepsBackend({ fetch: async () => reply, sleep: async () => {} })], log, now: () => 0 });
  const sig = bridgeRoutePath(SECRET, "polarsteps", "sailingsam").split("/").at(-1)!;
  assert.equal((await make(answer("x", 404, "<!doctype html>Not Found")).serve("polarsteps", "sailingsam", sig)).status, 503);
  assert.equal((await make(answer("x", 200, "<html>")).serve("polarsteps", "sailingsam", sig)).status, 503);
  const outcomes = (log.db.prepare("SELECT outcome FROM bridge_fetches ORDER BY id").all() as { outcome: string }[]).map((r) => r.outcome);
  assert.deepEqual(outcomes, ["http_404", "parse_error"]);
  const good = await make(answer("x", 200, PROFILE)).serve("polarsteps", "sailingsam", sig);
  assert.equal(good.status, 200);
  const feed = parseFeed(good.body);
  assert.equal(feed.title, "Sam Sails");
  assert.equal(feed.siteUrl, "https://www.polarsteps.com/sailingsam");
  assert.deepEqual(feed.items.map((i) => i.guid), ["polarsteps:step/251000002", "polarsteps:step/251000001"]);
});
