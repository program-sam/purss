import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../testing.ts";
import { call, PRIVATE_FEED_URL, seedLibrary, signIn, startTestServer } from "../features-testing.ts";
import type { TestSession } from "../features-testing.ts";
import { extraRouters } from "./index.ts";
import { countJsonValues, parseArchive, sha256Hex } from "../services/archive-format.ts";
import { MAX_IMPORT_VALUES, checkUploadApart, oneImportAtATime, purgeUploads, uploadFile } from "../services/portability.ts";
import { HttpError, SIGNED_OUT_PACE } from "../http.ts";
import { applySyncBatch } from "../services/sync.ts";
import { createBasket } from "../services/collections.ts";
import { keepItem } from "../services/state.ts";
import { diskOverride, usedBytes } from "../services/storage.ts";

async function boot(env: Record<string, string> = {}, opts: { allowanceBytes?: number | null } = {}) {
  const { app, cleanup } = makeTestApp(env);
  const owner = makeOwner(app, { admin: true, allowanceBytes: opts.allowanceBytes ?? null });
  const server = await startTestServer(app, extraRouters.api(), extraRouters.pages());
  const session = signIn(app, owner.accountId);
  const api = (method: string, path: string, body?: unknown, extra: { contentType?: string } = {}, s: TestSession | null = session) =>
    call(app, server.base, method, path, s, body === undefined && method !== "GET" ? {} : body, extra);
  return { app, owner, server, session, api, close: async () => { await server.close(); cleanup(); } };
}

test("export over HTTP streams a verifiable download with no secrets, and is audited", async (t) => {
  const b = await boot();
  t.after(b.close);
  seedLibrary(b.app, b.owner);
  const out = await b.api("GET", "/api/export");
  assert.equal(out.status, 200);
  assert.match(out.headers.get("content-type")!, /^application\/json/);
  assert.match(out.headers.get("content-disposition")!, /^attachment; filename="purss-export-\d{4}-\d{2}-\d{2}\.json"$/);
  assert.equal(out.headers.get("cache-control"), "no-store");
  const doc = parseArchive(JSON.parse(out.text));
  assert.equal(doc.items.length, 4);
  for (const leak of [PRIVATE_FEED_URL, "SUPERSECRETTOKEN123", "test-token", b.session.csrf, b.session.cookie.split("=")[1]!]) assert.ok(!out.text.includes(leak), `no ${leak.slice(0, 12)}…`);
  assert.equal(b.app.db.get("SELECT outcome FROM audit_events WHERE action = 'export'")!.outcome, "success");
  // The owner of one PURSS gets nothing of another's.
  const other = makeOwner(b.app, { admin: false });
  const otherDoc = JSON.parse((await b.api("GET", "/api/export", undefined, {}, signIn(b.app, other.accountId))).text);
  assert.deepEqual([otherDoc.items.length, otherDoc.sources.length, otherDoc.baskets.length], [0, 0, 0]);
});

