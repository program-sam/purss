import test from "node:test";
import assert from "node:assert/strict";
import type { App } from "../app.ts";
import { makeOwner, makeTestApp } from "../testing.ts";
import { call, signIn, signedInPrincipal, startTestServer } from "../features-testing.ts";
import type { TestSession } from "../features-testing.ts";
import { HttpError, addSeconds } from "../http.ts";
import { publicRouter } from "../routes/public.ts";
import { authenticationOptions, registrationOptions, verifyAuthentication, verifyRegistration } from "./passkeys.ts";
import { SoftwarePasskey } from "./passkey-testing.ts";

const refusedWith = (status: number, code: string) => (e: unknown) => e instanceof HttpError && e.status === status && e.code === code;

/** An account with this passkey registered through the real registration, and what it knows about it. */
async function accountWith(app: App, passkey: SoftwarePasskey) {
  const owner = makeOwner(app, { admin: false });
  const s = signedInPrincipal(app, owner.accountId);
  const { challengeId, options } = await registrationOptions(app, owner.accountId);
  await verifyRegistration(app, owner.accountId, s.sessionId, challengeId, passkey.registration(app, options.challenge), "Laptop");
  return { owner, session: s };
}
const counterOf = (app: App, passkey: SoftwarePasskey) => app.db.get<{ counter: number }>("SELECT counter FROM sign_in_methods WHERE credential_id = ?", passkey.id)!.counter;
const failures = (app: App) => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'sign_in' AND target = 'passkey' AND outcome = 'failure'")!.n;

test("a passkey signs in the account it was registered to, and its counter moves on", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const passkey = new SoftwarePasskey();
  const { owner } = await accountWith(app, passkey);
  const { challengeId, options } = await authenticationOptions(app, true);
  const signedIn = await verifyAuthentication(app, challengeId, passkey.assertion(app, options.challenge, 1));
  assert.deepEqual(signedIn, { accountId: owner.accountId, sharedComputer: true });
  assert.equal(counterOf(app, passkey), 1);
});

test("a sign-in challenge works once, within its time, and only for a sign-in", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const passkey = new SoftwarePasskey();
  const { owner } = await accountWith(app, passkey);

  // Used: the answer is no good a second time, even though it is a perfectly good answer.
  const first = await authenticationOptions(app);
  const answer = passkey.assertion(app, first.options.challenge, 1);
  await verifyAuthentication(app, first.challengeId, answer);
  await assert.rejects(verifyAuthentication(app, first.challengeId, answer), refusedWith(400, "expired"), "a replay");

  // Stale: asked for, then left too long.
  const stale = await authenticationOptions(app);
  app.db.run("UPDATE auth_challenges SET expires_at = ? WHERE id = ?", addSeconds(-1), stale.challengeId);
  await assert.rejects(verifyAuthentication(app, stale.challengeId, passkey.assertion(app, stale.options.challenge, 2)), refusedWith(400, "expired"));

  // Made for registering a passkey: not for signing in with one.
  const registering = await registrationOptions(app, owner.accountId);
  await assert.rejects(verifyAuthentication(app, registering.challengeId, passkey.assertion(app, registering.options.challenge, 2)), refusedWith(400, "expired"));
  await assert.rejects(verifyAuthentication(app, "chl_never_issued", passkey.assertion(app, "x", 2)), refusedWith(400, "expired"));
  assert.equal(counterOf(app, passkey), 1, "none of those moved the counter");
});

