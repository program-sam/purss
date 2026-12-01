import test from "node:test";
import assert from "node:assert/strict";
import { newId } from "@purss/domain";
import { bootSend, library, person } from "../send-testing.ts";
import type { Person, SendBoot } from "../send-testing.ts";
import { mailHealth, sendMail, signupOpen } from "./mailer.ts";
import { drainSend, notAccepted, recoverClaimed, sendHealth, settleSend } from "./send-lane.ts";
import { dispatchPending, recoverSends } from "../services/send-dispatch.ts";
import { setSendHold } from "../services/send-keys.ts";
import { recipientKey } from "../services/send-keys.ts";
import { nowIso } from "../http.ts";

const fault = (code: string, command?: string, responseCode?: number, syscall?: string) => Object.assign(new Error(code), { code, ...(command ? { command } : {}), ...(responseCode ? { responseCode } : {}), ...(syscall ? { syscall } : {}) });
const count = (b: SendBoot, sql: string) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`)!.n;
const logged = (b: SendBoot) => b.app.db.all<{ outcome: string; error: string | null; recipient: string }>("SELECT outcome, error, recipient FROM mail_log WHERE kind = 'send' ORDER BY at, id");

/** Hold the account mail's place so Send's lane waits: a due message in the account queue, which the lane never touches. */
function busy(b: SendBoot): () => void {
  const id = newId("mlq");
  b.app.db.run("INSERT INTO mail_queue (id, kind, account_id, sealed, created_at, next_attempt_at) VALUES (?, 'verify', NULL, 'x', ?, ?)", id, nowIso(), nowIso());
  return () => { b.app.db.run("DELETE FROM mail_queue WHERE id = ?", id); };
}

/** A send decided and waiting in the queue, not yet claimed. */
async function queued(b: SendBoot, o: { sender?: Person; address?: string } = {}) {
  const ada = o.sender ?? person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  const release = busy(b);
  b.sendNow(ada, { targetId: item, address: o.address ?? "ben@example.org" });
  dispatchPending(b.app);
  assert.equal(count(b, "send_queue WHERE state = 'queued'"), 1, "the message is waiting");
  await settleSend(b.app);
  return { ada, item, release, drain: async (at?: number) => { release(); drainSend(b.app, at); await settleSend(b.app); } };
}

test("what counts as 'the server positively didn't take it': connect() failed, the name wasn't found, login or TLS was refused, or a 4xx to MAIL FROM, an address or DATA", () => {
  const yes: [string, unknown][] = [
    ["connection refused", fault("ECONNECTION", "CONN", undefined, "connect")], ["connect timed out", fault("ETIMEDOUT", "CONN", undefined, "connect")], ["name not found", fault("EDNS", "CONN")],
    ["TLS", fault("ETLS", "STARTTLS")], ["login refused", fault("EAUTH", "AUTH PLAIN", 535)], ["no login offered", fault("ENOAUTH", "AUTH")],
    ["4xx to the address", fault("EENVELOPE", "RCPT TO", 451)], ["4xx to the data", fault("EMESSAGE", "DATA", 452)], ["4xx to the sender", fault("EENVELOPE", "MAIL FROM", 421)],
  ];
  const no: [string, unknown][] = [
    // Nodemailer says ECONNECTION or ESOCKET with the command CONN for a close or reset at any point, even after the whole message was sent.
    ["a close after the whole message, as nodemailer reports it", fault("ECONNECTION", "CONN")], ["a reset after the whole message", fault("ESOCKET", "CONN", undefined, "read")], ["a greeting that never came", fault("ESOCKET", "EHLO")],
    ["timeout with no connect call", fault("ETIMEDOUT", "CONN")], ["timeout while sending the data", fault("ETIMEDOUT", "DATA END")], ["reset while sending", fault("ECONNRESET", "DATA")], ["closed after the data", fault("ESOCKET", "DATA END")],
    ["4xx after the data", fault("EMESSAGE", "DATA END", 451)], ["5xx to the address", fault("EENVELOPE", "RCPT TO", 550)], ["5xx to the data", fault("EMESSAGE", "DATA", 554)], ["an error with no code", new Error("who knows")], ["a bad message", fault("EMESSAGE")], ["a reset mid-envelope", fault("ECONNRESET", "RCPT TO")],
  ];
  for (const [name, err] of yes) assert.equal(notAccepted(err), true, name);
  for (const [name, err] of no) assert.equal(notAccepted(err), false, name);
});

test("a connection failure is tried again later with the same Message-ID; Send's own health shows it and account mail's doesn't", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const q = await queued(b);
  b.box.fail = fault("ECONNECTION", "CONN", undefined, "connect");
  const accountBefore = mailHealth(b.app)!.status;
  await q.drain();
  assert.equal(b.box.attempts.length, 1);
  assert.equal(count(b, "send_queue WHERE state = 'queued' AND attempts = 1"), 1, "put back, counted");
  assert.deepEqual([sendHealth(b.app).status, sendHealth(b.app).lastError], ["failing", "ECONNECTION"]);
  assert.equal(mailHealth(b.app)!.status, accountBefore, "a Send fault never changes what sign-up checks");
  assert.equal(signupOpen(b.app), false);
  assert.deepEqual(logged(b), [], "nothing is logged until it ends");

  drainSend(b.app); await settleSend(b.app);
  assert.equal(b.box.attempts.length, 1, "not before its time");
  b.box.fail = null;
  drainSend(b.app, Date.now() + 60_000); await settleSend(b.app);
  assert.equal(b.box.sent.length, 1);
  assert.equal(b.box.sent[0]!.messageId, b.box.attempts[0]!.messageId, "the same Message-ID, so a provider that saw the first try can see it is the same");
  assert.equal(sendHealth(b.app).status, "ok");
  assert.deepEqual(logged(b).map((l) => l.outcome), ["sent"]);
  assert.equal(count(b, "send_queue"), 0);

  // Five tries and it is given up, logged.
  const again = await queued(b, { address: "cy@example.org" });
  b.box.fail = fault("EAUTH", "AUTH PLAIN", 535);
  for (let n = 1; n <= 5; n++) await again.drain(Date.now() + n * 3_600_000);
  assert.equal(count(b, "send_queue"), 0);
  assert.equal(logged(b).at(-1)!.error, "EAUTH 535");
});

test("when nobody can say whether the server has it, it is never sent again; the same after a crash between the claim and the answer", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const q = await queued(b);
  b.box.fail = fault("ETIMEDOUT", "DATA END");
  await q.drain();
  assert.equal(count(b, "send_queue"), 0, "gone, not put back");
  assert.match(logged(b)[0]!.error!, /^not_sure ETIMEDOUT/);
  b.box.fail = null;
  drainSend(b.app, Date.now() + 86_400_000); await settleSend(b.app);
  assert.equal(b.box.sent.length, 0);

  // A permanent refusal of the address is final too.
  const refused = await queued(b, { address: "gone@example.org" });
  b.box.fail = fault("EENVELOPE", "RCPT TO", 550);
  await refused.drain();
  assert.equal(count(b, "send_queue"), 0);
  b.box.fail = null;

  // The process stops after the claim and before the answer: the claim is there, the send is not repeated.
  const crash = await queued(b, { address: "dee@example.org" });
  crash.release();
  b.app.db.run("UPDATE send_queue SET state = 'claimed', attempts = 1, claimed_at = ?", nowIso());
  assert.equal(recoverClaimed(b.app), 0, "a claim just made may still be running");
  assert.equal(recoverClaimed(b.app, { now: Date.now() + 5 * 60_000 }), 1, "one that nothing is running is given up");
  assert.deepEqual(logged(b).at(-1)!.error, "interrupted");
  const again = await queued(b, { address: "eve@example.org" });
  again.release();
  b.app.db.run("UPDATE send_queue SET state = 'claimed', attempts = 1, claimed_at = ?", nowIso());
  assert.equal(recoverSends(b.app), 0);
  assert.equal(count(b, "send_queue"), 0, "at the next start every claim is given up");
  drainSend(b.app); await settleSend(b.app);
  assert.equal(b.box.sent.length, 0, "and nothing goes");
});

test("the claim is the cutoff: opt-out, a pause, a deleted sender, a thing no longer sendable, expiry or Send being off after the message was queued stop it", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  type Staged = { ada: Person; item: string; address: string };
  const cases: { name: string; error: string; mutate: (s: Staged) => void }[] = [
    { name: "the address opted out", error: "opted_out", mutate: (s) => b.app.db.run("INSERT OR IGNORE INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, s.address), nowIso()) },
    { name: "the address asked for no email from this sender", error: "opted_out", mutate: (s) => b.app.db.run("INSERT INTO send_blocks (id, recipient_key, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'A', 'a@example.org', ?)", newId("sbk"), recipientKey(b.app, s.address), s.ada.accountId, nowIso()) },
    { name: "the sender was paused", error: "sender_unusable", mutate: (s) => b.app.db.run("INSERT INTO send_pauses (sender_account_id, reason, paused_at) VALUES (?, 'r', ?)", s.ada.accountId, nowIso()) },
    { name: "the sender asked to delete their account", error: "sender_unusable", mutate: (s) => b.app.db.run("INSERT INTO account_deletions (account_id, request_id, requested_at, due_at, state) VALUES (?, ?, ?, ?, 'pending')", s.ada.accountId, newId("req"), nowIso(), nowIso()) },
    { name: "the sender's account was suspended", error: "sender_unusable", mutate: (s) => b.app.db.run("UPDATE accounts SET status = 'suspended' WHERE id = ?", s.ada.accountId) },
    { name: "the sender changed their address", error: "sender_unusable", mutate: (s) => b.app.db.run("UPDATE accounts SET email = 'other@example.org' WHERE id = ?", s.ada.accountId) },
    { name: "the thing became private", error: "not_sendable", mutate: (s) => b.app.db.run("UPDATE sources SET is_private = 1 WHERE account_id = ?", s.ada.accountId) },
    { name: "the item's address now carries a key", error: "not_sendable", mutate: (s) => b.app.db.run("UPDATE items SET url = 'https://example.org/x?token=SECRETSECRET' WHERE id = ?", s.item) },
    { name: "the send expired", error: "expired", mutate: () => b.app.db.run("UPDATE sends SET expires_at = ?", new Date(Date.now() - 1000).toISOString()) },
    { name: "the sender's rows were deleted", error: "sender_gone", mutate: () => { b.app.db.run("DELETE FROM sends"); } },
    { name: "an administrator put Send on hold", error: "send_off", mutate: () => setSendHold(b.app, "restore") },
  ];
  for (const [i, c] of cases.entries()) {
    b.app.db.run("DELETE FROM installation WHERE key = 'send_hold'");
    const address = `ben${i}@example.org`;
    const q = await queued(b, { address });
    const before = b.box.sent.length;
    c.mutate({ ada: q.ada, item: q.item, address });
    await q.drain();
    assert.equal(b.box.sent.length, before, `${c.name}: nothing was sent`);
    assert.equal(count(b, "send_queue"), 0, `${c.name}: and it isn't waiting any more`);
    assert.equal(logged(b).at(-1)!.error, c.error, c.name);
    b.app.db.run("DELETE FROM mail_optouts");
    b.app.db.run("DELETE FROM send_blocks");
  }
});

