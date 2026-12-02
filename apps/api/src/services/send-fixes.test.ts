import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { bootSend, library, person, removeAccount } from "../send-testing.ts";
import type { SendBoot } from "../send-testing.ts";
import { batch, entry, makeSource } from "../testing.ts";
import { applySyncBatch } from "./sync.ts";
import { nowIso } from "../http.ts";
import { sendableLink } from "./send-targets.ts";
import { breakLinks } from "./send-text.ts";
import { setSendHold } from "./send-keys.ts";
import { SEND_ACCEPT_WINDOW_MAX, purgeSends } from "./sends.ts";
import { sendTick } from "./send-dispatch.ts";
import { diskOverride } from "./storage.ts";
import { listNotifications, pruneNotifications } from "./notifications.ts";
import { exportSendCards } from "./send-lifecycle.ts";
import { OPTIONAL_SECTION_NAMES, SECTION_NAMES, sha256Hex } from "./archive-format.ts";
import { applyImport, stageImport, streamExport } from "./portability.ts";
import { server } from "@purss/translations/server";
import { SEND_CARDS_MAX, SEND_PEOPLE_MAX } from "@purss/domain";

const errors = server.send.errors;
const count = (b: SendBoot, sql: string, ...p: string[]) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...p)!.n;
const form = (b: SendBoot, path: string, body: string) => fetch(b.server.base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
const links = (text: string) => ({
  optOut: /https:\/\/purss\.example\.org(\/send\/optout\/[\w.-]+)/.exec(text)![1]!,
  report: /https:\/\/purss\.example\.org(\/send\/report\/[\w.-]+)/.exec(text)![1]!,
});

// ---------------------------------------------------------------------------------------------------- the request, its replay and its fingerprint

test("C2: the same request again is answered as before after a pause, a hold or a limit; another under its id is refused; a new id meets the rules", async (t) => {
  const b = await bootSend({ PURSS_SEND_DAILY_LIMIT: "1" });
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  const body = { requestId: "req-replay-0001", kind: "item", targetId: item, address: "ben@example.org", note: "Read this" };
  const first = await b.api(ada.session, "POST", "/api/sends", body);
  assert.deepEqual([first.status, first.json], [200, { ok: true }]);
  assert.equal((await b.send(ada, { targetId: item, address: "cy@example.org" })).status, 429, "the day's limit is used up");
  b.app.db.run("INSERT INTO send_pauses (sender_account_id, reason, paused_at) VALUES (?, 'r', ?)", ada.accountId, nowIso());
  setSendHold(b.app, "restore");

  const again = await b.api(ada.session, "POST", "/api/sends", body);
  assert.deepEqual([again.status, again.text], [200, first.text], "limited, paused and held, the same request is still answered as it was");
  const spelled = await b.api(ada.session, "POST", "/api/sends", { ...body, address: "  Ben@Example.org  ", extra: "not part of a send" });
  assert.equal(spelled.status, 200, "and so is the same request spelled differently, or with something added");
  for (const other of [{ address: "dee@example.org" }, { note: "Another note" }, { targetId: library(b.app, ada).itemIds[1]! }, { note: null }]) {
    const r = await b.api(ada.session, "POST", "/api/sends", { ...body, ...other });
    assert.deepEqual([r.status, r.json.error.message], [409, errors.requestChanged], JSON.stringify(other));
  }
  const fresh = await b.api(ada.session, "POST", "/api/sends", { ...body, requestId: "req-replay-0002" });
  assert.deepEqual([fresh.status, fresh.json.error.code], [403, "send_hold"], "a new request meets the rules as they are now");
  assert.equal((await b.api(null, "POST", "/api/sends", body)).status, 401, "after signing in, never before");
  assert.equal(count(b, "send_attempts"), 1);
});

test("C3: a request's fingerprint is an HMAC under the Send key, domain-separated, never a plain hash of its parts", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: "Ben@Example.org", note: "A note", requestId: "req-keyed-0001" });
  const stored = b.app.db.get<{ fingerprint: string }>("SELECT fingerprint FROM send_attempts")!.fingerprint;
  const parts = JSON.stringify(["item", item, "ben@example.org", "A note"]);
  assert.notEqual(stored, createHash("sha256").update(parts).digest("hex"), "not the plain hash anyone could try addresses against");
  const key = readFileSync(path.join(b.app.config.secretsDir, "send-key"), "utf8").trim();
  assert.equal(stored, createHmac("sha256", key).update(`send-request-v1\n${parts}`).digest("hex"));
  assert.notEqual(stored, createHmac("sha256", "another key").update(`send-request-v1\n${parts}`).digest("hex"), "and it depends on the key");
  assert.notEqual(stored, b.app.db.get<{ recipient_key: string }>("SELECT recipient_key FROM send_attempts")!.recipient_key, "and is not the address's own key");
});

