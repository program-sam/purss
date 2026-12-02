import test from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { OPERATOR_EMAIL, makeAdministrator, makeOwner, makeTestApp } from "../testing.ts";
import { checkMail, settleMail, useTransport } from "../mail/mailer.ts";
import { call, signIn, startTestServer, type Reply } from "../features-testing.ts";
import { publicRouter } from "../routes/public.ts";
import { eventStream } from "../main.ts";
import { publicServer } from "../server.ts";
import { addSeconds, nowIso, HttpError } from "../http.ts";
import { renewSessionCookie, resolvePrincipal, setPassword, startSession } from "./accounts.ts";
import { randomToken, sha256 } from "../secrets.ts";

function fakeResponse() {
  const headers = new Map<string, string | string[]>();
  const response = {
    getHeader: (name: string) => headers.get(name),
    setHeader: (name: string, value: string | string[]) => { headers.set(name, value); },
  } as unknown as ServerResponse;
  return { response, headers };
}

function insertSession(app: ReturnType<typeof makeTestApp>["app"], accountId: string, opts: { lastSeenAt?: string; expiresAt?: string } = {}) {
  const token = randomToken(32);
  const id = sha256(token);
  app.db.run(
    "INSERT INTO sessions (id, account_id, csrf, created_at, expires_at, last_seen_at, auth_at, method, session_class) VALUES (?, ?, 'csrf', ?, ?, ?, ?, 'password', 'persistent')",
    id, accountId, nowIso(), opts.expiresAt ?? addSeconds(30 * 86400), opts.lastSeenAt ?? nowIso(), nowIso(),
  );
  return { id, token };
}


/** Hosted open sign-up needs working outgoing email: a mail server that answers and sends nowhere. */
async function hostedSignup(env: Record<string, string>) {
  const made = makeTestApp({ PURSS_MODE: "hosted", PURSS_SIGNUP: "open", PURSS_SMTP_HOST: "smtp.example.org", PURSS_MAIL_FROM: "PURSS <ws@example.org>", ...env });
  makeAdministrator(made.app); // claimed by its administrator first (mail/mailer.ts signupOpen)
  useTransport(made.app, { send: async () => {}, verify: async () => {} });
  await checkMail(made.app);
  return { app: made.app, cleanup: async () => { await settleMail(made.app); made.cleanup(); } };
}

test("a password change whose session ended while hashing cannot commit", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const owner = makeOwner(app, { admin: false });
  const before = app.db.get<{ secret_hash: string }>("SELECT secret_hash FROM sign_in_methods WHERE account_id = ? AND kind = 'password'", owner.accountId)!.secret_hash;
  const session = insertSession(app, owner.accountId);
  const pending = setPassword(app, owner.accountId, session.id, "a password hashing secret", { expectedHash: before, requireRecent: false });
  // setPassword has started async scrypt and has not reached its write transaction.
  app.db.run("DELETE FROM sessions WHERE id = ?", session.id);
  await assert.rejects(pending, (e: unknown) => e instanceof HttpError && e.code === "signed_out");
  assert.equal(app.db.get<{ secret_hash: string }>("SELECT secret_hash FROM sign_in_methods WHERE account_id = ? AND kind = 'password'", owner.accountId)!.secret_hash, before, "the password is unchanged");
});

