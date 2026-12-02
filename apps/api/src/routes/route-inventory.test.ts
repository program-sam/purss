import test from "node:test";
import assert from "node:assert/strict";
import { newId } from "@purss/domain";
import { makeOwner, makeTestApp } from "../testing.ts";
import type { App, Principal } from "../app.ts";
import type { Ctx } from "../app.ts";
import type { Router } from "../http.ts";
import { nowIso } from "../http.ts";
import { call, publicationRow, seedLibrary, signIn, startTestServer } from "../features-testing.ts";
import type { Library, TestSession } from "../features-testing.ts";
import { createDeviceToken } from "../connect/devices.ts";
import { createCollection } from "../services/collections.ts";
import { putAnnotation } from "../services/annotations.ts";
import { sha256 } from "../secrets.ts";
import { extraRouters } from "./index.ts";
import { publicRouter } from "./public.ts";

/*
 * Every route the API mounts is held to the same rules, generated from the router itself so a new route can't be left out:
 * signed out it answers 401 (unless it is on the public list below), a signed-in browser without the CSRF token or from
 * another origin is refused on every mutating route, an ordinary account is refused every administrator route, and an
 * account that names another account's resource in any route's path gets a refusal and changes nothing of it. A route
 * this test doesn't know how to call fails it, so whoever adds one decides here.
 */

const routers = (): Router<Ctx>[] => [publicRouter(), ...extraRouters.api()];
type RouteKey = { method: string; pattern: string };
const allRoutes = (): RouteKey[] => routers().flatMap((r) => r.routes()).filter((r) => r.pattern.startsWith("/api/"));
const label = (r: RouteKey) => `${r.method} ${r.pattern}`;
const isMutation = (r: RouteKey) => r.method !== "GET" && r.method !== "HEAD";

/** Routes that answer someone who isn't signed in on purpose: signing in and up, the apps' first contact, the pages for someone whose account is being deleted. */
const PUBLIC = new Set([
  "GET /api/session", "POST /api/setup/claim", "POST /api/invites/accept", "POST /api/signup/start", "POST /api/signup/check", "POST /api/signup",
  "POST /api/auth/passkey/login/options", "POST /api/auth/passkey/login/verify", "POST /api/auth/password", "POST /api/auth/logout",
  "GET /api/auth/oidc/:provider/start", "GET /api/auth/oidc/:provider/callback",
  // The link in an email: its token is the credential, signed in or not (routes/sends.ts).
  "POST /api/sends/preview",
  "GET /api/auth/deletion", "POST /api/auth/deletion/cancel", "DELETE /api/auth/deletion",
  "GET /api/connect/info", "POST /api/connect/token", "POST /api/connect/signin", "POST /api/connect/passkey/options", "POST /api/connect/keep-account", "POST /api/connect/signup",
  "POST /api/email/verify", "POST /api/password-reset", "POST /api/password-reset/confirm",
  "GET /api/app/bundle", "GET /api/app/bundle/:file",
]);

/** Public routes an app calls before it has any session: connect/gate.ts answers them without reading cookies, so there is no session to protect with a CSRF token. */
const NO_SESSION_READ = new Set([
  "POST /api/connect/token", "POST /api/connect/signin", "POST /api/connect/passkey/options", "POST /api/connect/signup", "POST /api/connect/keep-account",
  "POST /api/signup/start", "POST /api/password-reset", "POST /api/password-reset/confirm", "POST /api/email/verify", "POST /api/push/pending",
]);

/**
 * A valid request for the routes whose path takes a choice rather than an id, or whose input is checked before the lookup, so an
 * account naming another's resource gets past the validation to the lookup. `params` fill the path parameters that aren't
 * resource ids; `query` goes after the path. Signed-out requests never use these: they are bare, and still answer 401.
 */