// ---------------------------------------------------------------------------------------------------- what may be sent

test("C4: reserved and special-use names, a named credential of any length in a query or a decoded path, and a user name are not sendable", () => {
  const bad = [
    "https://news.example/story", "https://thing.test/x", "https://box.invalid/x", "https://abc.onion/x", "https://printer.lan/x", "https://wiki.corp/x", "https://nas.home.arpa/x", "https://host.local/x",
    "https://server.internal/x", "https://intranet/x", "http://localhost/x", "https://1.0.0.127.in-addr.arpa/x", "http://192.168.0.1/x", "http://[fe80::1]/x",
    "https://example.org/a?token=abc", "https://example.org/a?api_key=1", "https://example.org/a?password=x", "https://example.org/a?sig=ab", "https://example.org/a?session=12",
    "https://example.org/a?next=https%3A%2F%2Fother.org%2Fx%3Ftoken%3Dabc", "https://example.org/a%3Ftoken%3Dabc", "https://example.org/a/token=abc", "https://example.org/a;access_token=ab",
    "https://example.org/a%253Fsecret%253Dx", "https://user@example.org/x", "https://user:pw@example.org/x",
    // Credential names written in the decoded path, as segments or as name=value segments, however often they are encoded; paths that can't be decoded.
    "https://example.org/a/%74oken/abc", "https://example.org/a/%2574oken/abc", "https://example.org/a/token/ab", "https://example.org/secret/x", "https://example.org/a/%61pi_key/1",
    "https://example.org/a/%74oken%3Dab/x", "https://example.org/a/%GG/b", "https://example.org/a/%25252525252574oken/abc",
  ];
  for (const url of bad) assert.equal(sendableLink(url), null, url);
  const good = ["https://example.org/blog/token-ring-networks", "https://example.org/turkey/2024", "https://example.org/a/secrets-of-sleep", "https://example.org/post?page=2", "https://example.org/a/b-c?utm_source=news&id=12", "https://news.example.com/2026/story", "https://sub.example.org:8443/x#frag", "http://example.net/feed.xml", "https://example.org/tokens-and-keys-explained"];
  for (const url of good) assert.ok(sendableLink(url), url);
  assert.equal(sendableLink("https://sub.example.org:8443/x#frag"), "https://sub.example.org:8443/x");
});

