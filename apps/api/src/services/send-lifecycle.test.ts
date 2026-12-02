import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { SEND_CARDS_MAX, SEND_PEOPLE_MAX, newId } from "@purss/domain";
import { bootSend, library, person, removeAccount } from "../send-testing.ts";
import { batch, entry, makeSource } from "../testing.ts";
import { applySyncBatch } from "./sync.ts";
import type { SendBoot } from "../send-testing.ts";
import { rowsMentioning } from "../deletion-testing.ts";
import { prepareSend, recipientKey, sendHold, sendOff, setSendHold } from "./send-keys.ts";
import { previewSend } from "./send-public.ts";
import { sha256 } from "../secrets.ts";
import { OPTIONAL_SECTION_NAMES, SECTION_NAMES, parseArchive, sha256Hex } from "./archive-format.ts";
import { applyImport, stageImport, streamExport } from "./portability.ts";
import { blockSender, getCard, reportCard } from "./send-cards.ts";
import { nowIso } from "../http.ts";
import { openDatabase } from "../db/database.ts";
import { createBackup } from "../../../../scripts/backup.ts";
import { restoreBackup } from "../../../../scripts/restore.ts";
import { loadConfig } from "../config.ts";
import { SEND_ENV } from "../send-testing.ts";
import { server } from "@purss/translations/server";
import { EventEmitter } from "node:events";
import type { App } from "../app.ts";

const count = (b: SendBoot, sql: string, ...p: string[]) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...p)!.n;
const SEND_TABLES = ["send_attempts", "sends", "send_queue", "send_people", "send_blocks", "send_reports", "send_pauses", "send_refusals", "received_cards", "mail_optouts"];

const remove = (b: SendBoot, accountId: string) => removeAccount(b.app, accountId);