test("account mail has the mail server first, and Send's lane takes one message at a time", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const q = await queued(b);
  // While a message waits in the account queue Send waits.
  drainSend(b.app); await settleSend(b.app);
  assert.equal(b.box.attempts.length, 0, "account mail is due: Send doesn't go");
  q.release();

  // While account mail is being sent for someone who waits, Send waits for it to finish.
  b.box.delayMs = 40;
  const account = sendMail(b.app, "test", null, { to: "me@example.org", subject: "s", text: "t", html: "<p>t</p>" });
  drainSend(b.app); await settleSend(b.app);
  assert.equal(b.box.attempts.length, 1, "only the account message so far");
  assert.equal(await account, true);
  b.box.delayMs = 0;
  drainSend(b.app); await settleSend(b.app);
  assert.deepEqual(b.box.sent.map((m) => m.to), ["me@example.org", "ben@example.org"], "account mail first, then Send's");

  // Several at once go one at a time, in the order they were queued.
  const ada = person(b.app, { name: "Ada Two" });
  const item = library(b.app, ada).itemIds[0]!;
  const release = busy(b);
  for (const to of ["a@example.org", "b@example.org", "c@example.org"]) b.sendNow(ada, { targetId: item, address: to });
  dispatchPending(b.app);
  release();
  const original = b.box.sent.length;
  b.box.delayMs = 15;
  b.box.maxActive = 0;
  drainSend(b.app);
  await settleSend(b.app);
  assert.deepEqual(b.box.sent.slice(original).map((m) => m.to).sort(), ["a@example.org", "b@example.org", "c@example.org"]);
  assert.equal(b.box.maxActive, 1, "never two at once");
});