test("shared-computer cookies stay browser-session cookies and expire after eight hours for every sign-in class", (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const owner = makeOwner(app, { admin: false });
  for (const method of ["signup", "setup", "invite", "passkey", "password", "oidc"]) {
    const started = fakeResponse();
    startSession(app, started.response, { headers: { "user-agent": "Firefox/123 Linux" } } as IncomingMessage, owner.accountId, method, { sharedComputer: true });
    const header = String((started.headers.get("set-cookie") as string[])[0]);
    assert.doesNotMatch(header, /Max-Age/i, `${method} cookie remains browser-session scoped`);
    const token = decodeURIComponent(/purss_session=([^;]+)/.exec(header)![1]!);
    const id = sha256(token);
    const row = app.db.get<{ created_at: string; expires_at: string; session_class: string }>("SELECT created_at, expires_at, session_class FROM sessions WHERE id = ?", id)!;
    assert.equal(row.session_class, "shared", method);
    assert.ok(Math.abs(Date.parse(row.expires_at) - Date.parse(row.created_at) - 8 * 60 * 60_000) < 1000, `${method} has an absolute eight-hour deadline`);

    app.db.run("UPDATE sessions SET last_seen_at = ? WHERE id = ?", addSeconds(-61), id);
    const originalExpiry = row.expires_at;
    assert.ok(resolvePrincipal(app, token));
    assert.equal(app.db.get<{ expires_at: string }>("SELECT expires_at FROM sessions WHERE id = ?", id)!.expires_at, originalExpiry, `${method} activity does not renew expiry`);
    const renewed = fakeResponse();
    renewSessionCookie(app, renewed.response, token);
    assert.doesNotMatch(String(renewed.headers.get("set-cookie")), /Max-Age/i, `${method} cookie cannot be upgraded by renewal`);

    app.db.run("UPDATE sessions SET expires_at = ? WHERE id = ?", addSeconds(-1), id);
    assert.equal(resolvePrincipal(app, token), null, `${method} stops resolving after expiry`);
  }
});

test("signing out everywhere else closes the other session's event stream", async (t) => {
  const { app, cleanup } = makeTestApp();
  const owner = makeOwner(app, { admin: false });
  const current = signIn(app, owner.accountId);
  const other = signIn(app, owner.accountId);
  const server = publicServer(app, [publicRouter()], { events: eventStream });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const stream = await fetch(`${base}/api/events`, { headers: { cookie: other.cookie } });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  await reader.read(); // connected comment
  const result = await call(app, base, "POST", "/api/account/sessions/sign-out-others", current);
  assert.equal(result.status, 200, result.text);
  const ended = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("event stream stayed open after revocation")), 10_000); timer.unref(); }),
  ]);
  assert.equal(ended.done, true);
  assert.equal(app.db.get("SELECT 1 FROM sessions WHERE id = ?", sha256(decodeURIComponent(/purss_session=([^;]+)/.exec(other.cookie)![1]!))), undefined);
});

test("a shared session's event stream closes at its absolute expiry", async (t) => {
  const { app, cleanup } = makeTestApp();
  const owner = makeOwner(app, { admin: false });
  const started = fakeResponse();
  startSession(app, started.response, { headers: { "user-agent": "Firefox/123 Linux" } } as IncomingMessage, owner.accountId, "password", { sharedComputer: true });
  const cookie = String((started.headers.get("set-cookie") as string[])[0]).split(";")[0]!;
  const token = decodeURIComponent(/purss_session=([^;]+)/.exec(cookie)![1]!);
  app.db.run("UPDATE sessions SET expires_at = ? WHERE id = ?", addSeconds(0.8), sha256(token));
  const server = publicServer(app, [publicRouter()], { events: eventStream });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const stream = await fetch(`http://127.0.0.1:${address.port}/api/events`, { headers: { cookie } });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  await reader.read(); // connected comment
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("event stream stayed open past session expiry")), 10_000); }),
  ]);
  if (timeout) clearTimeout(timeout);
  assert.equal(ended.done, true);
});

/**
 * Open sign-up is held back by three limits at once: this address's attempts (30 an hour), the accounts this address made
 * (10 an hour) and the installation's daily cap. A refusal's Retry-After is the latest release among those that block,
 * and none at all when any blocker has no automatic release (an administrator's pause).
 */