test("import over HTTP: preview, apply, and a rejected over-limit apply", async (t) => {
  const a = await boot();
  const b = await boot();
  const small = await boot({}, { allowanceBytes: 300 });
  t.after(async () => { await a.close(); await b.close(); await small.close(); });
  seedLibrary(a.app, a.owner);
  const archive = (await a.api("GET", "/api/export")).text;

  // Nothing, garbage and the wrong kind of JSON are all plain 400s.
  assert.equal((await b.api("POST", "/api/import/preview")).status, 400);
  const garbage = await b.api("POST", "/api/import/preview", "{ not json", { contentType: "text/plain" });
  assert.equal(garbage.status, 400);
  assert.equal(garbage.json.error.code, "not_archive");
  assert.equal((await b.api("POST", "/api/import/preview", { hello: "world" })).json.error.code, "not_archive");

  // The archive can be sent as JSON or as plain text.
  const preview = await b.api("POST", "/api/import/preview", archive, { contentType: "text/plain" });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.fits, true);
  assert.equal(preview.json.counts.items, 4);
  assert.ok(Array.isArray(preview.json.conflicts) && preview.json.omitted.length > 0);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 0);
  const applied = await b.api("POST", "/api/import", { token: preview.json.token });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.created.items, 4);
  assert.equal(applied.json.following, 1);
  assert.equal(applied.json.reconnectRequired, 1);
  assert.equal((await b.api("POST", "/api/import", { token: preview.json.token })).json.error.code, "expired", "a token is used once");

  // Too big for the account: refused with the storage message, nothing written, the file stays staged.
  const tooBig = await small.api("POST", "/api/import/preview", archive, { contentType: "application/json" });
  assert.equal(tooBig.json.fits, false);
  const refused = await small.api("POST", "/api/import", { token: tooBig.json.token });
  assert.equal(refused.status, 507);
  assert.equal(refused.json.error.code, "allowance_full");
  assert.equal(small.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 0);
  assert.equal(small.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM import_stages")!.n, 1);
  assert.equal(usedBytes(small.app, small.owner.accountId), 0);
});

test("OPML over HTTP: download lists public sources only; upload is previewed, never sent to the engine", async (t) => {
  const b = await boot();
  t.after(b.close);
  seedLibrary(b.app, b.owner);
  const out = await b.api("GET", "/api/opml");
  assert.equal(out.status, 200);
  assert.match(out.headers.get("content-type")!, /^text\/x-opml/);
  assert.equal(out.headers.get("x-purss-left-out"), "1");
  assert.ok(out.text.includes('xmlUrl="https://example.org/feed/1.xml"') && !out.text.includes("Secret Garden") && !out.text.includes("SUPERSECRET"));

  const preview = await b.api("POST", "/api/opml/preview", out.text, { contentType: "text/x-opml" });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json.feeds.map((f: any) => [f.title, f.alreadyFollowing]), [["Sediment Letters", true]]);
  const asJson = await b.api("POST", "/api/opml/preview", { opml: '<opml><body><outline text="New" xmlUrl="https://new.example/rss"/></body></opml>' });
  assert.deepEqual(asJson.json.feeds.map((f: any) => [f.feedUrl, f.alreadyFollowing]), [["https://new.example/rss", false]]);
  assert.equal((await b.api("POST", "/api/opml/preview", "<html/>", { contentType: "text/xml" })).json.error.code, "not_opml");
  assert.equal((await b.api("POST", "/api/opml/preview")).status, 400);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'engine.subscribe'")!.n, 0);
});

test("reminders over HTTP: today's anniversary, hide, and the plain DTO shape", async (t) => {
  const b = await boot();
  t.after(b.close);
  makeSource(b.app, b.owner, "Sediment Letters", "feed/1");
  applySyncBatch(b.app, b.owner.engineUserId, batch([entry("feed/1", { title: "Four years ago today" })]));
  const id = b.app.db.get<{ id: string }>("SELECT id FROM items")!.id;
  const basket = createBasket(b.app, b.owner, { name: "Keepers", captureMode: "metadata" }).id;
  keepItem(b.app, b.owner, id, basket);
  const now = new Date();
  b.app.db.run("UPDATE basket_items SET kept_at = ?", new Date(Date.UTC(now.getUTCFullYear() - 4, now.getUTCMonth(), now.getUTCDate(), 12)).toISOString());

  const list = await b.api("GET", "/api/reminders");
  assert.equal(list.status, 200);
  assert.deepEqual(Object.keys(list.json[0]).sort(), ["basketName", "captureLabel", "id", "itemId", "keptAt", "sourceTitle", "title"]);
  assert.equal(list.json[0].title, "Four years ago today");
  assert.equal((await b.api("POST", `/api/reminders/${list.json[0].id}`, { action: "explode" })).status, 400);
  assert.equal((await b.api("POST", "/api/reminders/rem_nope", { action: "hide" })).status, 404);
  assert.equal((await b.api("POST", `/api/reminders/${list.json[0].id}`, { action: "hide" })).status, 200);
  assert.deepEqual((await b.api("GET", "/api/reminders")).json, []);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM reminders")!.n, 1);
});