test("C5: a word that could be read as an address is broken the way it is detected, under NFKC too, and a scheme is dropped", () => {
  const ZW = "\u200B";
  const linkable = /(?:[0-9a-f]{1,4}:(?:[0-9a-f]{1,4}:){1,6}[0-9a-f]{1,4}|::[0-9a-f]|\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.[a-z0-9]|\bmailto:\S|[a-z0-9-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]*:[0-9a-f:.]*\]|[^\s@]+@[a-z0-9-]+\.)/i;
  const inputs = [
    "see https://evil.example/login now", "(https://evil.com)", "\"www.evil.com\"", "<evil.com>", ".evil.com", "ｅｖｉｌ．ｃｏｍ", "evil。com", "evil｡com", "evil．com",
    "ｈｔｔｐｓ：／／evil.com", "192.168.0.1/admin", "1.1.1.1", "[::1]:8080/x", "[2001:db8::1]", "[https://localhost]", "[https://docs.purss.app]", "<https://evil.com>", "\u00ABhttps://evil.com\u00BB", "2001:4860:4860::8888", "::1", "fe80::1", "2001:db8:0:0:0:0:2:1", "JAVASCRIPT:alert(1)", "mailto:x@evil.com", "x@evil.com", "ftp://evil.com", "data:text/html,evil.com", "evil.com/path?x=1#y",
  ];
  for (const text of inputs) {
    const out = breakLinks(text);
    assert.ok(!linkable.test(out.normalize("NFKC").replace(/[。｡]/g, ".")), `${JSON.stringify(text)} left a readable address in ${JSON.stringify(out)}`);
    assert.ok(!/(?:https?|ftps?|mailto|javascript|data):/i.test(out.replaceAll(ZW, "").normalize("NFKC")), `${JSON.stringify(text)} kept its scheme`);
  }
  assert.equal(breakLinks("see https://evil.example/login now").replaceAll(ZW, ""), "see evil.example/login now", "the words stay, the scheme goes");
  for (const plain of ["Tidal flats and sediment", "Version 2.0 and U.S.A. e.g. fine", "Part 3: the return", "5.5 million", "Ratio 3:1 at 12:30", "10:30:15", "1:2:3:4"]) assert.equal(breakLinks(plain), plain, plain);
});

test("C13: an item's card follows its source by a public http(s) feed, or by a bridged source's own page; nothing is guessed, and the item is still sent when there is nothing to follow", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const card = async (title: string, feed: string, site: string | null) => {
    const lib = library(b.app, ada, { title, feed });
    b.app.db.run("UPDATE sources SET feed_url = ?, site_url = ? WHERE id = ?", feed, site, lib.sourceId);
    return (await b.api(ada.session, "GET", `/api/sends/targets/item/${lib.itemIds[0]}`)).json;
  };
  const feedOnly = await card("Feed only", "https://example.org/feed.xml", null);
  assert.deepEqual([feedOnly.sendable, feedOnly.card.followAddress], [true, "https://example.org/feed.xml"]);
  const both = await card("Both", "https://example.org/feed.xml", "https://example.org/");
  assert.equal(both.card.followAddress, "https://example.org/feed.xml");
  const keyed = await card("Keyed", "https://example.org/feed.xml?token=abc", "https://example.org/");
  assert.deepEqual([keyed.sendable, keyed.card.followAddress], [true, null], "a feed that carries a key is no Follow, and the site is not guessed in its place");
  const bridged = await card("Bridged", "bridge:telegram/durov", "https://t.me/durov");
  assert.equal(bridged.card.followAddress, "https://t.me/durov", "a bridged source's page maps to its descriptor");
  const mismatch = await card("Mismatch", "bridge:telegram/durov", "https://t.me/someoneelse");
  assert.equal(mismatch.card.followAddress, null, "a page that maps to another source is no way to follow this one");
  const unmapped = await card("Unmapped", "bridge:telegram/durov", "https://example.org/about");
  assert.equal(unmapped.card.followAddress, null);
  const descriptorOnly = await card("Descriptor", "bridge:telegram/durov", null);
  assert.deepEqual([descriptorOnly.sendable, descriptorOnly.card.followAddress], [true, null], "a descriptor is never an address: nothing to follow, the item is still sent");
  assert.ok(!JSON.stringify(descriptorOnly).includes("bridge:"));
  const local = await card("Local", "http://192.168.0.2/feed", null);
  assert.deepEqual([local.sendable, local.card.followAddress], [true, null]);
  setSendHold(b.app, "restore");
  assert.equal((await b.api(ada.session, "GET", "/api/sends/status")).json.unavailable, "hold");

  const off = await bootSend({ PURSS_SEND: "off" });
  t.after(off.close);
  assert.equal((await off.api(person(off.app).session, "GET", "/api/sends/status")).json.unavailable, "off");
  const nomail = await bootSend({ PURSS_SMTP_HOST: "", PURSS_MAIL_FROM: "" }, { transport: "none" });
  t.after(nomail.close);
  assert.equal((await nomail.api(person(nomail.app).session, "GET", "/api/sends/status")).json.unavailable, "no_mail");
});

