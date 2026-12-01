import { createAccount } from "./auth/accounts.ts";
import type { App, Principal } from "./app.ts";
import { call, signIn, startTestServer } from "./features-testing.ts";
import type { Reply, TestSession } from "./features-testing.ts";
import { prepareMail, settleMail, useTransport } from "./mail/mailer.ts";
import type { Message } from "./mail/mailer.ts";
import { setSendGapForTests, settleSend } from "./mail/send-lane.ts";
import { extraRouters } from "./routes/index.ts";
import { dispatchPending, cancelScheduledDispatch } from "./services/send-dispatch.ts";
import { acceptSend } from "./services/sends.ts";
import { purgeAccountData } from "./services/deletion.ts";
import { newId } from "@purss/domain";
import { prepareSend } from "./services/send-keys.ts";
import { testPassword, makeTestApp } from "./testing.ts";
import { batch, entry, makeSource } from "./testing.ts";
import { applySyncBatch } from "./services/sync.ts";

/*
 * TEST ONLY: an installation with outgoing email (a fake transport that keeps what it is given), Send ready, a real HTTP listener
 * around the real server code, and people to send between.
 */

export const SEND_ENV = { PURSS_SMTP_HOST: "smtp.example.org", PURSS_MAIL_FROM: "PURSS <purss@example.org>", PURSS_PUBLIC_ORIGIN: "https://purss.example.org" };

export type Sent = Message & { from: string };
export type Person = Principal & { engineUserId: string; email: string; session: TestSession };

let people = 0;
/** An account with a confirmed email address (`confirmed: false` leaves it unconfirmed), a display name and a session. */
export function person(app: App, o: { name?: string | null; email?: string; confirmed?: boolean; admin?: boolean; authAgeSeconds?: number } = {}): Person {
  const email = o.email ?? `person${++people}@example.test`;
  const { accountId } = app.db.tx(() => createAccount(app, { email, emailConfirmed: o.confirmed !== false, displayName: o.name === undefined ? `Person ${people}` : o.name, admin: o.admin ?? false, allowanceBytes: null, grantedBy: null, password: testPassword() }));
  const eu = app.db.get<{ id: string }>("SELECT id FROM engine_users WHERE account_id = ?", accountId)!;
  app.db.run("UPDATE engine_users SET status = 'ready' WHERE id = ?", eu.id);
  const session = signIn(app, accountId, o.authAgeSeconds === undefined ? {} : { authAgeSeconds: o.authAgeSeconds });
  return { accountId, isAdmin: o.admin ?? false, sessionId: "test-session", csrf: session.csrf, authAt: new Date().toISOString(), engineUserId: eu.id, email, session };
}

/** An installation that can send. */
export async function bootSend(env: Record<string, string> = {}, opts: { transport?: "fake" | "none" } = {}) {
  const { app, cleanup } = makeTestApp({ ...SEND_ENV, ...env });
  setSendGapForTests(0);
  prepareMail(app);
  prepareSend(app);
  const box = { sent: [] as Sent[], attempts: [] as Sent[], times: [] as number[], active: 0, maxActive: 0, fail: null as (Error & { code?: string; command?: string; responseCode?: number }) | null, verifyFails: false, delayMs: 0 };
  if (opts.transport !== "none") {
    useTransport(app, {
      send: async (m) => {
        box.attempts.push(m);
        box.times.push(Date.now());
        box.maxActive = Math.max(box.maxActive, ++box.active);
        try {
          if (box.delayMs) await new Promise((r) => setTimeout(r, box.delayMs));
          if (box.fail) throw box.fail;
          box.sent.push(m);
        } finally {
          box.active--;
        }
      },
      verify: async () => { if (box.verifyFails) throw Object.assign(new Error("auth"), { code: "EAUTH", responseCode: 535 }); },
    });
  }
  const server = await startTestServer(app, extraRouters.api(), extraRouters.pages());
  const api = (s: TestSession | null, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply> =>
    call(app, server.base, method, path, s, body === undefined && method !== "GET" ? {} : body, { headers });
  let n = 0;
  /** POST /api/sends with a fresh request id unless one is given. */
  const send = (from: Person, o: { kind?: string; targetId: string; address: string; note?: string | null; requestId?: string }) =>
    api(from.session, "POST", "/api/sends", { requestId: o.requestId ?? `req-${Date.now().toString(36)}-${++n}-abcdefgh`, kind: o.kind ?? "item", targetId: o.targetId, address: o.address, ...(o.note !== undefined ? { note: o.note } : {}) });
  /** Accept a send in this very tick and cancel the dispatch it scheduled, so it stays pending until `flush`: for tests that stage what happens between. */
  const sendNow = (from: Person, o: { kind?: string; targetId: string; address: string; note?: string | null; requestId?: string }) => {
    const r = acceptSend(app, from, { requestId: o.requestId ?? `now-${Date.now().toString(36)}-${++n}-abcdefgh`, kind: (o.kind ?? "item") as "item", targetId: o.targetId, address: o.address, note: o.note ?? null });
    cancelScheduledDispatch(app);
    return r;
  };
  /** Hand on what is pending and let the mail lane finish, as the maintenance tick and the scheduled step would. */
  const flush = async () => { dispatchPending(app); await settleSend(app); await settleMail(app); };
  return {
    app, server, box, api, send, sendNow, flush,
    close: async () => { cancelScheduledDispatch(app); await settleSend(app); await settleMail(app); await server.close(); cleanup(); },
  };
}
export type SendBoot = Awaited<ReturnType<typeof bootSend>>;

/** What account removal's first phase does: everything Send holds for the account goes, as sender and as recipient. */
export function removeAccount(app: App, accountId: string): void {
  app.db.run("INSERT INTO account_deletions (account_id, request_id, requested_at, due_at, state, phase1_done, files) VALUES (?, ?, ?, ?, 'purging', 0, '[]')", accountId, newId("req"), new Date().toISOString(), new Date().toISOString());
  purgeAccountData(app, accountId);
}

/** Wait until a condition holds (polling), or fail after `ms`. */
export async function waitFor(what: string, ok: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A source with posts of its own, public by default; returns the source and its items (newest last). */
export function library(app: App, p: Person, opts: { title?: string; private?: boolean; feed?: string; posts?: number } = {}): { sourceId: string; itemIds: string[] } {
  const stream = `feed/${Math.random().toString(36).slice(2, 8)}`;
  const sourceId = makeSource(app, p, opts.title ?? "Sediment Letters", stream, opts.private ? { isPrivate: true } : {});
  if (opts.feed !== undefined) app.db.run("UPDATE sources SET feed_url = ? WHERE id = ?", opts.feed, sourceId);
  const entries = Array.from({ length: opts.posts ?? 2 }, (_, i) => entry(stream, { title: `Tidal flats part ${i + 1}`, summaryHtml: `<p>Summary of part ${i + 1}.</p>` }));
  applySyncBatch(app, p.engineUserId, batch(entries));
  const itemIds = app.db.all<{ id: string }>("SELECT id FROM items WHERE account_id = ? AND source_id = ? ORDER BY seq", p.accountId, sourceId).map((r) => r.id);
  return { sourceId, itemIds };
}