test("deleting a sender: nothing pending goes, its links stop, its rows go, and what others received stays theirs", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const item = library(b.app, ada, { posts: 3 }).itemIds;
  await b.send(ada, { targetId: item[0]!, address: "ben@example.org" });
  await b.flush();
  const token = /app\/sent#([\w-]+)/.exec(b.box.sent[0]!.text)![1]!;
  const card = (await b.api(ben.session, "GET", "/api/sends/cards")).json[0];
  assert.equal(card.canBlock, true);
  b.sendNow(ada, { targetId: item[1]!, address: "cy@example.org" }); // still pending when she goes
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token })).status, 200);
  b.app.db.run("INSERT INTO mail_optouts (recipient_key, send_id, created_at) VALUES (?, ?, ?)", recipientKey(b.app, "cy@example.org"), b.app.db.get<{ id: string }>("SELECT id FROM sends WHERE sender_account_id = ? LIMIT 1", ada.accountId)!.id, nowIso());
  await b.send(ada, { targetId: item[2]!, address: "dee@example.org" });
  await b.api(ada.session, "PUT", "/api/sends/people/remember", { remember: true });

  // And one of her messages decided but still waiting in the queue.
  b.app.db.run("INSERT INTO send_queue (id, send_id, sealed, state, created_at, next_attempt_at) SELECT 'sqm_waiting', id, 'x', 'queued', ?, ? FROM sends WHERE sender_account_id = ? LIMIT 1", nowIso(), nowIso(), ada.accountId);
  assert.equal(count(b, "send_queue"), 1);
  const before = b.box.sent.length;
  remove(b, ada.accountId);
  for (const table of SEND_TABLES) assert.deepEqual(b.app.db.all(`SELECT * FROM ${table}`).filter((r) => JSON.stringify(r).includes(ada.accountId)), [], `${table} has nothing of hers`);
  assert.equal(count(b, "send_queue"), 0);
  assert.equal(count(b, "sends"), 0, "what she sent is gone, pending or not");
  await b.flush();
  assert.equal(b.box.sent.length, before, "nothing pending went out after she left");
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token })).status, 404, "her link stops");
  assert.equal(b.app.db.get<{ send_id: string | null }>("SELECT send_id FROM mail_optouts")!.send_id, null, "an opt-out stays, no longer tied to her");
  // Ben's own copy of her card is not hers to take back; there is no one left to block or report.
  const kept = (await b.api(ben.session, "GET", "/api/sends/cards")).json;
  assert.deepEqual([kept.length, kept[0].card.title, kept[0].sender.name, kept[0].canBlock, kept[0].canReport], [1, "Tidal flats part 1", "Ada", false, false]);
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${card.id}/block`)).status, 409);
});

test("deleting a recipient: cards, blocks and remembered addresses go; an address's opt-out stays", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada", email: "ada@example.org" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const [one, two] = library(b.app, ada).itemIds as [string, string];
  await b.send(ada, { targetId: one, address: "ben@example.org" });
  await b.flush();
  const cardId = (await b.api(ben.session, "GET", "/api/sends/cards")).json[0].id as string;
  await b.send(ben, { targetId: library(b.app, ben).itemIds[0]!, address: "ada@example.org" });
  await b.flush();
  b.app.db.run("INSERT INTO send_blocks (id, account_id, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'A', 'a@example.org', ?)", newId("sbk"), ben.accountId, ada.accountId, nowIso());
  b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, "ben@example.org"), nowIso());
  assert.ok(getCard(b.app, ben, cardId));
  remove(b, ben.accountId);
  for (const table of SEND_TABLES) assert.deepEqual(b.app.db.all(`SELECT * FROM ${table}`).filter((r) => JSON.stringify(r).includes(ben.accountId)), [], `${table} has nothing of his`);
  assert.equal(count(b, "received_cards WHERE account_id = ?", ben.accountId), 0);
  assert.equal(count(b, "send_people WHERE account_id = ?", ben.accountId), 0);
  assert.equal(count(b, "mail_optouts"), 1, "the address's opt-out is not his account's, and stays");
  assert.deepEqual(rowsMentioning(b.app, [ben.accountId]).filter((r) => SEND_TABLES.some((t) => r.startsWith(t + "."))), []);
  // Ada's sends to him are still hers, and go nowhere now.
  await b.send(ada, { targetId: two, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards"), 1, "only the card he made for her remains, and it is hers");
});

/** The export as text and as a document; `during` runs once, after the first chunk has gone out. */
const exported = async (app: App, p: Parameters<typeof streamExport>[1], during?: () => void) => {
  const parts: string[] = [];
  let first = true;
  await streamExport(app, p, (c) => { parts.push(c); if (first && during) { first = false; during(); } });
  const text = parts.join("");
  return { text, doc: JSON.parse(text) };
};
/** Recompute the manifest after a test edits a section, as a hostile or foreign producer could. */
function rebuild(doc: any): any {
  const sections: Record<string, { count: number; sha256: string }> = {};
  for (const n of [...SECTION_NAMES, ...OPTIONAL_SECTION_NAMES]) if (doc[n] !== undefined) sections[n] = { count: Array.isArray(doc[n]) ? doc[n].length : 1, sha256: sha256Hex(JSON.stringify(doc[n])) };
  return { ...doc, manifest: { algorithm: "sha256", sections } };
}

test("export holds the remembered addresses and the cards, with no token, key or id of anyone else's; import makes no mail, no notification and no card rights", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const lib = library(b.app, ada, { posts: 2 });
  for (const to of ["ben@example.org", "cy@example.org"]) { await b.send(ada, { targetId: lib.itemIds[0]!, address: to, note: "Do read" }); await b.flush(); }
  await b.send(ada, { targetId: lib.itemIds[1]!, address: "ben@example.org" });
  await b.flush();
  const [first] = (await b.api(ben.session, "GET", "/api/sends/cards")).json;
  await b.api(ben.session, "POST", `/api/sends/cards/${first.id}/handle`);

  const sender = await exported(b.app, ada);
  assert.deepEqual(sender.doc.sendPeople.map((p: any) => p.address).sort(), ["ben@example.org", "cy@example.org"]);
  assert.equal(sender.doc.sendCards, undefined, "she received nothing");
  const recipient = await exported(b.app, ben);
  assert.equal(recipient.doc.sendCards.length, 2);
  assert.deepEqual(recipient.doc.sendCards[0].sender, { name: "Ada", address: ada.email });
  assert.deepEqual(Object.keys(recipient.doc.sendCards[0]).sort(), ["card", "expiresAt", "handledAt", "note", "receivedAt", "sender"]);
  parseArchive(recipient.doc);
  parseArchive(sender.doc);
  const token = /app\/sent#([\w-]+)/.exec(b.box.sent[0]!.text)![1]!;
  for (const text of [sender.text, recipient.text]) {
    for (const forbidden of [token, ada.accountId, ben.accountId, "snd_", "crd_", "send-key", "token_hash", "recipient_key", "sealed"]) assert.ok(!text.includes(forbidden), `the export holds no ${forbidden}`);
  }
  assert.ok(recipient.doc.omitted.includes(server.api.archiveFormat.sendExported));

  // Into another installation, as a new person.
  const other = await bootSend();
  t.after(other.close);
  const zed = person(other.app, { name: "Zed", email: "zed@example.org" });
  const preview = stageImport(other.app, zed, rebuild({ ...recipient.doc, sendPeople: sender.doc.sendPeople }));
  const result = applyImport(other.app, zed, preview.token);
  assert.deepEqual([result.created.sendPeople, result.created.sendCards], [2, 2]);
  assert.equal(other.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'sent'")!.n, 0, "no notification");
  assert.deepEqual([other.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM send_queue")!.n, other.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sends")!.n], [0, 0], "no mail, no send");
  await other.flush();
  assert.equal(other.box.sent.length, 0);
  const cards = (await other.api(zed.session, "GET", "/api/sends/cards?all=1")).json;
  assert.deepEqual([cards.length, cards.map((c: any) => [c.canBlock, c.canReport])], [2, [[false, false], [false, false]]]);
  assert.ok(cards.some((c: any) => c.handledAt === null) && cards.some((c: any) => c.handledAt !== null), "handled stays handled");
  assert.throws(() => blockSender(other.app, zed, cards[0].id), (e: any) => e.status === 409);
  assert.throws(() => reportCard(other.app, zed, cards[0].id, { reason: "spam", details: "" }), (e: any) => e.status === 409);
  assert.equal((await other.api(zed.session, "POST", `/api/sends/cards/${cards[0].id}/handle`)).status, 200, "it can still be dealt with");
  assert.equal((await other.api(zed.session, "GET", "/api/sends/people")).json.people.length, 2);
});

test("a hostile archive's cards are cleaned and their addresses checked again; remembered addresses obey the preference; only a few come in", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const zed = person(b.app, { name: "Zed", email: "zed@example.org" });
  const empty = await exported(b.app, zed);
  const card = (over: Record<string, unknown>, secondsAgo = 0) => ({
    card: { kind: "item", title: "Title \u202Egnp.exe", summary: "x".repeat(900), itemKind: "article", url: "https://example.org/post#frag", host: "evil.example", source: { title: "Src", hue: 10, initials: "SR" }, followAddress: "bridge:telegram/x", publishedAt: "not a date", ...over },
    sender: { name: "Mallory\u202E", address: "m@example.org" }, note: "n", receivedAt: new Date(Date.now() - secondsAgo * 1000).toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), handledAt: null,
  });
  const doc = rebuild({
    ...empty.doc,
    sendPeople: [{ address: "good@example.org", lastSentAt: nowIso() }, { address: "x@y\r\nBcc: spy@example.org", lastSentAt: nowIso() }, { address: "Good@Example.org", lastSentAt: "never" }],
    sendCards: [
      card({}, 10), card({ url: "http://localhost:8940/x?key=abc" }, 5), card({ title: "\u202E" }), { ...card({}), sender: { name: "N", address: "not an address" } },
      { ...card({ title: "Old" }), expiresAt: "2001-01-01T00:00:00.000Z" },
      // A card of a kind this server doesn't send (a file from before sources and published pages stopped being sent, or from another server) is left out and counted; it doesn't stop the file.
      card({ kind: "publication", curator: "Ada", targetKind: "basket", url: "https://example.org/p/shelf" }), card({ kind: "source", itemKind: null, source: null, url: "https://example.org/", followAddress: "https://example.org/feed.xml" }), card({ kind: "something-new" }),
    ],
  });
  const result = applyImport(b.app, zed, stageImport(b.app, zed, doc).token);
  assert.deepEqual([result.created.sendPeople, result.created.sendCards], [1, 2]);
  assert.equal(result.leftOut.sendCards, 6, "the cards of kinds that aren't sent are counted with the others that were left out");
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM received_cards WHERE kind <> 'item'")!.n, 0);
  const rows = b.app.db.all<{ snapshot: string; sender_name: string; send_id: string | null }>("SELECT snapshot, sender_name, send_id FROM received_cards ORDER BY created_at, id");
  const [a, c] = rows.map((r) => JSON.parse(r.snapshot));
  assert.deepEqual([a.title, a.url, a.host, a.followAddress, a.publishedAt, a.summary.length <= 280], ["Title gnp.exe", "https://example.org/post", "example.org", null, null, true]);
  assert.deepEqual([c.url, c.host], [null, null], "a local address with a key is no link");
  assert.ok(rows.every((r) => r.send_id === null && !/[\u202E]/.test(r.sender_name)));

  // Remembering off: an archive can't turn it back on or fill the list.
  const off = person(b.app, { name: "Off", email: "off@example.org" });
  await b.api(off.session, "PUT", "/api/sends/people/remember", { remember: false });
  const offResult = applyImport(b.app, off, stageImport(b.app, off, doc).token);
  assert.equal(offResult.created.sendPeople, 0);
  assert.equal(b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM send_people WHERE account_id = ?", off.accountId)!.n, 0);
});

const insertPerson = (b: SendBoot, accountId: string, n: number) => b.app.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES (?, ?, ?, ?)", `spl_${String(n).padStart(26, "0")}`, accountId, `friend${n}@example.org`, new Date(Date.now() - n * 1000).toISOString());
const insertCard = (b: SendBoot, accountId: string, n: number) => b.app.db.run("INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, created_at, expires_at) VALUES (?, ?, ?, 'item', ?, 'Ada', 'ada@example.org', ?, ?)",
  `crd_${String(n).padStart(26, "0")}`, accountId, `snd_${String(n).padStart(26, "0")}`, JSON.stringify({ kind: "item", title: `Card ${n}`, summary: null, itemKind: "article", url: `https://example.org/p/${n}`, host: "example.org", source: null, followAddress: null, publishedAt: null }), new Date(Date.now() - n * 1000).toISOString(), new Date(Date.now() + 86400_000).toISOString());