type Sample = { params?: Record<string, string>; query?: string; body?: unknown };
const SAMPLES: Record<string, Sample> = {
  "POST /api/reminders/:id": { body: { action: "hide" } },
  "POST /api/sources/:id/reconnect": { body: { token: "not-a-staged-import" } },
  "POST /api/publications/:id/publish": { body: { confirmToken: "not-a-token" } },
  "PUT /api/publications/:id/items/:itemId/note": { body: { note: "a note" } },
  "POST /api/reconcile/:id": { body: { action: "dismiss" } },
  "GET /api/sends/targets/:kind/:id": { params: { kind: "item" } },
  "PATCH /api/items/:id/state": { body: { workflow: "toread", expectedRevision: 0 } },
  "PATCH /api/items/:id/title": { body: { title: "Renamed by someone else" } },
  "POST /api/sources/:id/privacy": { body: { private: true } },
  "POST /api/baskets/:id/delete": { body: { confirmToken: "not-a-token" } },
  "PUT /api/items/:id/playback": { body: { positionSeconds: 3 } },
  "PUT /api/items/:id/annotations/:annotationId": { body: { kind: "note", body: "hijacked", updatedAt: "2099-01-01T00:00:00.000Z" } },
  "DELETE /api/items/:id/annotations/:annotationId": { body: { updatedAt: "2099-01-01T00:00:00.000Z" } },
  "PUT /api/items/:id/reminder": { body: { remindOn: "2030-01-01" } },
  "PUT /api/sources/:id/ai-filter": { body: { keep: "tides and sediment" } },
  "POST /api/sources/:id/ai-filter/preview": { body: { keep: "tides and sediment" } },
  "PUT /api/sources/:id/basic-filter": { body: { keep: [{ field: "text", value: "tide" }] } },
  "POST /api/sources/:id/basic-filter/preview": { body: { keep: [{ field: "text", value: "tide" }] } },
  "PUT /api/collections/:id/ai-filter": { body: { keep: "tides and sediment" } },
  "POST /api/collections/:id/ai-filter/preview": { body: { keep: "tides and sediment" } },
  "PUT /api/collections/:id/basic-filter": { body: { keep: [{ field: "text", value: "tide" }] } },
  "POST /api/collections/:id/basic-filter/preview": { body: { keep: [{ field: "text", value: "tide" }] } },
  "POST /api/sends/cards/:id/keep": { body: { basketId: "bsk_x" } },
  "POST /api/sends/cards/:id/report": { body: { reason: "spam" } },
  "GET /api/publications/for/:kind/:id": { params: { kind: "basket" } },
  "PUT /api/publications/for/:kind/:id": { params: { kind: "basket" }, body: { curatorName: "Mara" } },
};

type World = {
  app: App;
  a: Principal & { engineUserId: string };
  b: Principal & { engineUserId: string };
  sessionA: TestSession;
  sessionB: TestSession;
  lib: Library;
  /** What each kind of path parameter names, as account A's: keyed by the segment before it. */
  ids: Record<string, string>;
  /** The routes' own parameters that name no resource of anyone's. */
  other: Set<string>;
};

