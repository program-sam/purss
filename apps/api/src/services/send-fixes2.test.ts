import test from "node:test";
import assert from "node:assert/strict";
import { newId } from "@purss/domain";
import { bootSend, library, person, removeAccount } from "../send-testing.ts";
import type { Person, SendBoot } from "../send-testing.ts";
import { clearRateLimit, nowIso } from "../http.ts";
import { acceptSend, SEND_ACCEPT_WINDOW_MAX } from "./sends.ts";
import { dispatchPending } from "./send-dispatch.ts";
import { recipientKey } from "./send-keys.ts";
import { listNotifications } from "./notifications.ts";
import { streamExport } from "./portability.ts";
import { server } from "@purss/translations/server";
import { SEND_CARDS_MAX } from "@purss/domain";

const errors = server.send.errors;
const count = (b: SendBoot, sql: string, ...p: string[]) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...p)!.n;
const form = (b: SendBoot, path: string, body: string, type = "application/x-www-form-urlencoded") => fetch(b.server.base + path, { method: "POST", redirect: "manual", headers: { "content-type": type }, body });

test("C2: a field of the wrong type is not an omitted one: the replay is refused, while omitted, null and empty are the same", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  const body = { requestId: "req-typed-0001", kind: "item", targetId: item, address: "ben@example.org" };
  assert.equal((await b.api(ada.session, "POST", "/api/sends", body)).status, 200);
  for (const same of [{}, { note: null }, { note: "" }, { note: "   " }]) assert.equal((await b.api(ada.session, "POST", "/api/sends", { ...body, ...same })).status, 200, `${JSON.stringify(same)} is the same request`);
  for (const other of [{ note: {} }, { note: 5 }, { note: [] }, { note: false }, { kind: ["item"] }, { targetId: { id: item } }, { address: 5 }, { address: ["ben@example.org"] }, { kind: 1 }]) {
    const r = await b.api(ada.session, "POST", "/api/sends", { ...body, ...other });
    assert.deepEqual([r.status, r.json.error.message], [409, errors.requestChanged], JSON.stringify(other));
  }
  assert.equal(count(b, "send_attempts"), 1);
});