test("the export reads Send's sections inside its snapshot: nothing added or removed meanwhile shows in it", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  for (let n = 0; n < 5; n++) { insertPerson(b, ben.accountId, n); insertCard(b, ben.accountId, n); }
  // A big item so the export has flushed a chunk (and the test's writer runs) before it reaches Send's sections.
  makeSource(b.app, ben, "Big", "feed/big");
  applySyncBatch(b.app, ben.engineUserId, batch([entry("feed/big", { title: "Big post", contentHtml: `<p>${"words ".repeat(40_000)}</p>` })]));
  const doc = (await exported(b.app, ben, () => { insertPerson(b, ben.accountId, 100); insertCard(b, ben.accountId, 100); b.app.db.run("DELETE FROM send_people WHERE address = 'friend0@example.org'"); })).doc;
  assert.deepEqual(doc.sendPeople.map((p: any) => p.address).sort(), [0, 1, 2, 3, 4].map((n) => `friend${n}@example.org`), "as the snapshot saw them");
  assert.equal(doc.sendCards.length, 5);
  assert.ok(b.app.db.get("SELECT 1 FROM send_people WHERE address = 'friend100@example.org'") && !b.app.db.get("SELECT 1 FROM send_people WHERE address = 'friend0@example.org'"), "the live list did change meanwhile");
});