test("reconciliation routes: literal path is not read as an id, and unknown entries are 404", async (t) => {
  const b = await boot();
  t.after(b.close);
  assert.deepEqual((await b.api("GET", "/api/reconcile")).json, { entries: [], total: 0, suggestedMatches: 0 });
  assert.deepEqual((await b.api("POST", "/api/reconcile/accept-suggested", {})).json, { matched: 0, skipped: 0, remaining: 0 });
  assert.equal((await b.api("POST", "/api/reconcile/rec_nope", { action: "dismiss" })).status, 404);
  assert.equal((await b.api("POST", "/api/reconcile/rec_nope", { action: "merge" })).status, 400);
});

type Upload = { answer: Promise<{ status: number; body: string }>; write: (chunk: Buffer | string) => void; end: (chunk?: Buffer) => void; finish: () => void };
/** Starts a request announcing `length` bytes and sends only the first few; `answer` resolves with the reply, if one comes. */
function partialUpload(base: string, path: string, headers: Record<string, string>, length: number): Upload {
  const req = request(base + path, { method: "POST", headers: { ...headers, "content-type": "application/json", "content-length": String(length) } });
  const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on("response", (res) => { let body = ""; res.on("data", (d) => (body += d)); res.on("end", () => resolve({ status: res.statusCode!, body })); });
    req.on("error", reject);
  });
  req.write("{\"a\":\"");
  return { answer, write: (chunk) => { req.write(chunk); }, end: (chunk) => { req.end(chunk); }, finish: () => req.destroy() };
}
/** A generous bound that only reports a hang. */
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms).unref())]);
/** Waits until a condition holds (checked every 10 ms), so a test waits for what it needs instead of a fixed time; reports a hang after `ms`. */
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
type Booted = Awaited<ReturnType<typeof boot>>;
/** The uploads being received, as the half-written files in the staging folder. */
const partsReceiving = (b: Booted): number => {
  try { return readdirSync(path.join(b.app.config.dataDir, "staging")).filter((f) => f.endsWith(".part")).length; } catch { return 0; }
};
const keptUploads = (b: Booted): string[] => readdirSync(path.join(b.app.config.dataDir, "staging")).filter((f) => f.startsWith("upload-") || f.startsWith("import-"));
const asUpload = (b: Booted, s: TestSession) => ({ origin: b.app.config.publicOrigin, cookie: s.cookie, "x-purss-csrf": s.csrf });

test("an import upload is refused before it's read unless someone is signed in, and is one at a time per account", async (t) => {
  const b = await boot();
  t.after(b.close);
  const origin = { origin: b.app.config.publicOrigin };
  // Signed out: answered at once, though 100 MB were announced and almost nothing was sent.
  const anon = partialUpload(b.server.base, "/api/import/preview", origin, 100 * 1024 * 1024);
  const refused = await within(anon.answer, 10_000);
  anon.finish();
  assert.equal(refused.status, 401);
  assert.equal(JSON.parse(refused.body).error.code, "signed_out");

  // Signed in: while one upload is arriving, the same account can't start a second; another account isn't held up.
  const slow = partialUpload(b.server.base, "/api/import/preview", asUpload(b, b.session), 50 * 1024 * 1024);
  await until("the first upload to hold the account's turn", async () => (await b.api("POST", "/api/import/preview", "{}", { contentType: "application/json" })).status === 429);
  const second = await b.api("POST", "/api/import/preview", "{}", { contentType: "application/json" });
  assert.equal(second.json.error.code, "busy");
  const other = signIn(b.app, makeOwner(b.app, { admin: false }).accountId);
  assert.equal((await b.api("POST", "/api/import/preview", { hello: "world" }, {}, other)).json.error.code, "not_archive", "another account uploads meanwhile");
  slow.finish();
  await slow.answer.catch(() => undefined);
  await until("the account to be free again", async () => (await b.api("POST", "/api/import/preview", { hello: "world" })).json.error.code === "not_archive");
  await until("the half-written upload to be removed", () => partsReceiving(b) === 0);
});

