import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { makeOwner, makeSource, makeTestApp } from "../testing.ts";
import { call, signIn, startTestServer } from "../features-testing.ts";
import { publicRouter } from "../routes/public.ts";
import { extraRouters } from "../routes/index.ts";
import { addSeconds } from "../http.ts";
import { completeLeasedJob, failLeasedJob, leaseJobs } from "./jobs.ts";
import { completeIconCheck, failIconCheck, mailIcon, scheduleIconChecks } from "./icons.ts";
import { getSource, listSources } from "./sources.ts";
import { MAX_MAIL_ICON_BYTES } from "@purss/connectors";

const webp = (r: number) => sharp({ create: { width: 64, height: 64, channels: 4, background: { r, g: 10, b: 10, alpha: 1 } } }).webp().toBuffer();
const found = async (r = 200) => ({ found: true, data: (await webp(r)).toString("base64"), width: 64, from: "https://news.example/touch.png" });
const iconJobs = (app: ReturnType<typeof makeTestApp>["app"]) =>
  app.db.all<{ payload: string; status: string }>("SELECT payload, status FROM jobs WHERE kind = 'source.icon' ORDER BY created_at");

test("the sweep queues one check per due source, skips saved links, and redacts private feed links", (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const pub = makeSource(app, p, "Public", "feed/1");
  const priv = makeSource(app, p, "Private", "feed/2", { isPrivate: true });
  app.db.run("UPDATE sources SET site_url = 'https://private.example' WHERE id = ?", priv);
  const manual = makeSource(app, p, "Saved links", "feed/3", { kind: "manual" });
  const recent = makeSource(app, p, "Checked yesterday", "feed/4");
  app.db.run("UPDATE sources SET icon_checked_at = ? WHERE id = ?", addSeconds(-86_400), recent);

  scheduleIconChecks(app);
  scheduleIconChecks(app); // a second tick while the jobs wait adds nothing
  const payloads = iconJobs(app).map((j) => JSON.parse(j.payload));
  assert.deepEqual(payloads.map((j) => j.sourceId).sort(), [pub, priv].sort());
  assert.equal(payloads.find((j) => j.sourceId === priv).feedUrl, null, "a private feed link never enters a job");
  assert.equal(payloads.find((j) => j.sourceId === priv).siteUrl, "https://private.example");
  assert.ok(!payloads.some((j) => j.sourceId === manual));

  // A week later the checked source is due again and its finished job is re-armed.
  const [job] = leaseJobs(app, ["source.icon"], 1);
  completeLeasedJob(app, job!.id, job!.leaseId, {});
  const done = (job!.payload as { sourceId: string }).sourceId;
  app.db.run("UPDATE sources SET icon_checked_at = ? WHERE id = ?", addSeconds(-8 * 86_400), done);
  scheduleIconChecks(app);
  assert.equal(iconJobs(app).filter((j) => JSON.parse(j.payload).sourceId === done && j.status === "queued").length, 1);
});

test("a found icon is stored and shown; a later miss or failure keeps it; a new one replaces it", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const id = makeSource(app, p, "News", "feed/1");
  assert.equal(getSource(app, p, id).iconUrl, null);

  completeIconCheck(app, id, await found());
  const first = getSource(app, p, id).iconUrl;
  assert.match(first!, new RegExp(`^/api/sources/${id}/icon\\?v=[0-9a-f]{16}$`));
  assert.equal(listSources(app, p).find((s) => s.id === id)!.iconUrl, first);
  assert.ok(app.db.get<{ c: string }>("SELECT icon_checked_at AS c FROM sources WHERE id = ?", id)!.c);

  completeIconCheck(app, id, { found: false, reasons: ["http 403"] });
  failIconCheck(app, id);
  assert.equal(getSource(app, p, id).iconUrl, first, "a check that finds nothing keeps the icon");

  completeIconCheck(app, id, await found(20));
  const second = getSource(app, p, id).iconUrl;
  assert.notEqual(second, first, "a changed icon gets a new address, so browsers fetch it again");
});

test("bytes that are not a small WebP are never stored", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const id = makeSource(app, p, "News", "feed/1");
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
  const png = (await sharp({ create: { width: 8, height: 8, channels: 3, background: "#f00" } }).png().toBuffer()).toString("base64");
  for (const data of [svg, png, "", "!!notbase64!!", "A".repeat(200_000)]) completeIconCheck(app, id, { found: true, data, from: "https://x.example/i" });
  completeIconCheck(app, id, { found: true });
  completeIconCheck(app, id, "nonsense");
  assert.equal(getSource(app, p, id).iconUrl, null);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM source_icons")!.n, 0);
});