// ---------------------------------------------------------------------------------------------------- the opt-out and report pages

test("C6: a POST that asks for nothing recognised does nothing; stopping one sender whose send has gone is not stopping everyone", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: "ben@example.org" });
  await b.flush();
  const { optOut } = links(b.box.sent[0]!.text);
  const generic = await (await form(b, optOut, "scope=all")).text();
  b.app.db.run("DELETE FROM mail_optouts");
  for (const body of ["", "x=1", "scope=", "scope=nonsense", "scope=ALL", "List-Unsubscribe=Other", "list-unsubscribe=One-Click", JSON.stringify({ scope: "all" })]) {
    const r = await form(b, optOut, body);
    assert.equal(await r.text(), generic, "the answer is the same");
    assert.equal(count(b, "mail_optouts") + count(b, "send_blocks WHERE recipient_key IS NOT NULL"), 0, `${JSON.stringify(body)} did nothing`);
  }
  // The send has gone (its sender left): stopping that sender is a no-op, never a global opt-out.
  removeAccount(b.app, ada.accountId);
  assert.equal(count(b, "sends"), 0);
  assert.equal((await form(b, optOut, "scope=sender")).status, 200);
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL")], [0, 0], "nothing was recorded");
  // The one-click form and scope=all still stop everything.
  await form(b, optOut, "List-Unsubscribe=One-Click");
  assert.equal(count(b, "mail_optouts"), 1);
});

test("C14: reporting from an email is once for each send, even after a dismissal, and the report and its audit event stand or fall together, naming neither token nor address", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const admin = person(b.app, { admin: true, name: "Root" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "private.reader@example.org" });
  await b.flush();
  const { report } = links(b.box.sent[0]!.text);
  const token = report.split("/").pop()!;

  b.app.db.run("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'no audit'); END");
  const failed = await form(b, report, "reason=spam");
  assert.ok(failed.status >= 500 || count(b, "send_reports") === 0);
  assert.equal(count(b, "send_reports"), 0, "an audit event that can't be written takes the report with it");
  b.app.db.run("DROP TRIGGER fail_audit");

  for (let i = 0; i < 3; i++) await form(b, report, "reason=spam&details=again");
  assert.equal(count(b, "send_reports"), 1);
  const id = (await b.api(admin.session, "GET", "/api/admin/send-reports")).json[0].id as string;
  await b.api(admin.session, "POST", `/api/admin/send-reports/${id}/dismiss`);
  await form(b, report, "reason=harassment");
  assert.equal(count(b, "send_reports"), 1, "dismissed, it is still the one report of that email");
  const audits = b.app.db.all<{ actor_account_id: string | null; target: string | null; detail: string | null; action: string }>("SELECT * FROM audit_events WHERE action = 'send_report'");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.actor_account_id, null);
  const text = JSON.stringify(audits);
  for (const secret of [token, "private.reader", "example.org", b.app.db.get<{ id: string }>("SELECT id FROM sends")!.id]) assert.ok(!text.includes(secret), `the audit holds no ${secret}`);
});

// ---------------------------------------------------------------------------------------------------- ceilings, bounds and sweeps