test("Send stays off without email or when switched off: what waits is dropped at start, never delivered late", async (t) => {
  const b = await bootSend({ PURSS_SEND: "off" });
  t.after(b.close);
  const ada = person(b.app);
  const item = library(b.app, ada).itemIds[0]!;
  b.app.db.run("INSERT INTO send_attempts (id, sender_account_id, request_id, fingerprint, recipient_key, is_new_address, created_at) VALUES ('snd_a', ?, 'r1', 'f', 'k', 1, ?)", ada.accountId, nowIso());
  b.app.db.run("INSERT INTO sends (id, sender_account_id, kind, target_id, snapshot, sender_name, sender_address, token_hash, recipient_key, sealed_message, state, created_at, expires_at) VALUES ('snd_a', ?, 'item', ?, '{}', 'A', 'a@example.org', 'h', 'k', 'x', 'pending', ?, ?)", ada.accountId, item, nowIso(), new Date(Date.now() + 86400_000).toISOString());
  b.app.db.run("INSERT INTO send_queue (id, send_id, sealed, state, created_at, next_attempt_at) VALUES ('sqm_a', 'snd_a', 'x', 'queued', ?, ?)", nowIso(), nowIso());
  assert.equal(dispatchPending(b.app), 0, "off: nothing is decided");
  assert.equal(recoverSends(b.app), 2, "off: what waited is dropped at the next start");
  assert.deepEqual([count(b, "send_queue"), count(b, "sends WHERE state = 'dropped'")], [0, 1]);
});