test("the icon route serves the owner's icon with caching and lockdown headers, and nobody else's", async (t) => {
  const { app, cleanup } = makeTestApp();
  const server = await startTestServer(app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
  t.after(async () => { await server.close(); cleanup(); });
  const owner = makeOwner(app);
  const other = makeOwner(app, { admin: false });
  const id = makeSource(app, owner, "News", "feed/1");
  completeIconCheck(app, id, await found());
  const url = getSource(app, owner, id).iconUrl!;

  const res = await fetch(server.base + url, { headers: { cookie: signIn(app, owner.accountId).cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/webp");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy")!, /sandbox/);
  assert.match(res.headers.get("cache-control")!, /^private, .*immutable/);
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal((await sharp(body).metadata()).format, "webp");

  const again = await fetch(server.base + url, { headers: { cookie: signIn(app, owner.accountId).cookie, "if-none-match": res.headers.get("etag")! } });
  assert.equal(again.status, 304);

  assert.equal((await call(app, server.base, "GET", url, signIn(app, other.accountId))).status, 404, "another account can't read it");
  assert.equal((await call(app, server.base, "GET", url, null)).status, 401, "signed out can't read it");
});

test("a found icon is stored, the job keeps no bytes, and a final failure still marks the check", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const a = makeSource(app, p, "A", "feed/1");
  const b = makeSource(app, p, "B", "feed/2");
  scheduleIconChecks(app);

  const jobs = leaseJobs(app, ["source.icon"], 2);
  const jobA = jobs.find((j) => (j.payload as { sourceId: string }).sourceId === a)!;
  const jobB = jobs.find((j) => (j.payload as { sourceId: string }).sourceId === b)!;
  assert.equal(completeLeasedJob(app, jobA.id, jobA.leaseId, await found()), true);
  assert.ok(getSource(app, p, a).iconUrl);
  assert.equal(app.db.get<{ result: string }>("SELECT result FROM jobs WHERE id = ?", jobA.id)!.result, JSON.stringify({ found: true }));

  // B's lookup crashes twice (maxAttempts 2): no icon, but it isn't retried every tick either.
  assert.equal(failLeasedJob(app, jobB.id, jobB.leaseId, { error: "boom", retryable: true }), true);
  app.db.run("UPDATE jobs SET run_after = ? WHERE id = ?", addSeconds(-1), jobB.id);
  const again = leaseJobs(app, ["source.icon"], 1)[0]!;
  assert.equal(failLeasedJob(app, again.id, again.leaseId, { error: "boom", retryable: true }), true);
  assert.ok(app.db.get<{ c: string | null }>("SELECT icon_checked_at AS c FROM sources WHERE id = ?", b)!.c);
  scheduleIconChecks(app);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'source.icon' AND status = 'queued'")!.n, 0);
});

// ---------- the PNG beside an icon, for emails

const pngOf = (r: number, side = 96) => sharp({ create: { width: side, height: side, channels: 4, background: { r, g: 10, b: 10, alpha: 1 } } }).png().toBuffer();
const withPng = async (r = 200, png: Buffer | string | undefined = undefined) => ({ ...(await found(r)), png: png === undefined ? (await pngOf(r)).toString("base64") : png instanceof Buffer ? png.toString("base64") : png });
const storedPng = (app: ReturnType<typeof makeTestApp>["app"], id: string) => app.db.get<{ png: Uint8Array | null }>("SELECT png FROM source_icons WHERE source_id = ?", id)!.png;

test("a PNG that comes with the icon is stored beside it, replaced by a new one and cleared when a changed icon has none", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const id = makeSource(app, p, "News", "feed/1");
  assert.equal(mailIcon(app, id, p.accountId), null, "no icon, no PNG");

  completeIconCheck(app, id, await withPng(200));
  assert.deepEqual(Buffer.from(mailIcon(app, id, p.accountId)!.bytes), await pngOf(200));
  const first = getSource(app, p, id).iconUrl;

  completeIconCheck(app, id, await withPng(20));
  assert.deepEqual(Buffer.from(mailIcon(app, id, p.accountId)!.bytes), await pngOf(20), "a changed icon takes its new PNG");
  assert.notEqual(getSource(app, p, id).iconUrl, first);

  completeIconCheck(app, id, await found(90));
  assert.equal(mailIcon(app, id, p.accountId), null, "a changed icon whose answer has no PNG doesn't keep the old picture's");
  assert.ok(getSource(app, p, id).iconUrl, "the icon itself is stored as today");
});