test("an upload too big to check is refused by the worker checking it, and the API carries on", async (t) => {
  const b = await boot();
  t.after(b.close);
  seedLibrary(b.app, b.owner);
  const doc = JSON.parse((await b.api("GET", "/api/export")).text);
  doc.preferences = { junk: Array.from({ length: 1_500_000 }, (_, i) => ({ i })) }; // several times what a 32 MB heap holds: not near the edge, where a CI runner sometimes fit it in
  doc.manifest.sections.preferences = { count: 1, sha256: sha256Hex(JSON.stringify(doc.preferences)) };
  const file = path.join(b.app.config.dataDir, "big-upload.json");
  writeFileSync(file, JSON.stringify(doc));
  // The check's own heap holds even under the API's larger --max-old-space-size (which a worker thread's limit doesn't).
  const small = path.join(b.app.config.dataDir, "small-upload.json");
  writeFileSync(small, (await b.api("GET", "/api/export")).text);
  assert.ok((await checkUploadApart(b.app, b.owner, small, 32)).check.counts, "a 32 MB check starts and checks an ordinary export");
  await assert.rejects(checkUploadApart(b.app, b.owner, file, 32), (e: unknown) => e instanceof HttpError && e.status === 413 && e.code === "import_too_large");
  const stop = new AbortController();
  const stopped = checkUploadApart(b.app, b.owner, file, undefined, stop.signal);
  stop.abort();
  await assert.rejects(stopped, (e: unknown) => e instanceof HttpError && e.code === "upload_aborted", "the person going away stops the check");
  const fine = await checkUploadApart(b.app, b.owner, file);
  assert.ok(fine.check.counts && /^[0-9a-f]{64}$/.test(fine.sha256), "with room to spare the same file checks out");
  assert.equal((await b.api("GET", "/api/export")).status, 200, "the API is unaffected");
});


test("an export holding more values than this server parses at once is refused before parsing", async (t) => {
  const b = await boot();
  t.after(b.close);
  const many = `[${"0,".repeat(MAX_IMPORT_VALUES)}0]`;
  const r = await b.api("POST", "/api/import/preview", many, { contentType: "application/json" });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, "import_too_large");
  assert.equal(countJsonValues('{"a":[1,2,{"b":"x,{[\\"]"}],"c":"\\\\"}'), 7, "commas and brackets inside strings, escaped quotes included, don't count");
  const deep = await b.api("POST", "/api/import/preview", `${"[".repeat(100_000)}${"]".repeat(100_000)}`, { contentType: "application/json" });
  assert.equal(deep.json.error.code, "import_too_large", "few values nested very deep are refused unparsed too");
});

test("an upload the server can't write is answered, not a crash", { skip: process.getuid?.() === 0 && "root can write to a folder it has made read-only" }, async (t) => {
  const b = await boot();
  const staging = path.join(b.app.config.dataDir, "staging");
  t.after(async () => { chmodSync(staging, 0o700); await b.close(); });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  chmodSync(staging, 0o500);
  const r = await b.api("POST", "/api/import/preview", { hello: "world" });
  assert.equal(r.status, 500);
  assert.equal(r.json.error.code, "upload_not_stored");
  chmodSync(staging, 0o700);
  assert.equal((await b.api("POST", "/api/import/preview", { hello: "world" })).json.error.code, "not_archive", "and the API carries on");
});

test("uploads left half-written by a stop are removed when the API starts", async (t) => {
  const b = await boot();
  t.after(b.close);
  const left = uploadFile(b.app);
  writeFileSync(left, "half");
  purgeUploads(b.app, 3600_000);
  assert.ok(readdirSync(path.dirname(left)).includes(path.basename(left)), "a recent one may still be arriving");
  purgeUploads(b.app, 0);
  assert.ok(!readdirSync(path.dirname(left)).includes(path.basename(left)), "at start-up, none is");
});