test("C7: the ceilings count what was handed on whoever sent it, and deleting an account or its sends gives nothing back", async (t) => {
  const b = await bootSend({ PURSS_SEND_PER_ADDRESS: "2", PURSS_SEND_CEILING: "3" });
  t.after(b.close);
  const sendFrom = async (name: string, address: string) => {
    const who = person(b.app, { name });
    await b.send(who, { targetId: library(b.app, who).itemIds[0]!, address });
    await b.flush();
    return who;
  };
  const one = await sendFrom("One", "popular@example.org");
  await sendFrom("Two", "popular@example.org");
  removeAccount(b.app, one.accountId);
  assert.equal(count(b, "sends WHERE sender_account_id = ?", one.accountId), 0);
  await sendFrom("Three", "popular@example.org");
  assert.equal(b.box.sent.filter((m) => m.to === "popular@example.org").length, 2, "the third send to the address is dropped although the first sender has gone");
  // The installation's ceiling, too: three handed on, whoever made them and whatever became of them.
  await sendFrom("Four", "a@example.org");
  await sendFrom("Five", "b@example.org");
  assert.equal(b.box.sent.length, 3, "the ceiling holds: the fourth and fifth are not handed on");
  assert.ok(count(b, "send_reservations") >= 3);
  assert.deepEqual(b.app.db.all("SELECT * FROM pragma_table_info('send_reservations')").map((c: any) => c.name).sort(), ["at", "recipient_key"], "a reservation names no sender and no send");
  // They go after 24 hours.
  purgeSends(b.app, Date.now() + 25 * 3600_000);
  assert.equal(count(b, "send_reservations"), 0);
});

test("C8: too many accepted lately, or a full disk, gets one neutral 503 whoever the address belongs to; what is old goes whether or not anything drains", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  person(b.app, { name: "Ben", email: "ben@example.org" });
  const item = library(b.app, ada).itemIds[0]!;
  for (let i = 0; i < SEND_ACCEPT_WINDOW_MAX; i++) b.app.db.run("INSERT INTO send_accepts (at) VALUES (?)", nowIso());
  const answers = [];
  for (const address of ["ben@example.org", "stranger@example.org", "not an address"]) {
    const r = await b.send(ada, { targetId: item, address });
    answers.push([r.status, r.json.error.code, r.json.error.message, r.headers.get("retry-after") !== null]);
  }
  assert.deepEqual(answers, [[503, "send_busy", errors.busy, true], [503, "send_busy", errors.busy, true], [503, "send_busy", errors.busy, true]], "the same for a member, a stranger and a mistake");
  assert.equal(count(b, "send_attempts"), 0);
  b.app.db.run("UPDATE send_accepts SET at = ?", new Date(Date.now() - 11 * 60_000).toISOString());
  assert.equal((await b.send(ada, { targetId: item, address: "ben@example.org" })).status, 200, "the window rolls");

  // The disk the app keeps in reserve.
  diskOverride.freeBytes = 1;
  try {
    const r = await b.send(ada, { targetId: item, address: "cy@example.org" });
    assert.deepEqual([r.status, r.json.error.code], [503, "send_busy"]);
  } finally { diskOverride.freeBytes = null; }
  await b.flush();

  // Old rows go on the tick even while Send is held and nothing drains.
  b.sendNow(ada, { targetId: item, address: "dee@example.org" });
  b.app.db.run("INSERT INTO send_queue (id, send_id, sealed, state, created_at, next_attempt_at) VALUES ('sqm_old', 'snd_old', 'x', 'queued', ?, ?)", new Date(Date.now() - 25 * 3600_000).toISOString(), new Date(Date.now() + 86400_000).toISOString());
  b.app.db.run("UPDATE sends SET created_at = ? WHERE state = 'pending'", new Date(Date.now() - 25 * 3600_000).toISOString());
  setSendHold(b.app, "restore");
  sendTick(b.app);
  assert.equal(count(b, "send_queue"), 0, "the old message is gone");
  assert.equal(count(b, "sends WHERE state = 'pending'"), 0, "and so is the old send that was never decided");
});

// ---------------------------------------------------------------------------------------------------- notifications