test("an icon whose WebP did not change keeps its PNG, however the next answer looks, and gets one it lacked", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const id = makeSource(app, p, "News", "feed/1");
  completeIconCheck(app, id, await found(200)); // stored before PNGs existed
  assert.equal(storedPng(app, id), null);
  const url = getSource(app, p, id).iconUrl;

  completeIconCheck(app, id, await withPng(200));
  assert.deepEqual(Buffer.from(mailIcon(app, id, p.accountId)!.bytes), await pngOf(200), "its next weekly check brings it");
  assert.equal(getSource(app, p, id).iconUrl, url, "the icon's address does not change for that");

  for (const answer of [await found(200), await withPng(200, "not a png"), { ...(await found(200)), png: 5 }, await withPng(200, await pngOf(1, 200)), { found: false }]) {
    completeIconCheck(app, id, answer);
    assert.deepEqual(Buffer.from(mailIcon(app, id, p.accountId)!.bytes), await pngOf(200), "the PNG it has stays");
  }
  assert.equal(getSource(app, p, id).iconUrl, url);
});

test("a PNG that is forged, over the size or pixel cap, or not a PNG is dropped and the icon is stored as before", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const good = await pngOf(30);
  const forged = Buffer.concat([good.subarray(0, 33), Buffer.alloc(200)]); // signature and header kept, the rest is not a PNG
  const flipped = Buffer.from(good); flipped.writeUInt8(flipped.readUInt8(20) ^ 0xff, 20); // IHDR content changed, its checksum not
  const bad: [string, unknown][] = [
    ["a WebP", (await webp(5)).toString("base64")],
    ["a forged header", forged.toString("base64")],
    ["a header that lies about its checksum", flipped.toString("base64")],
    ["more than 96 px", (await pngOf(5, 97)).toString("base64")],
    ["over the size cap", Buffer.concat([good.subarray(0, good.length - 12), Buffer.alloc(MAX_MAIL_ICON_BYTES), good.subarray(good.length - 12)]).toString("base64")],
    ["an enormous string", "A".repeat(2_000_000)],
    ["text that is not base64", "!!!"],
    ["empty", ""],
    ["a number", 7],
    ["an object", { x: 1 }],
    ["null", null],
  ];
  for (const [name, png] of bad) {
    const id = makeSource(app, p, name, `feed/${name}`);
    completeIconCheck(app, id, await withPng(100, png as string));
    assert.ok(getSource(app, p, id).iconUrl, `${name}: the icon is still stored`);
    assert.equal(storedPng(app, id), null, name);
    assert.equal(mailIcon(app, id, p.accountId), null);
  }
});

test("mailIcon gives the PNG only to the account that owns the source, and the icon route still serves only the WebP", async (t) => {
  const { app, cleanup } = makeTestApp();
  const server = await startTestServer(app, [publicRouter(), ...extraRouters.api()], extraRouters.pages());
  t.after(async () => { await server.close(); cleanup(); });
  const owner = makeOwner(app);
  const other = makeOwner(app, { admin: false });
  const id = makeSource(app, owner, "News", "feed/1");
  completeIconCheck(app, id, await withPng(200));

  assert.ok(mailIcon(app, id, owner.accountId));
  assert.equal(mailIcon(app, id, other.accountId), null, "another account's id gets nothing");
  assert.equal(mailIcon(app, "src_missing", owner.accountId), null);

  const res = await fetch(server.base + getSource(app, owner, id).iconUrl!, { headers: { cookie: signIn(app, owner.accountId).cookie } });
  assert.equal(res.headers.get("content-type"), "image/webp");
  assert.equal((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).format, "webp");
});

test("a finished icon job keeps neither the WebP nor the PNG", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const a = makeSource(app, p, "A", "feed/1");
  scheduleIconChecks(app);
  const job = leaseJobs(app, ["source.icon"], 1)[0]!;
  assert.equal(completeLeasedJob(app, job.id, job.leaseId, await withPng(200)), true);
  assert.equal(mailIcon(app, a, p.accountId) !== null, true);
  assert.equal(app.db.get<{ result: string }>("SELECT result FROM jobs WHERE id = ?", job.id)!.result, JSON.stringify({ found: true }), "the stored result holds neither WebP nor PNG");
});