test("export and import hold to the same bounds: all of a full set goes out and comes back, and what an import leaves out is counted", async (t) => {
  const full = await bootSend();
  t.after(full.close);
  const zed = person(full.app, { name: "Zed", email: "zed@example.org" });
  for (let n = 0; n < SEND_PEOPLE_MAX + 20; n++) insertPerson(full, zed.accountId, n);
  for (let n = 0; n < SEND_CARDS_MAX; n++) insertCard(full, zed.accountId, n);
  const big = (await exported(full.app, zed)).doc;
  assert.deepEqual([big.sendPeople.length, big.sendCards.length], [SEND_PEOPLE_MAX, SEND_CARDS_MAX], "the export holds what the list holds, to the bound");
  const into = await bootSend();
  t.after(into.close);
  const yan = person(into.app, { name: "Yan", email: "yan@example.org" });
  const result = applyImport(into.app, yan, stageImport(into.app, yan, rebuild(big)).token);
  assert.deepEqual([result.created.sendPeople, result.created.sendCards, result.leftOut], [SEND_PEOPLE_MAX, SEND_CARDS_MAX, { sendPeople: 0, sendCards: 0 }], "all of it comes back, none of it left out");
  assert.equal(count(into, "received_cards WHERE account_id = ?", yan.accountId), SEND_CARDS_MAX);

  // Nothing is dropped without being counted: what is not an address or a card, or has expired, or doesn't fit.
  const card = (title: string, over: Record<string, unknown> = {}) => ({
    card: { kind: "item", title, summary: null, itemKind: null, url: "https://example.org/x", host: "example.org", source: null, followAddress: null, publishedAt: null },
    sender: { name: "Ada", address: "ada@example.org" }, note: null, receivedAt: nowIso(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), handledAt: null, ...over,
  });
  const odd = rebuild({ ...(await exported(into.app, yan)).doc, sendPeople: [{ address: "fine@example.org", lastSentAt: nowIso() }, { address: "not an address", lastSentAt: nowIso() }],
    sendCards: [card("Fine"), card("‮"), { ...card("Bad sender"), sender: { name: "A", address: "nope" } }, card("Old", { expiresAt: "2001-01-01T00:00:00.000Z" })] });
  const fresh = person(into.app, { name: "Fresh", email: "fresh@example.org" });
  const oddResult = applyImport(into.app, fresh, stageImport(into.app, fresh, odd).token);
  assert.deepEqual([oddResult.created.sendPeople, oddResult.created.sendCards, oddResult.leftOut], [1, 1, { sendPeople: 1, sendCards: 3 }]);
});