test("C12: notifications about cards still waiting are listed first whatever the cut-off, and are not pruned by count until handled", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const sent = listNotifications(b.app, ben)[0]!;
  assert.deepEqual([sent.kind, sent.pinned], ["sent", true]);
  const insert = (n: number) => b.app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at) VALUES (?, ?, 'arrivals', 'New', ?, ?)", `ntf_fill${n}`, ben.accountId, `fill:${n}`, new Date(Date.now() + 1000 + n).toISOString());
  for (let n = 0; n < 60; n++) insert(n);
  const listed = listNotifications(b.app, ben);
  assert.equal(listed[0]!.id, sent.id, "first, though sixty newer ones follow it");
  assert.equal(listed.length, 51, "and the usual fifty after it");
  for (let n = 60; n < 560; n++) insert(n);
  pruneNotifications(b.app, ben.accountId);
  assert.ok(b.app.db.get("SELECT 1 FROM notifications WHERE id = ?", sent.id), "not pruned by count while its card waits");
  assert.equal(count(b, "notifications WHERE account_id = ? AND kind = 'arrivals'", ben.accountId), 500, "everything else is held to the newest 500");
  await b.api(ben.session, "POST", `/api/sends/cards/${sent.cardId}/handle`);
  pruneNotifications(b.app, ben.accountId);
  assert.equal(b.app.db.get("SELECT 1 FROM notifications WHERE id = ?", sent.id), undefined, "handled, it is pruned like any other");
});

// ---------------------------------------------------------------------------------------------------- export and import

async function exportOf(b: SendBoot, who: Parameters<typeof streamExport>[1], during?: () => void) {
  const parts: string[] = [];
  let first = true;
  await streamExport(b.app, who, (chunk) => { parts.push(chunk); if (first && during) { first = false; during(); } });
  return JSON.parse(parts.join(""));
}
const rebuild = (doc: any) => {
  const sections: Record<string, { count: number; sha256: string }> = {};
  for (const n of [...SECTION_NAMES, ...OPTIONAL_SECTION_NAMES]) if (doc[n] !== undefined) sections[n] = { count: Array.isArray(doc[n]) ? doc[n].length : 1, sha256: sha256Hex(JSON.stringify(doc[n])) };
  return { ...doc, manifest: { algorithm: "sha256", sections } };
};