test("a passkey answer for another challenge, origin, site or signature, or that goes backwards, signs in no one", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const passkey = new SoftwarePasskey();
  await accountWith(app, passkey);
  const attempt = async (answer: (challenge: string) => ReturnType<SoftwarePasskey["assertion"]>) => {
    const { challengeId, options } = await authenticationOptions(app);
    return verifyAuthentication(app, challengeId, answer(options.challenge));
  };
  const other = new SoftwarePasskey();
  const bad: [string, (c: string) => ReturnType<SoftwarePasskey["assertion"]>][] = [
    ["another challenge", () => passkey.assertion(app, "a-challenge-someone-else-was-given", 1)],
    ["another origin", (c) => passkey.assertion(app, c, 1, { origin: "https://evil.example" })],
    ["another site's relying party", (c) => passkey.assertion(app, c, 1, { rpId: "evil.example" })],
    ["a registration's kind of answer", (c) => passkey.assertion(app, c, 1, { type: "webauthn.create" })],
    ["another device's signature for this credential", (c) => passkey.assertion(app, c, 1, { signWith: other })],
  ];
  for (const [what, answer] of bad) await assert.rejects(attempt(answer), refusedWith(401, "passkey_failed"), what);
  assert.equal(failures(app), bad.length, "each refusal is recorded");
  assert.equal(counterOf(app, passkey), 0);

  // A passkey nobody registered here.
  await assert.rejects(attempt((c) => other.assertion(app, c, 1)), refusedWith(401, "unknown_passkey"));

  // The counter only goes forward: an answer repeating or going back means the passkey was copied.
  await attempt((c) => passkey.assertion(app, c, 5));
  assert.equal(counterOf(app, passkey), 5);
  await assert.rejects(attempt((c) => passkey.assertion(app, c, 5)), refusedWith(401, "passkey_failed"), "the same counter again");
  await assert.rejects(attempt((c) => passkey.assertion(app, c, 3)), refusedWith(401, "passkey_failed"), "an earlier counter");
  assert.equal(counterOf(app, passkey), 5, "still where the last good answer left it");
  await attempt((c) => passkey.assertion(app, c, 6));
});

test("a passkey is registered only through the challenge its own account asked for, for this site", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const asker = makeOwner(app, { admin: false });
  const other = makeOwner(app, { admin: false });
  const askerSession = signedInPrincipal(app, asker.accountId);
  const otherSession = signedInPrincipal(app, other.accountId);
  const methods = (accountId: string) => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sign_in_methods WHERE account_id = ? AND kind = 'passkey'", accountId)!.n;

  // Another account's challenge, with a perfectly good answer to it.
  const mine = await registrationOptions(app, asker.accountId);
  const taken = new SoftwarePasskey();
  await assert.rejects(verifyRegistration(app, other.accountId, otherSession.sessionId, mine.challengeId, taken.registration(app, mine.options.challenge), "Stolen"), refusedWith(400, "expired"));
  // That attempt spent the challenge: its own account can't use it either.
  await assert.rejects(verifyRegistration(app, asker.accountId, askerSession.sessionId, mine.challengeId, taken.registration(app, mine.options.challenge), "Mine"), refusedWith(400, "expired"));

  // An answer made for another origin or site is no registration.
  for (const [what, claims] of [["another origin", { origin: "https://evil.example" }], ["another site", { rpId: "evil.example" }], ["a sign-in's kind of answer", { type: "webauthn.get" }]] as const) {
    const { challengeId, options } = await registrationOptions(app, asker.accountId);
    await assert.rejects(verifyRegistration(app, asker.accountId, askerSession.sessionId, challengeId, new SoftwarePasskey().registration(app, options.challenge, claims), "Bad"), refusedWith(400, "passkey_failed"), what);
  }
  // An answer to another challenge.
  const { challengeId } = await registrationOptions(app, asker.accountId);
  await assert.rejects(verifyRegistration(app, asker.accountId, askerSession.sessionId, challengeId, new SoftwarePasskey().registration(app, "not-the-challenge"), "Bad"), refusedWith(400, "passkey_failed"));
  assert.deepEqual([methods(asker.accountId), methods(other.accountId)], [0, 0], "nothing was registered");
});

test("confirming it's you with a passkey takes the account's own passkey, not another account's", async (t) => {
  const { app, cleanup } = makeTestApp();
  const server = await startTestServer(app, [publicRouter()]);
  t.after(async () => { await server.close(); cleanup(); });
  const theirs = new SoftwarePasskey();
  const mine = new SoftwarePasskey();
  await accountWith(app, theirs);
  const me = await accountWith(app, mine);
  const stale: TestSession = signIn(app, me.owner.accountId, { authAgeSeconds: 3600 });
  const confirm = async (passkey: SoftwarePasskey, counter: number) => {
    const { challengeId, options } = await authenticationOptions(app);
    return call(app, server.base, "POST", "/api/auth/step-up/passkey", stale, { challengeId, response: passkey.assertion(app, options.challenge, counter) });
  };
  const wrong = await confirm(theirs, 1);
  assert.deepEqual([wrong.status, wrong.json.error.code], [403, "wrong_account"]);
  assert.equal((await call(app, server.base, "GET", "/api/account/security", stale)).json.recentAuth, false, "the session is no fresher for it");
  const own = await confirm(mine, 1);
  assert.equal(own.status, 200, own.text);
  assert.equal((await call(app, server.base, "GET", "/api/account/security", stale)).json.recentAuth, true);
});