test("past the card bound no card is made and the email still goes; an export that must leave cards out says so in its manifest", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  for (let n = 0; n < SEND_CARDS_MAX - 1; n++) insertCard(b, ben.accountId, n);
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards WHERE account_id = ?", ben.accountId), SEND_CARDS_MAX, "the last card that fits is made");
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards WHERE account_id = ?", ben.accountId), SEND_CARDS_MAX, "past it none is");
  assert.equal(count(b, "notifications WHERE kind = 'sent' AND account_id = ?", ben.accountId), 1, "and no notification");
  assert.deepEqual(b.box.sent.map((m) => m.to), ["ben@example.org", "ben@example.org"], "but both emails went");

  // An export that has to leave some out (more rows than the bound, which dispatch and import never make) says so.
  assert.equal((await exported(b.app, ben)).doc.manifest.leftOut, undefined, "nothing left out, nothing said");
  insertCard(b, ben.accountId, 5000);
  insertCard(b, ben.accountId, 5001);
  const doc = (await exported(b.app, ben)).doc;
  assert.equal(doc.sendCards.length, SEND_CARDS_MAX);
  assert.deepEqual(doc.manifest.leftOut, { sendPeople: 0, sendCards: 2 });
});

test("Send's key: made at the first start, fingerprinted; a key that changes or goes missing puts Send on hold, and an administrator clears it", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const keyFile = path.join(b.app.config.secretsDir, "send-key");
  assert.ok(existsSync(keyFile));
  const fp = b.app.db.get<{ value: string }>("SELECT value FROM installation WHERE key = 'send_key_fingerprint'")!.value;
  prepareSend(b.app);
  assert.equal(sendHold(b.app), null, "the same key again is no change");
  assert.equal(b.app.db.get<{ value: string }>("SELECT value FROM installation WHERE key = 'send_key_fingerprint'")!.value, fp);

  const admin = person(b.app, { admin: true, name: "Root" });
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  // A different key: every opt-out would silently be forgotten, so Send stops.
  writeFileSync(keyFile, "a-different-key-entirely\n");
  prepareSend(b.app);
  assert.equal(sendHold(b.app)!.reason, "key_changed");
  assert.equal(sendOff(b.app), "hold");
  const refused = await b.send(ada, { targetId: item, address: "ben@example.org" });
  assert.deepEqual([refused.status, refused.json.error.code], [403, "send_hold"]);
  assert.equal((await b.api(ada.session, "POST", "/api/admin/sends/hold/clear")).status, 403, "only an administrator clears it");
  assert.equal((await b.api(person(b.app, { admin: true, authAgeSeconds: 3600 }).session, "POST", "/api/admin/sends/hold/clear")).json.error.code, "step_up", "and with a recent sign-in");
  const overview = (await b.api(admin.session, "GET", "/api/admin/sends")).json;
  assert.deepEqual([overview.hold.reason, overview.enabled, overview.mailConfigured], ["key_changed", true, true]);
  assert.deepEqual((await b.api(admin.session, "POST", "/api/admin/sends/hold/clear")).json, { ok: true, dropped: { messages: 0 } }, "nothing was waiting, so nothing is dropped");
  assert.equal(sendHold(b.app), null);
  assert.equal((await b.send(ada, { targetId: item, address: "ben@example.org" })).status, 200);
  assert.equal((await b.api(admin.session, "POST", "/api/admin/sends/hold/clear")).status, 409, "nothing left to clear");
  assert.ok(b.app.db.get("SELECT 1 FROM audit_events WHERE action = 'send_hold_clear'"));

  // The key gone while an opt-out exists: no new key is made, which would forget it.
  b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES ('k', ?)", nowIso());
  rmSync(keyFile);
  prepareSend(b.app);
  assert.equal(sendHold(b.app)!.reason, "key_missing");
  assert.ok(!existsSync(keyFile), "not remade behind anyone's back");
  assert.equal(sendOff(b.app), "hold");
  assert.deepEqual((await b.api(admin.session, "POST", "/api/admin/sends/hold/clear")).json, { ok: true, dropped: { messages: 0 } });
  assert.ok(existsSync(keyFile), "a new key once an administrator has said so");
  assert.equal(count(b, "mail_optouts"), 1, "an opt-out is never deleted by clearing a hold: its row stays, and matches again if the original key comes back");

  // No history at all: a first key, no hold.
  const fresh = await bootSend();
  t.after(fresh.close);
  assert.equal(sendHold(fresh.app), null);
  rmSync(path.join(fresh.app.config.secretsDir, "send-key"));
  fresh.app.db.run("DELETE FROM installation WHERE key = 'send_key_fingerprint'");
  prepareSend(fresh.app);
  assert.equal(sendHold(fresh.app), null);
  assert.ok(existsSync(path.join(fresh.app.config.secretsDir, "send-key")));
});