/** Two ordinary accounts; A has a library and one of everything a route's path can name. */
function world(app: App): World {
  const a = makeOwner(app, { admin: false });
  const b = makeOwner(app, { admin: false });
  const sessionA = signIn(app, a.accountId);
  const sessionB = signIn(app, b.accountId);
  const lib = seedLibrary(app, a);
  const itemId = lib.itemIds[1]!;
  const collection = createCollection(app, a, { name: "Letters", emoji: null, sourceIds: [lib.publicSource], query: null, view: "list", mode: "sources" } as unknown as Parameters<typeof createCollection>[2]);
  const publication = publicationRow(app, a, "basket", lib.baskets.reading);
  const at = nowIso();
  const put = (table: string, row: Record<string, string | number | null>) => {
    const cols = Object.keys(row);
    app.db.run(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(row));
    return String(row.id);
  };
  const annotation = newId("ann");
  putAnnotation(app, a, itemId, annotation, { kind: "note", body: "a private note", updatedAt: at });
  const otherSession = signIn(app, a.accountId);
  const ids = {
    items: itemId,
    sources: lib.publicSource,
    collections: collection.id,
    baskets: lib.baskets.reading,
    annotations: annotation,
    publications: publication,
    images: put("item_images", { id: newId("img"), item_id: itemId, account_id: a.accountId, url: "https://example.org/a.png", role: "inline", content_type: "image/png", bytes: 4, sha256: "x", data: Buffer.from("png!") as unknown as string, created_at: at }),
    reminders: put("reminders", { id: newId("rem"), account_id: a.accountId, item_id: itemId, basket_id: lib.baskets.reading, kept_at: at, for_date: "2026-01-01", created_at: at }),
    reconcile: put("reconciliation_queue", { id: newId("rec"), account_id: a.accountId, engine_user_id: a.engineUserId, entry: "{}", created_at: at }),
    imports: put("opml_imports", { id: newId("opi"), account_id: a.accountId, file_name: "a.opml", destination: "none", created_at: at }),
    devices: createDeviceToken(app, a.accountId, "mobile", "Phone").device.id,
    methods: put("sign_in_methods", { id: newId("sim"), account_id: a.accountId, kind: "passkey", label: "Laptop", credential_id: "cred-a", public_key: Buffer.from([1]) as unknown as string, counter: 0, created_at: at }),
    sessions: sha256(decodeURIComponent(otherSession.cookie.split("=")[1]!)),
    tokens: put("assistant_tokens", { id: newId("ast"), account_id: a.accountId, name: "Assistant", access: "read", token_hash: "h-a", created_at: at }),
    grants: put("oauth_grants", { id: newId("grt"), account_id: a.accountId, client_id: "c", client_name: "C", redirect_uri: "https://c.example/cb", access: "read", resource: "https://r.example/mcp", code_hash: "ch-a", refresh_hash: "rh-a", refresh_generation: 0, refresh_key_id: "k", created_at: at, last_used_at: at, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    cards: put("received_cards", { id: newId("rcd"), account_id: a.accountId, kind: "item", snapshot: "{}", created_at: at, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    people: put("send_people", { id: newId("spe"), account_id: a.accountId, address: "ben@example.org", last_sent_at: at }),
    blocks: put("send_blocks", { id: newId("sbk"), account_id: a.accountId, sender_account_id: a.accountId, sender_name: "Ben", sender_address: "ben@example.org", created_at: at }),
    number: String(app.db.get<{ number: number }>("SELECT number FROM items WHERE id = ?", itemId)!.number),
  };
  return { app, a, b, sessionA, sessionB, lib, ids, other: new Set(["provider", "file", "digest", "category", "accountId"]) };
}

/** Which of the world's ids a parameter of a path names: the one before it in the path, unless a route says otherwise. */
const PARAM_RESOURCE: Record<string, string> = {
  "GET /api/publications/for/:kind/:id:id": "baskets", "PUT /api/publications/for/:kind/:id:id": "baskets",
  "GET /api/sends/targets/:kind/:id:id": "items",
  "POST /api/reconcile/:id:id": "reconcile", "POST /api/reminders/:id:id": "reminders",
  "GET /api/stats/sources/:id:id": "sources", "GET /api/stats/collections/:id:id": "collections",
};

/** The segment of the pattern before a parameter, as the kind of resource it names. */
function resourceOf(route: RouteKey, param: string, position: number, segments: string[]): string {
  return PARAM_RESOURCE[`${label(route)}:${param}`] ?? segments[position - 1]!;
}

/** The path of a route with its parameters filled in by `value`; an unknown kind of resource is a failure naming the route. */
function pathFor(route: RouteKey, value: (resource: string, param: string) => string | undefined): string {
  const segments = route.pattern.split("/").slice(1);
  return "/" + segments.map((s, i) => {
    if (!s.startsWith(":")) return s;
    const param = s.slice(1);
    const resource = resourceOf(route, param, i, segments);
    const v = SAMPLES[label(route)]?.params?.[param] ?? value(resource, param);
    assert.ok(v !== undefined, `${label(route)}: add what the parameter :${param} names (a ${resource}) to world() or PARAM_RESOURCE in route-inventory.test.ts`);
    return encodeURIComponent(v);
  }).join("/");
}

async function request(w: World, server: { base: string }, route: RouteKey, path: string, session: TestSession | null, extra: { headers?: Record<string, string>; body?: unknown } = {}) {
  const sample = SAMPLES[label(route)];
  const body = isMutation(route) ? extra.body ?? sample?.body ?? {} : undefined;
  return call(w.app, server.base, route.method, path + (sample?.query ?? ""), session, body, { headers: { "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 250) + 1}`, ...extra.headers } });
}

async function boot() {
  const { app, cleanup } = makeTestApp({ PURSS_TRUST_PROXY: "1", PURSS_MODE: "hosted", PURSS_DISK_RESERVE_BYTES: "0" });
  const w = world(app);
  const server = await startTestServer(app, routers(), extraRouters.pages());
  return { w, server, close: async () => { await server.close(); cleanup(); } };
}

/** A route's path with every parameter given a stand-in that names nothing, whatever the route's sample says. */
const blankPath = (route: RouteKey) => "/" + route.pattern.split("/").slice(1).map((s) => (s.startsWith(":") ? "x_unknown" : s)).join("/");

/** Nonsense for the parameters the list and link routes read, so a route that checks its query before who is asking answers 400 to it. */
const MALFORMED_QUERY = "?limit=-1&sort=!&mix=1&url=";

/**
 * What a route is sent from no session, with a path that names nothing: first nothing (an empty body, no query), then input no
 * route accepts (an array for a body, nonsense for the query). A route that reads its input before it asks who is asking
 * answers 400 to one of them; some answer to the first, some only to the second.
 */
const signedOutRequests = (w: World, server: { base: string }, route: RouteKey) => {
  const headers = { "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 250) + 1}` };
  const path = blankPath(route);
  const send = (suffix: string, body?: unknown) => call(w.app, server.base, route.method, path + suffix, null, body, { headers });
  return isMutation(route) ? [send("", {}), send("", [])] : [send(""), send(MALFORMED_QUERY)];
};

test("the public list names only routes that exist, and the router mounts no route twice", () => {
  const keys = allRoutes().map(label);
  assert.equal(new Set(keys).size, keys.length, "a route registered twice answers only the first");
  for (const name of [...PUBLIC, ...NO_SESSION_READ, ...Object.keys(SAMPLES)]) assert.ok(keys.includes(name), `${name} is listed here but is no route`);
});

test("signed out, every route that is not on the public list answers 401", async (t) => {
  const b = await boot();
  t.after(b.close);
  const answered: string[] = [];
  for (const route of allRoutes()) {
    if (PUBLIC.has(label(route))) continue;
    for (const reply of await Promise.all(signedOutRequests(b.w, b.server, route))) {
      if (reply.status !== 401) answered.push(`${label(route)} -> ${reply.status} ${reply.json?.error?.code ?? ""}`);
    }
  }
  assert.deepEqual(answered, [], "answers someone who isn't signed in (list it as public, or have it check who is asking before anything else)");
});

test("every mutating route refuses a signed-in browser that sends no CSRF token or comes from another origin", async (t) => {
  const b = await boot();
  t.after(b.close);
  const slipped: string[] = [];
  for (const route of allRoutes().filter(isMutation)) {
    if (NO_SESSION_READ.has(label(route))) continue;
    const path = blankPath(route);
    const send = (headers: Record<string, string>) => fetch(b.server.base + path, { method: route.method, headers: { cookie: b.w.sessionA.cookie, "content-type": "application/json", ...headers }, body: "{}" });
    const noToken = await send({ origin: b.w.app.config.publicOrigin });
    if (noToken.status !== 403 || (await noToken.json()).error.code !== "csrf") slipped.push(`${label(route)} without a token -> ${noToken.status}`);
    const wrongToken = await send({ origin: b.w.app.config.publicOrigin, "x-purss-csrf": "not-the-token" });
    if (wrongToken.status !== 403) slipped.push(`${label(route)} with a wrong token -> ${wrongToken.status}`);
    const foreign = await send({ origin: "https://evil.example", "x-purss-csrf": b.w.sessionA.csrf });
    if (foreign.status !== 403 || (await foreign.json()).error.code !== "origin") slipped.push(`${label(route)} from another origin -> ${foreign.status}`);
    const noOrigin = await send({ "x-purss-csrf": b.w.sessionA.csrf });
    if (noOrigin.status !== 403) slipped.push(`${label(route)} with no origin -> ${noOrigin.status}`);
  }
  assert.deepEqual(slipped, []);
});

test("an ordinary account is refused every administrator route", async (t) => {
  const b = await boot();
  t.after(b.close);
  const admin = allRoutes().filter((r) => r.pattern.startsWith("/api/admin/"));
  assert.ok(admin.length >= 25, "the administrator routes were found");
  const open: string[] = [];
  for (const route of admin) {
    const reply = await request(b.w, b.server, route, blankPath(route), b.w.sessionB);
    if (reply.status !== 403 || reply.json?.error?.code !== "forbidden") open.push(`${label(route)} -> ${reply.status} ${reply.json?.error?.code ?? ""}`);
  }
  assert.deepEqual(open, []);
});

/** Everything of one account's that a route could change, as one comparable text: its rows in every table that names it, and the tables that don't. */
function fingerprint(app: App, accountId: string): string {
  const tables = app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name");
  const out: string[] = [];
  for (const { name } of tables) {
    if (name === "audit_events" || name === "schema_migrations") continue;
    const columns = app.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${name}')`).map((c) => c.name);
    const rows = columns.includes("account_id") ? app.db.all(`SELECT * FROM ${name} WHERE account_id = ?`, accountId) : app.db.all(`SELECT * FROM ${name}`);
    const text = rows.map((r) => JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? Number(v) : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v))).sort();
    out.push(`${name}: ${text.join("\n")}`);
  }
  return out.join("\n");
}

test("an account that names another account's resource in any route's path is answered as for one that doesn't exist, is shown nothing of it, and changes nothing", async (t) => {
  const b = await boot();
  t.after(b.close);
  const { w } = b;
  const mine = (resource: string) => w.ids[resource];
  /** An id shaped like A's, naming nothing. */
  const nothing = (resource: string) => {
    const id = w.ids[resource]!;
    return /^[0-9]+$/.test(id) ? "987654321" : id.replace(/^([a-z]+_).*$/, (_m, prefix: string) => prefix + "0".repeat(id.length - prefix.length)).replace(/^[0-9a-f]{64}$/, "0".repeat(64));
  };
  const sensitive = ["Tidal flats", "Second post", "Sediment Letters", "Secret Garden", "Private note", "a private note", "SUPERSECRETTOKEN123", "Letters"];
  // A route that asks for what only its owner can have, the confirmation a preview hands out, which belongs to the account that asked.
  const confirmation = (await call(w.app, b.server.base, "POST", `/api/baskets/${w.ids.baskets}/delete-preview`, w.sessionA, {})).json.confirmToken as string;
  const credentials: Record<string, unknown> = { "POST /api/baskets/:id/delete": { confirmToken: confirmation } };
  const refusedForTheConfirmation = new Set(["POST /api/baskets/:id/delete"]);
  const unchecked: string[] = [];
  let tried = 0;
  for (const route of allRoutes()) {
    if (PUBLIC.has(label(route)) || route.pattern.startsWith("/api/admin/")) continue;
    const params = route.pattern.split("/").filter((s) => s.startsWith(":")).map((s) => s.slice(1));
    // Paths that name nothing of anyone's account (an OIDC provider, a file of the app bundle, the catalogue).
    if (params.length === 0 || params.every((p) => w.other.has(p))) continue;
    const before = fingerprint(w.app, w.a.accountId);
    const named = await request(w, b.server, route, pathFor(route, (resource, param) => (w.other.has(param) ? "x_unknown" : mine(resource))), w.sessionB, { body: credentials[label(route)] });
    const after = fingerprint(w.app, w.a.accountId);
    const unknown = await request(w, b.server, route, pathFor(route, (resource, param) => (w.other.has(param) ? "x_unknown" : nothing(resource))), w.sessionB);
    tried++;
    const code = (r: { json: any }) => r.json?.error?.code ?? "";
    // Refused the way an id that doesn't exist is (so it can't be told apart), by a request that reached the lookup (not rejected as malformed).
    const reachedLookup = (status: number) => (status >= 200 && status < 300) || status === 403 || status === 404 || (refusedForTheConfirmation.has(label(route)) && status === 400 && code(named) === "confirm");
    if (!reachedLookup(named.status) || named.status !== unknown.status || code(named) !== code(unknown) || (named.status < 300 && JSON.stringify(named.json) !== JSON.stringify(unknown.json))) {
      unchecked.push(`${label(route)} -> ${named.status} ${code(named)} (an id that doesn't exist: ${unknown.status} ${code(unknown)})`);
    }
    for (const secret of sensitive) assert.ok(!named.text.includes(secret), `${label(route)} showed ${secret} to another account`);
    assert.equal(after, before, `${label(route)} changed account A's data`);
  }
  assert.ok(tried > 70, `the sweep reached the routes with an id (${tried})`);
  assert.deepEqual(unchecked, [], "another account's resource must be answered like one that doesn't exist (and not as a malformed request: give the route a sample request)");
  // The same requests by the owner do reach the resources (the sweep isn't refusing everything for another reason).
  const items = await call(w.app, b.server.base, "GET", `/api/items/${w.ids.items}`, w.sessionA);
  assert.equal(items.status, 200);
});