test("C15: the export reads Send's sections inside its snapshot, export and import hold to the same bounds, and what an import leaves out is counted", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const insertPerson = (n: number) => b.app.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES (?, ?, ?, ?)", `spl_${String(n).padStart(26, "0")}`, ben.accountId, `friend${n}@example.org`, new Date(Date.now() - n * 1000).toISOString());
  const insertCard = (n: number) => b.app.db.run("INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, created_at, expires_at) VALUES (?, ?, ?, 'item', ?, 'Ada', 'ada@example.org', ?, ?)",
    `crd_${String(n).padStart(26, "0")}`, ben.accountId, `snd_${String(n).padStart(26, "0")}`, JSON.stringify({ kind: "item", title: `Card ${n}`, summary: null, itemKind: "article", url: `https://example.org/p/${n}`, host: "example.org", source: null, followAddress: null, publishedAt: null }), new Date(Date.now() - n * 1000).toISOString(), new Date(Date.now() + 86400_000).toISOString());
  for (let n = 0; n < 5; n++) { insertPerson(n); insertCard(n); }
  // A big item so the export has flushed a chunk (and the test's writer runs) before it reaches Send's sections.
  makeSource(b.app, ben, "Big", "feed/big");
  applySyncBatch(b.app, ben.engineUserId, batch([entry("feed/big", { title: "Big post", contentHtml: `<p>${"words ".repeat(40_000)}</p>` })]));
  const doc = await exportOf(b, ben, () => { insertPerson(100); insertCard(100); b.app.db.run("DELETE FROM send_people WHERE address = 'friend0@example.org'"); });
  assert.deepEqual(doc.sendPeople.map((p: any) => p.address).sort(), [0, 1, 2, 3, 4].map((n) => `friend${n}@example.org`), "as the snapshot saw them: nothing added or removed meanwhile");
  assert.equal(doc.sendCards.length, 5);
  assert.ok(b.app.db.get("SELECT 1 FROM send_people WHERE address = 'friend100@example.org'") && !b.app.db.get("SELECT 1 FROM send_people WHERE address = 'friend0@example.org'"), "the live list did change meanwhile");

  // The bounds are one figure on both sides: all of a full set goes out and comes back.
  const full = await bootSend();
  t.after(full.close);
  const zed = person(full.app, { name: "Zed", email: "zed@example.org" });
  for (let n = 0; n < SEND_PEOPLE_MAX + 20; n++) full.app.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES (?, ?, ?, ?)", `spl_${String(n).padStart(26, "0")}`, zed.accountId, `p${n}@example.org`, new Date(Date.now() - n * 1000).toISOString());
  for (let n = 0; n < 300; n++) full.app.db.run("INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, created_at, expires_at) VALUES (?, ?, ?, 'item', ?, 'Ada', 'ada@example.org', ?, ?)",
    `crd_${String(n).padStart(26, "0")}`, zed.accountId, `snd_${String(n).padStart(26, "0")}`, JSON.stringify({ kind: "item", title: `Card ${n}`, summary: null, itemKind: null, url: `https://example.org/p/${n}`, host: "example.org", source: null, followAddress: null, publishedAt: null }), new Date(Date.now() - n * 1000).toISOString(), new Date(Date.now() + 86400_000).toISOString());
  const big = await exportOf(full, zed);
  assert.deepEqual([big.sendPeople.length, big.sendCards.length], [SEND_PEOPLE_MAX, 300], "the export holds what the list holds, to the bound");
  assert.ok(SEND_CARDS_MAX >= 300);
  const into = await bootSend();
  t.after(into.close);
  const yan = person(into.app, { name: "Yan", email: "yan@example.org" });
  const result = applyImport(into.app, yan, stageImport(into.app, yan, rebuild(big)).token);
  assert.deepEqual([result.created.sendPeople, result.created.sendCards, result.leftOut], [SEND_PEOPLE_MAX, 300, { sendPeople: 0, sendCards: 0 }], "all of it comes back, none of it left out");
  assert.equal(exportSendCards(((sql: string, ...p: (string | number | null)[]) => into.app.db.all(sql, ...p)) as any, yan.accountId).length, 300);

  // Nothing is dropped without being counted: what is not an address or a card, or has expired, or doesn't fit.
  const card = (title: string, over: Record<string, unknown> = {}) => ({
    card: { kind: "item", title, summary: null, itemKind: null, url: "https://example.org/x", host: "example.org", source: null, followAddress: null, publishedAt: null },
    sender: { name: "Ada", address: "ada@example.org" }, note: null, receivedAt: nowIso(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), handledAt: null, ...over,
  });
  const odd = rebuild({ ...await exportOf(into, yan), sendPeople: [{ address: "fine@example.org", lastSentAt: nowIso() }, { address: "not an address", lastSentAt: nowIso() }],
    sendCards: [card("Fine"), card("\u202E"), { ...card("Bad sender"), sender: { name: "A", address: "nope" } }, card("Old", { expiresAt: "2001-01-01T00:00:00.000Z" })] });
  const fresh = person(into.app, { name: "Fresh", email: "fresh@example.org" });
  const oddResult = applyImport(into.app, fresh, stageImport(into.app, fresh, odd).token);
  assert.deepEqual([oddResult.created.sendPeople, oddResult.created.sendCards, oddResult.leftOut], [1, 1, { sendPeople: 1, sendCards: 3 }]);
});

// ---------------------------------------------------------------------------------------------------- C16

test("C16: the icon for the email is read through the icons service, not by probing the schema", () => {
  const source = readFileSync(new URL("./sends.ts", import.meta.url), "utf8");
  assert.ok(source.includes("mailIcon("), "uses services/icons.ts mailIcon");
  assert.ok(!/pragma_table_info/i.test(source), "no schema probe");
});