test("a restore drops what was waiting to go and puts Send on hold until an administrator clears it", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const [one, two] = library(b.app, ada).itemIds as [string, string];
  await b.send(ada, { targetId: one, address: "ben@example.org" });
  await b.flush();
  b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, "ben@example.org"), nowIso());
  b.app.db.run("INSERT INTO send_queue (id, send_id, sealed, state, created_at, next_attempt_at) SELECT 'sqm_waiting', id, 'x', 'queued', ?, ? FROM sends LIMIT 1", nowIso(), nowIso());
  b.sendNow(ada, { targetId: two, address: "cy@example.org" });
  assert.equal(count(b, "sends WHERE state = 'pending'"), 1);

  const scratch = mkdtempSync(path.join(os.tmpdir(), "purss-send-restore-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { dir } = await createBackup({ dataDir: b.app.config.dataDir, outDir: path.join(scratch, "out"), now: new Date("2026-11-03T12:00:00.000Z") });
  const target = path.join(scratch, "restored");
  mkdirSync(target);
  const report = await restoreBackup({ backupDir: dir, dataDir: target });
  assert.deepEqual(report.sendDropped, { queued: 1, pending: 1 });

  const db = openDatabase(path.join(target, "product.db"));
  t.after(() => db.close());
  assert.equal(JSON.parse(db.get<{ value: string }>("SELECT value FROM installation WHERE key = 'send_hold'")!.value).reason, "restore");
  assert.deepEqual([db.get<{ n: number }>("SELECT COUNT(*) AS n FROM send_queue")!.n, db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE state = 'pending'")!.n], [0, 0]);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mail_optouts")!.n, 1, "what was recorded stays");

  // Started on the restored data (without its secrets), Send is off and says so; clearing makes a key and sends again.
  const app: App = { db, config: loadConfig({ ...SEND_ENV, PURSS_DATA_DIR: target }), events: new EventEmitter(), serviceToken: "x" };
  prepareSend(app);
  assert.equal(sendHold(app)!.reason, "restore", "the first reason is kept");
  assert.equal(sendOff(app), "hold");
});