test("the full export and the kept-links list share one allowance of a few an hour", async (t) => {
  const b = await boot();
  t.after(b.close);
  for (let i = 0; i < 6; i++) assert.equal((await b.api("GET", i % 2 ? "/api/export" : "/api/export/kept-links?format=md")).status, 200);
  assert.equal((await b.api("GET", "/api/export/kept-links")).status, 429);
  assert.equal((await b.api("GET", "/api/export")).status, 429);
});

test("the disk's reserve holds for uploads: refused before reading, shared between uploads arriving together, rechecked while one arrives, once it has, and before it is kept", async (t) => {
  const a = await boot();
  const b = await boot();
  t.after(async () => {
    Object.defineProperty(diskOverride, "freeBytes", { value: null, writable: true, enumerable: true, configurable: true });
    await a.close();
    await b.close();
  });
  const reserve = a.app.config.diskReserveBytes;
  const other = signIn(a.app, makeOwner(a.app, { admin: false }).accountId);
  const MB = 1024 * 1024;
  seedLibrary(a.app, a.owner);
  const exported = (await a.api("GET", "/api/export")).text;

  // Not enough room for what is announced: nothing is stored, and with room the same upload is read.
  diskOverride.freeBytes = reserve + 1000;
  const tight = await a.api("POST", "/api/import/preview", "x".repeat(5000), { contentType: "application/json" });
  assert.deepEqual([tight.status, tight.json.error.code], [507, "disk_reserve"]);
  diskOverride.freeBytes = reserve + 10 * MB;
  assert.equal((await a.api("POST", "/api/import/preview", { hello: "world" })).json.error.code, "not_archive", "with room, it's read");

  // Uploads arriving together each set aside their room, so together they can't eat into the reserve.
  diskOverride.freeBytes = reserve + Math.floor(10 * MB * 1.5);
  const first = partialUpload(a.server.base, "/api/import/preview", asUpload(a, a.session), 10 * MB);
  await until("the first upload to set its room aside", () => partsReceiving(a) === 1);
  const secondUpload = partialUpload(a.server.base, "/api/import/preview", asUpload(a, other), 10 * MB);
  const second = await within(secondUpload.answer, 10_000);
  secondUpload.finish();
  first.finish();
  await first.answer.catch(() => undefined);
  assert.deepEqual([second.status, JSON.parse(second.body).error.code], [507, "disk_reserve"], "the second is refused, before reading, while the first holds its room");
  await until("the room to be given back", async () => (await call(a.app, a.server.base, "POST", "/api/import/preview", other, { hello: "world" })).json.error.code === "not_archive");

  // Other content takes the room an upload set aside while it arrives: it is stopped (the room is rechecked every 8 MB).
  await until("the earlier uploads to be removed", () => partsReceiving(a) === 0);
  diskOverride.freeBytes = reserve + 40 * MB;
  const growing = partialUpload(a.server.base, "/api/import/preview", asUpload(a, a.session), 20 * MB);
  await until("the upload to set its room aside", () => partsReceiving(a) === 1);
  growing.write(Buffer.alloc(1 * MB, 32));
  diskOverride.freeBytes = reserve + 1 * MB; // something else filled the disk meanwhile
  growing.write(Buffer.alloc(9 * MB, 32));
  const stopped = await within(growing.answer, 10_000);
  growing.finish();
  assert.deepEqual([stopped.status, JSON.parse(stopped.body).error.code], [507, "disk_reserve"]);

  // A small upload is checked again once it has arrived.
  await until("the stopped upload to be removed", () => partsReceiving(a) === 0);
  diskOverride.freeBytes = reserve + 4 * MB;
  const small = partialUpload(a.server.base, "/api/import/preview", { ...asUpload(a, a.session) }, 2 * MB);
  await until("the upload to set its room aside", () => partsReceiving(a) === 1);
  diskOverride.freeBytes = reserve - 1;
  small.write(Buffer.alloc(2 * MB - 6, 32));
  small.end();
  const arrived = await within(small.answer, 10_000);
  assert.equal(arrived.status, 507);
  await until("the upload to be removed", () => partsReceiving(a) === 0);
  assert.deepEqual(keptUploads(a), [], "nothing kept");

  // An upload waiting for its turn is checked against the reserve again just before it is kept.
  let asked = 0;
  let free = reserve + 50 * MB;
  Object.defineProperty(diskOverride, "freeBytes", { configurable: true, enumerable: true, get: () => { asked++; return free; }, set: (v: number) => { free = v; } });
  let release!: () => void;
  void oneImportAtATime(() => new Promise<void>((r) => { release = r; }));
  const previewing = b.api("POST", "/api/import/preview", exported, { contentType: "application/json" });
  await until("the upload to arrive and be checked against the reserve once more", () => asked >= 2);
  diskOverride.freeBytes = reserve - 1;
  release();
  const waited = await previewing;
  assert.equal(waited.status, 507);
  assert.deepEqual(keptUploads(b), [], "nothing kept");
});