test("a refused sign-up's Retry-After is the latest release of everything blocking it, and none when a pause has no release", async (t) => {
  const HOUR = 60 * 60_000;
  type Run = { app: Awaited<ReturnType<typeof hostedSignup>>["app"]; start: (email: string) => Promise<Reply>; seedAddressCapacity: (at: string, spacingMs?: number) => void };
  const cases: { name: string; env: Record<string, string>; run: (c: Run) => Promise<{ reply: Reply; code: string; releaseAt: number | null }> }[] = [
    {
      name: "the daily cap's release is later than the address's, so it wins",
      env: { PURSS_SIGNUP_DAILY_LIMIT: "1" },
      async run(c) {
        const seedAt = new Date(Date.now() - 22.5 * HOUR).toISOString();
        c.app.db.run("INSERT INTO audit_events (id, at, actor_account_id, action, target, outcome, detail) VALUES ('aud_signup_limit', ?, NULL, 'signup', NULL, 'success', NULL)", seedAt);
        c.seedAddressCapacity(new Date(Date.now() - 15 * 60_000).toISOString(), 1000);
        let reply;
        for (let i = 0; i < 31; i++) reply = await c.start("new@example.org");
        return { reply: reply!, code: "signup_rate_limited", releaseAt: Date.parse(seedAt) + 24 * HOUR };
      },
    },
    {
      name: "account capacity released after the attempt window wins over it on the 30th attempt",
      env: {},
      async run(c) {
        const firstAttemptAt = Date.now();
        for (let i = 0; i < 29; i++) assert.equal((await c.start("not an address")).status, 400, `attempt ${i + 1} was charged before input validation`);
        const capacityTime = nowIso();
        c.seedAddressCapacity(capacityTime);
        const releaseAt = Date.parse(capacityTime) + HOUR;
        assert.ok(releaseAt > firstAttemptAt + HOUR, "capacity remains blocked longer than the attempt window");
        return { reply: await c.start("new@example.org"), code: "signup_full", releaseAt };
      },
    },
    {
      name: "a zero daily cap is a pause with no release, whatever the attempt window says",
      env: { PURSS_SIGNUP_DAILY_LIMIT: "0" },
      async run(c) {
        const first = await c.start("new@example.org");
        assert.equal(first.status, 429);
        assert.equal(first.json.error.code, "signup_full");
        assert.equal(first.headers.get("retry-after"), null, "an administrator pause has no automatic release time");
        let last = first;
        for (let i = 1; i < 31; i++) last = await c.start("new@example.org");
        assert.equal(c.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM accounts WHERE email IS NOT ?", OPERATOR_EMAIL)!.n, 0);
        return { reply: last, code: "signup_rate_limited", releaseAt: null };
      },
    },
    {
      name: "a pause hides a known release too: the time of the address's capacity is not offered",
      env: { PURSS_SIGNUP_DAILY_LIMIT: "0" },
      async run(c) {
        c.seedAddressCapacity(nowIso());
        return { reply: await c.start("new@example.org"), code: "signup_full", releaseAt: null };
      },
    },
  ];
  for (const c of cases) {
    await t.test(c.name, async (t2) => {
      const { app, cleanup } = await hostedSignup({ PURSS_TRUST_PROXY: "1", ...c.env });
      const server = await startTestServer(app, [publicRouter()]);
      t2.after(async () => { await server.close(); await cleanup(); });
      const address = `203.0.113.${randomToken(16)}`;
      const addressHash = sha256(`${app.serviceToken}\0signup-address\0${address}`);
      let seeded = 0;
      const { reply, code, releaseAt } = await c.run({
        app,
        start: (email) => call(app, server.base, "POST", "/api/signup/start", null, { email }, { headers: { "x-forwarded-for": address } }),
        // Ten accounts this address made, the first at `at`: all it may make in an hour.
        seedAddressCapacity: (at, spacingMs = 0) => {
          for (let i = 0; i < 10; i++, seeded++) {
            const accountId = `acc_signup_limit_${seeded}`;
            app.db.run("INSERT INTO accounts (id, created_at) VALUES (?, ?)", accountId, at);
            app.db.run("INSERT INTO signup_creations (account_id, address_hash, created_at) VALUES (?, ?, ?)", accountId, addressHash, new Date(Date.parse(at) + i * spacingMs).toISOString());
          }
        },
      });
      assert.equal(reply.status, 429);
      assert.equal(reply.json.error.code, code);
      if (releaseAt === null) assert.equal(reply.headers.get("retry-after"), null, "an unknown release time must not be guessed");
      else {
        const retryAfter = Number(reply.headers.get("retry-after"));
        assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
        assert.ok(Math.abs(Date.now() + retryAfter * 1000 - releaseAt) < 1100, "Retry-After points at the latest blocking release, rounded up to seconds");
      }
    });
  }
});