test("a restore does everything to a staged copy, which becomes product.db in one rename, so an interrupted restore leaves nothing to start; and every old link stops", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const [one, two] = library(b.app, ada).itemIds as [string, string];
  await b.send(ada, { targetId: one, address: "ben@example.org" });
  await b.flush();
  const oldToken = /app\/sent#([\w-]+)/.exec(b.box.sent[0]!.text)![1]!;
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: oldToken })).status, 200);
  b.sendNow(ada, { targetId: two, address: "cy@example.org" });

  const scratch = mkdtempSync(path.join(os.tmpdir(), "purss-send-staged-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { dir } = await createBackup({ dataDir: b.app.config.dataDir, outDir: path.join(scratch, "out"), now: new Date("2026-11-03T12:00:00.000Z") });
  const target = path.join(scratch, "restored");
  mkdirSync(target);

  // Stopped at the last step before it becomes the product database: what is there is not runnable, and what is staged is already held, emptied and cut off.
  const reached: { productDb: boolean; hold: string | null; queued: number; pending: number; tokenUnchanged: boolean }[] = [];
  await assert.rejects(restoreBackup({
    backupDir: dir, dataDir: target,
    afterStaged: (file) => {
      const staged = new DatabaseSync(file, { readOnly: true });
      try {
        reached.push({
          productDb: existsSync(path.join(target, "product.db")),
          hold: (staged.prepare("SELECT value FROM installation WHERE key = 'send_hold'").get() as { value: string } | undefined)?.value ?? null,
          queued: (staged.prepare("SELECT COUNT(*) AS n FROM send_queue").get() as { n: number }).n,
          pending: (staged.prepare("SELECT COUNT(*) AS n FROM sends WHERE state = 'pending'").get() as { n: number }).n,
          tokenUnchanged: !!staged.prepare("SELECT 1 FROM sends WHERE token_hash = ?").get(sha256(oldToken)),
        });
      } finally { staged.close(); }
      throw new Error("stopped here");
    },
  } as Parameters<typeof restoreBackup>[0]), /stopped here/);
  assert.equal(reached.length, 1, "the restore reached the staged copy");
  const seen = reached[0]!;
  assert.deepEqual({ ...seen, hold: seen.hold !== null }, { productDb: false, hold: true, queued: 0, pending: 0, tokenUnchanged: false }, "no product.db yet; held; no waiting message or send; the old link's token is gone");
  assert.equal(JSON.parse(seen.hold!).reason, "restore");
  assert.deepEqual(readdirSync(target), [], "and a restore that stopped leaves nothing behind: no product.db, no staged copy");

  // Done: the old link opens nothing.
  await restoreBackup({ backupDir: dir, dataDir: target });
  assert.deepEqual(readdirSync(target).filter((n) => n.startsWith("product.db")).sort(), ["product.db"], "only the database, no log or staged file");
  const restored = openDatabase(path.join(target, "product.db"));
  t.after(() => restored.close());
  const app: App = { db: restored, config: loadConfig({ ...SEND_ENV, PURSS_DATA_DIR: target }), events: new EventEmitter(), serviceToken: "x" };
  assert.throws(() => previewSend(app, oldToken), (e: any) => e.status === 404);
  assert.equal(JSON.parse(restored.get<{ value: string }>("SELECT value FROM installation WHERE key = 'send_hold'")!.value).reason, "restore");
});