test("a body that stops arriving is answered 408, not just cut off", async (t) => {
  const b = await boot();
  t.after(b.close);
  // The pause a signed-out body is allowed is shortened for the test, and given back after it.
  const allowed = SIGNED_OUT_PACE.stallMs;
  SIGNED_OUT_PACE.stallMs = 150;
  t.after(() => { SIGNED_OUT_PACE.stallMs = allowed; });
  const stalled = partialUpload(b.server.base, "/p/some-page/report", { origin: b.app.config.publicOrigin }, 1000);
  const answer = await within(stalled.answer, 10_000);
  stalled.finish();
  assert.equal(answer.status, 408);
  assert.equal(JSON.parse(answer.body).error.code, "upload_stalled");
});

test("an import waiting its turn checks the session again when the turn comes: signed out meanwhile, nothing is imported", async (t) => {
  const a = await boot();
  const b = await boot();
  t.after(async () => { await a.close(); await b.close(); });
  seedLibrary(a.app, a.owner);
  const preview = await b.api("POST", "/api/import/preview", (await a.api("GET", "/api/export")).text, { contentType: "application/json" });
  assert.equal(preview.status, 200, preview.text);
  let release!: () => void;
  void oneImportAtATime(() => new Promise<void>((r) => { release = r; }));
  const applying = b.api("POST", "/api/import", { token: preview.json.token });
  await new Promise((r) => setTimeout(r, 100));
  b.app.db.run("DELETE FROM sessions");
  release();
  assert.equal((await applying).status, 401);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items")!.n, 0, "nothing was imported");
});

test("a check that can't start, or can't open the database, is answered as a failure and frees the turn", async (t) => {
  const b = await boot();
  t.after(b.close);
  const file = path.join(b.app.config.dataDir, "export.json");
  writeFileSync(file, (await b.api("GET", "/api/export")).text);
  const exec = t.mock.property(process, "execPath", "/nonexistent/node");
  let failed: unknown;
  try { failed = await within(checkUploadApart(b.app, b.owner, file).then(() => null, (e: unknown) => e), 10_000); } finally { exec.mock.restore(); }
  assert.ok(failed instanceof HttpError && failed.status === 500, `no process: a failure, not a hang (${String(failed)})`);
  assert.equal(await within(oneImportAtATime(() => "next"), 10_000), "next", "and the next import gets its turn");
  const broken = { ...b.app, config: { ...b.app.config, dbFile: path.join(b.app.config.dataDir, "no-such-dir", "product.db") } };
  const unopened = await checkUploadApart(broken, b.owner, file).then(() => null, (e: unknown) => e);
  assert.ok(unopened instanceof HttpError && unopened.status === 500 && unopened.code === "internal", "a database it can't open isn't called too large");
});