test("C6: only a form can ask for an opt-out or a report: a JSON string, JSON, plain text or nothing does nothing, and a multipart form works", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const text = b.box.sent[0]!.text;
  const optOut = /https:\/\/purss\.example\.org(\/send\/optout\/[\w.-]+)/.exec(text)![1]!;
  const report = /https:\/\/purss\.example\.org(\/send\/report\/[\w.-]+)/.exec(text)![1]!;
  const generic = await (await form(b, optOut, "")).text();
  const not: [string, string][] = [["application/json", JSON.stringify("scope=all")], ["application/json", JSON.stringify({ scope: "all" })], ["text/plain", "scope=all"], ["application/octet-stream", "scope=all"], ["", "scope=all"], ["application/x-www-form-urlencoded-not", "scope=all"]];
  for (const [type, body] of not) {
    const r = await form(b, optOut, body, type);
    assert.equal(await r.text(), generic, "the answer is the same");
    await form(b, report, "reason=spam", type);
  }
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL"), count(b, "send_reports")], [0, 0, 0], "none of them did anything");
  const boundary = "----formboundary7";
  const multipart = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n--${boundary}--\r\n`;
  const malformed = [
    `--${boundary}\r\nX-Other: name="scope"\r\n\r\nall\r\n--${boundary}--\r\n`,
    `--${boundary}\r\nContent-Disposition: attachment; name="scope"\r\n\r\nall\r\n--${boundary}--\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="scope"\r\n\r\nall`,
  ];
  for (const body of malformed) await form(b, optOut, body, `multipart/form-data; boundary=${boundary}`);
  assert.equal(count(b, "mail_optouts"), 0, "a malformed multipart body asks for nothing");
  await form(b, optOut, multipart("scope", "all"), `multipart/form-data; boundary=${boundary}`);
  assert.equal(count(b, "mail_optouts"), 1, "a multipart form is a form");
  await form(b, report, multipart("reason", "spam"), `multipart/form-data; boundary=${boundary}`);
  assert.equal(count(b, "send_reports"), 1);
});

// ---------------------------------------------------------------------------------------------------- C8

type Variant = { name: string; setup: (b: SendBoot, ada: Person, address: string) => void };
const variants: Variant[] = [
  { name: "an ordinary address", setup: () => {} },
  { name: "an address that opted out", setup: (b, _ada, address) => { b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, address), nowIso()); } },
  { name: "an address whose account blocked the sender", setup: (b, ada, address) => { const m = person(b.app, { email: address, name: "Ben" }); b.app.db.run("INSERT INTO send_blocks (id, account_id, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'A', 'a@example.org', ?)", newId("sbk"), m.accountId, ada.accountId, nowIso()); } },
  { name: "an address over its ceiling", setup: (b, _ada, address) => { b.app.db.run("INSERT INTO send_reservations (recipient_key, at) VALUES (?, ?)", recipientKey(b.app, address), nowIso()); } },
];

test("C8: the busy answer counts what was accepted, so it is the same whatever became of the sends before it", async () => {
  const answers: unknown[] = [];
  for (const v of variants) {
    const b = await bootSend({ PURSS_SEND_DAILY_LIMIT: "100000", PURSS_SEND_NEW_ADDRESSES: "100000", PURSS_SEND_PER_ADDRESS: "1" });
    try {
      const ada = person(b.app, { name: "Ada" });
      const item = library(b.app, ada).itemIds[0]!;
      let n = 0;
      const accept = (address: string) => { clearRateLimit(`send:${ada.accountId}`); return acceptSend(b.app, ada, { requestId: `fill-${++n}-abcdefgh`, kind: "item", targetId: item, address }); };
      v.setup(b, ada, "target@example.org");
      for (let i = 0; i < SEND_ACCEPT_WINDOW_MAX - 1; i++) accept(`filler${i}@example.org`);
      const last = accept("target@example.org"); // the 500th, to the address in this variant
      assert.deepEqual(last, { ok: true }, `${v.name}: the last one that fits is accepted`);
      // Everything is decided now, and account mail is busy so that nothing is sent and the queue keeps what it was given.
      b.app.db.run("INSERT INTO mail_queue (id, kind, account_id, sealed, created_at, next_attempt_at) VALUES ('mlq_hold', 'verify', NULL, 'x', ?, ?)", nowIso(), nowIso());
      for (let pass = 0; pass < 12; pass++) dispatchPending(b.app);
      const next = await b.send(ada, { targetId: item, address: "someone.else@example.org" });
      const again = await b.send(ada, { targetId: item, address: "target@example.org" });
      answers.push([v.name, next.status, next.json.error.code, next.json.error.message, [...next.headers.entries()].filter(([k]) => k === "retry-after").length, again.status]);
    } finally { await b.close(); }
  }
  assert.deepEqual(answers.map((a) => (a as unknown[]).slice(1)), variants.map(() => [503, "send_busy", errors.busy, 1, 503]), "every variant is told the same: busy");
});

// ---------------------------------------------------------------------------------------------------- C12, C14, C15

test("C12: every unhandled Send notification is listed, however many there are", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  for (let i = 0; i < 201; i++) {
    const card = newId("crd");
    b.app.db.run("INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, created_at, expires_at) VALUES (?, ?, ?, 'item', '{}', 'Ada', 'ada@example.org', ?, ?)", card, ben.accountId, `snd_${String(i).padStart(26, "0")}`, nowIso(), new Date(Date.now() + 86400_000).toISOString());
    b.app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, data, created_at) VALUES (?, ?, 'sent', 't', ?, ?, ?)", newId("ntf"), ben.accountId, `sent:${i}`, JSON.stringify({ cardId: card }), new Date(Date.now() - 1000 * (300 - i)).toISOString());
  }
  for (let n = 0; n < 60; n++) b.app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at) VALUES (?, ?, 'arrivals', 'New', ?, ?)", `ntf_fill${n}`, ben.accountId, `fill:${n}`, new Date(Date.now() + 1000 + n).toISOString());
  const listed = listNotifications(b.app, ben);
  assert.equal(listed.filter((n) => n.kind === "sent").length, 201, "all of them, though only 50 others are");
  assert.ok(listed.slice(0, 201).every((n) => n.kind === "sent" && n.pinned), "and first");
  assert.equal(listed.length, 251);
});

test("C14: a report's origin is its own column: a card report whose reporter has gone is still a card report, and doesn't stand in for the email's", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const admin = person(b.app, { admin: true, name: "Root" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const cardId = (await b.api(ben.session, "GET", "/api/sends/cards")).json[0].id as string;
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${cardId}/report`, { reason: "spam" })).status, 200);
  removeAccount(b.app, ben.accountId);
  assert.equal(b.app.db.get<{ origin: string; reporter_account_id: string | null }>("SELECT origin, reporter_account_id FROM send_reports")!.reporter_account_id, null, "the reporter has gone");
  // The email still has its own report, and the card's is not mistaken for it.
  const report = /https:\/\/purss\.example\.org(\/send\/report\/[\w.-]+)/.exec(b.box.sent[0]!.text)![1]!;
  await form(b, report, "reason=harassment");
  await form(b, report, "reason=harassment");
  assert.deepEqual(b.app.db.all<{ origin: string }>("SELECT origin FROM send_reports ORDER BY created_at, id").map((r) => r.origin).sort(), ["card", "email"]);
  assert.deepEqual((await b.api(admin.session, "GET", "/api/admin/send-reports")).json.map((r: { via: string }) => r.via).sort(), ["card", "email"], "and the administrator is told which came from where");
});

