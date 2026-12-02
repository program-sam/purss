import test from "node:test";
import assert from "node:assert/strict";
import { makeOwner, makeTestApp } from "../testing.ts";
import { call, signIn, startTestServer } from "../features-testing.ts";
import { nowIso } from "../http.ts";
import { publicRouter } from "../routes/public.ts";

/** Two accounts, each signed in on two browsers, and a started test server. */
async function boot(t: test.TestContext) {
  const { app, cleanup } = makeTestApp();
  const server = await startTestServer(app, [publicRouter()]);
  t.after(async () => { await server.close(); cleanup(); });
  const owner = makeOwner(app, { admin: false });
  const stranger = makeOwner(app, { admin: false });
  const ownerHere = signIn(app, owner.accountId);
  const ownerElsewhere = signIn(app, owner.accountId);
  const strangerHere = signIn(app, stranger.accountId);
  return { app, server, owner, stranger, ownerHere, ownerElsewhere, strangerHere };
}

const snapshot = (app: ReturnType<typeof makeTestApp>["app"], accountId: string) => JSON.stringify({
  sessions: app.db.all("SELECT id FROM sessions WHERE account_id = ? ORDER BY id", accountId),
  methods: app.db.all("SELECT id, kind, credential_id, secret_hash FROM sign_in_methods WHERE account_id = ? ORDER BY id", accountId),
});

test("another account can't sign out a session of someone else's, by its id, a longer or a shorter form of it", async (t) => {
  const b = await boot(t);
  const sessionsOf = async (who: typeof b.ownerHere) => (await call(b.app, b.server.base, "GET", "/api/account/security", who)).json.sessions as { id: string; current: boolean }[];
  const elsewhere = (await sessionsOf(b.ownerHere)).find((s) => !s.current)!;
  const before = snapshot(b.app, b.owner.accountId);
  for (const id of [elsewhere.id, elsewhere.id.slice(0, 8), elsewhere.id + "0", elsewhere.id.toUpperCase(), "%", ""]) {
    const out = await call(b.app, b.server.base, "DELETE", `/api/account/sessions/${encodeURIComponent(id || " ")}`, b.strangerHere);
    assert.equal(out.status, 404, `a stranger naming "${id}"`);
  }
  assert.equal(snapshot(b.app, b.owner.accountId), before, "nothing of the owner's was signed out");
  assert.equal((await call(b.app, b.server.base, "GET", "/api/session", b.ownerElsewhere)).json.state, "signed_in", "the session is still good");
  assert.equal((await call(b.app, b.server.base, "GET", "/api/session", b.strangerHere)).json.state, "signed_in", "and the stranger's own was not touched either");

  // The owner can, and only the one named.
  assert.equal((await call(b.app, b.server.base, "DELETE", `/api/account/sessions/${elsewhere.id}`, b.ownerHere)).status, 200);
  assert.equal((await call(b.app, b.server.base, "GET", "/api/session", b.ownerElsewhere)).json.state, "signed_out");
  assert.equal((await call(b.app, b.server.base, "GET", "/api/session", b.ownerHere)).json.state, "signed_in");
});

test("another account can't remove a way of signing in that isn't theirs, whatever it is", async (t) => {
  const b = await boot(t);
  b.app.db.run("INSERT INTO sign_in_methods (id, account_id, kind, label, credential_id, public_key, counter, created_at) VALUES ('sim_passkey', ?, 'passkey', 'Laptop', 'cred-owner', x'01', 0, ?)", b.owner.accountId, nowIso());
  b.app.db.run("INSERT INTO sign_in_methods (id, account_id, kind, label, issuer, subject, created_at) VALUES ('sim_provider', ?, 'oidc', 'Provider', 'https://id.example', 'sub-owner', ?)", b.owner.accountId, nowIso());
  const password = b.app.db.get<{ id: string }>("SELECT id FROM sign_in_methods WHERE account_id = ? AND kind = 'password'", b.owner.accountId)!.id;
  // The stranger has a way of their own besides the password, so nothing but ownership can be what refuses.
  b.app.db.run("INSERT INTO sign_in_methods (id, account_id, kind, label, credential_id, public_key, counter, created_at) VALUES ('sim_theirs', ?, 'passkey', 'Phone', 'cred-stranger', x'01', 0, ?)", b.stranger.accountId, nowIso());
  const before = [snapshot(b.app, b.owner.accountId), snapshot(b.app, b.stranger.accountId)];
  for (const id of ["sim_passkey", "sim_provider", password]) {
    const out = await call(b.app, b.server.base, "DELETE", `/api/account/methods/${id}`, b.strangerHere);
    assert.deepEqual([out.status, out.json.error.code], [404, "not_found"], id);
  }
  assert.deepEqual([snapshot(b.app, b.owner.accountId), snapshot(b.app, b.stranger.accountId)], before, "every way in is still where it was");
  assert.equal((await call(b.app, b.server.base, "DELETE", "/api/account/methods/sim_theirs", b.strangerHere)).status, 200, "while their own can be removed");
  const listed = (await call(b.app, b.server.base, "GET", "/api/account/security", b.strangerHere)).json.methods as { id: string }[];
  assert.ok(!JSON.stringify(listed).includes("cred-owner") && !JSON.stringify(listed).includes("sim_passkey"), "and their list shows none of the owner's");
});