test("clearing a hold on a changed key drops the waiting mail made under the old one and says so, and never an opt-out or a block; with the original key back it drops nothing, unless the hold is a restore", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const admin = person(b.app, { admin: true, name: "Root" });
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  const keyFile = path.join(b.app.config.secretsDir, "send-key");
  const clear = async () => (await b.api(admin.session, "POST", "/api/admin/sends/hold/clear")).json;
  const stage = async (address: string) => {
    // A message decided and waiting in the queue, a send not yet decided, and what the key's HMACs hold.
    b.sendNow(ada, { targetId: item, address });
    b.app.db.run("INSERT INTO send_queue (id, send_id, sealed, state, created_at, next_attempt_at) SELECT ?, id, 'x', 'queued', ?, ? FROM sends WHERE state = 'pending' LIMIT 1", `sqm_${address.slice(0, 3)}`, nowIso(), new Date(Date.now() + 86400_000).toISOString());
    b.sendNow(ada, { targetId: item, address: `second-${address}` });
    b.app.db.run("INSERT OR REPLACE INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, address), nowIso());
    b.app.db.run("INSERT OR REPLACE INTO send_blocks (id, recipient_key, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'A', 'a@example.org', ?)", newId("sbk"), recipientKey(b.app, address), ada.accountId, nowIso());
  };

  // A different key: what waits carries links sealed under the old one and goes; the opt-outs and blocks by address stay, though they can't match until the old key is back.
  await stage("one@example.org");
  writeFileSync(keyFile, "a-different-key-entirely\n");
  prepareSend(b.app);
  assert.equal(sendHold(b.app)!.reason, "key_changed");
  assert.deepEqual(await clear(), { ok: true, dropped: { messages: 3 } }, "the queued message and the two sends not yet decided");
  assert.deepEqual([count(b, "send_queue"), count(b, "sends WHERE state = 'pending'"), count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL")], [0, 0, 1, 1], "the opt-out and the block are still there");

  // The original key put back: nothing is dropped, the queue and the opt-outs stay.
  b.app.db.run("DELETE FROM sends");
  b.app.db.run("DELETE FROM mail_optouts");
  b.app.db.run("DELETE FROM send_blocks WHERE recipient_key IS NOT NULL");
  await stage("two@example.org");
  const before = [count(b, "send_queue"), count(b, "sends WHERE state = 'pending'")];
  const current = readFileSync(keyFile, "utf8");
  writeFileSync(keyFile, "yet-another-key\n");
  prepareSend(b.app);
  assert.equal(sendHold(b.app)!.reason, "key_changed");
  writeFileSync(keyFile, current); // the key the database remembers is back
  assert.deepEqual(await clear(), { ok: true, dropped: { messages: 0 } });
  assert.deepEqual([count(b, "send_queue"), count(b, "sends WHERE state = 'pending'"), count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL")], [before[0], before[1], 1, 1]);

  // A restore's hold drops what was waiting even with the key as it was, and keeps the opt-outs.
  setSendHold(b.app, "restore");
  assert.deepEqual(await clear(), { ok: true, dropped: { messages: before[0]! + before[1]! } });
  assert.deepEqual([count(b, "send_queue"), count(b, "sends WHERE state = 'pending'"), count(b, "mail_optouts")], [0, 0, 1]);
});