test("C15: past the bound no card is made and the email still goes; the bound is the one an export and an import hold to, and an export that must leave any out says so in its manifest", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const insert = (n: number) => b.app.db.run("INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, created_at, expires_at) VALUES (?, ?, ?, 'item', ?, 'Ada', 'ada@example.org', ?, ?)",
    `crd_${String(n).padStart(26, "0")}`, ben.accountId, `snd_${String(n).padStart(26, "0")}`, JSON.stringify({ kind: "item", title: `Card ${n}`, summary: null, itemKind: null, url: `https://example.org/p/${n}`, host: "example.org", source: null, followAddress: null, publishedAt: null, curator: null }), new Date(Date.now() - n * 1000).toISOString(), new Date(Date.now() + 86400_000).toISOString());
  for (let n = 0; n < SEND_CARDS_MAX - 1; n++) insert(n);
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards WHERE account_id = ?", ben.accountId), SEND_CARDS_MAX, "the last card that fits is made");
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards WHERE account_id = ?", ben.accountId), SEND_CARDS_MAX, "past it none is");
  assert.equal(count(b, "notifications WHERE kind = 'sent' AND account_id = ?", ben.accountId), 1, "and no notification");
  assert.deepEqual(b.box.sent.map((m) => m.to), ["ben@example.org", "ben@example.org"], "but both emails went");

  // An export that has to leave some out (more rows than the bound, which dispatch and import never make) says so.
  const parts: string[] = [];
  const exported = async () => { parts.length = 0; await streamExport(b.app, ben, (c) => { parts.push(c); }); return JSON.parse(parts.join("")); };
  assert.equal((await exported()).manifest.leftOut, undefined, "nothing left out, nothing said");
  insert(5000); insert(5001);
  const doc = await exported();
  assert.equal(doc.sendCards.length, SEND_CARDS_MAX);
  assert.deepEqual(doc.manifest.leftOut, { sendPeople: 0, sendCards: 2 });
});
