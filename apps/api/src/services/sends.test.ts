import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { createBasket } from "./collections.ts";
import { bootSend, library, person } from "../send-testing.ts";
import type { SendBoot } from "../send-testing.ts";
import { openDatabase } from "../db/database.ts";
import { acceptSend, forgetAllPeople, listPeople, purgeSends } from "./sends.ts";
import { setSendHold } from "./send-keys.ts";
import { sendUse } from "./send-limits.ts";
import { keepCard, listCards } from "./send-cards.ts";
import { dispatchPending } from "./send-dispatch.ts";
import { listNotifications } from "./notifications.ts";
import { getPreferences, setPreferences } from "./preferences.ts";
import { createDeviceToken } from "../connect/devices.ts";
import { takePending } from "./push.ts";
import { sha256 } from "../secrets.ts";
import { clearRateLimit, nowIso } from "../http.ts";

const errors = server.send.errors;
const ids = (n: number) => `req-${n.toString().padStart(8, "0")}`;
const count = (b: SendBoot, sql: string, ...params: (string | number)[]) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...params)!.n;

test("Send is open to a confirmed sender, and says why it isn't when it isn't", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  assert.deepEqual((await b.api(ada.session, "GET", "/api/sends/status")).json, { available: true, unavailable: null, replyTo: ada.email, senderName: "Ada", remember: true });

  const unconfirmed = person(b.app, { confirmed: false });
  const s = (await b.api(unconfirmed.session, "GET", "/api/sends/status")).json;
  assert.deepEqual([s.available, s.unavailable, s.replyTo], [false, "unconfirmed", null]);
  const item = library(b.app, unconfirmed).itemIds[0]!;
  const refused = await b.send(unconfirmed, { targetId: item, address: "ben@example.org" });
  assert.deepEqual([refused.status, refused.json.error.code, refused.json.error.message], [403, "send_unconfirmed", errors.unconfirmed]);

  b.app.db.run("INSERT INTO send_pauses (sender_account_id, reason, paused_at) VALUES (?, 'reported', ?)", ada.accountId, nowIso());
  assert.equal((await b.api(ada.session, "GET", "/api/sends/status")).json.unavailable, "paused");
  b.app.db.run("DELETE FROM send_pauses");
  setSendHold(b.app, "restore");
  assert.equal((await b.api(ada.session, "GET", "/api/sends/status")).json.unavailable, "hold");

  const off = await bootSend({ PURSS_SEND: "off" });
  t.after(off.close);
  assert.equal((await off.api(person(off.app).session, "GET", "/api/sends/status")).json.unavailable, "off");
  const nomail = await bootSend({ PURSS_SMTP_HOST: "", PURSS_MAIL_FROM: "" }, { transport: "none" });
  t.after(nomail.close);
  assert.equal((await nomail.api(person(nomail.app).session, "GET", "/api/sends/status")).json.unavailable, "no_mail");
});

test("what can be sent: the card is projected from public fields, and private, key-bearing, local and bridged things are refused as destinations", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const lib = library(b.app, ada, { feed: "https://example.org/letters.xml" });
  b.app.db.run("UPDATE sources SET site_url = 'https://example.org/' WHERE id = ?", lib.sourceId);
  const target = async (kind: string, id: string) => (await b.api(ada.session, "GET", `/api/sends/targets/${kind}/${id}`)).json;

  const item = await target("item", lib.itemIds[0]!);
  assert.equal(item.sendable, true);
  assert.deepEqual([item.card.kind, item.card.title, item.card.source.title, item.card.followAddress, item.card.host], ["item", "Tidal flats part 1", "Sediment Letters", "https://example.org/letters.xml", "example.org"]);
  assert.match(item.card.summary, /^Summary of part 1\./);
  const text = JSON.stringify(item);
  assert.ok(!/feed\/|engine|"id"/.test(text), "no engine stream or id of the account's is in the card");

  // A private source and its items never leave.
  const secret = library(b.app, ada, { title: "Secret Garden", private: true });
  assert.deepEqual(await target("source", secret.sourceId), { sendable: false, blocked: "private", card: null });
  assert.equal((await target("item", secret.itemIds[0]!)).blocked, "private");

  // Addresses that carry a key, name this machine or the local network, or have no public name are not sent. A fragment never travels.
  const bad: [string, string][] = [
    ["https://feeds.example/item/abc?key=ITEMSECRET456", "key in the query"], ["https://example.org/members/u/9f8e7d6c5b4a39281706f5e4d3c2b1a0", "private path"],
    ["http://localhost:8940/x", "localhost"], ["http://192.168.1.5/x", "private address"], ["http://[::1]/x", "loopback"], ["http://intranet/x", "no dot"],
    ["http://printer.local/x", "local name"], ["http://169.254.169.254/latest", "metadata"], ["http://2130706433/", "integer loopback"], ["ftp://example.org/x", "not web"],
    ["https://user:pass@example.org/x", "credential"], ["https://example.org:25/x", "mail port"],
  ];
  for (const [url, why] of bad) {
    b.app.db.run("UPDATE items SET url = ? WHERE id = ?", url, lib.itemIds[1]!);
    assert.deepEqual(await target("item", lib.itemIds[1]!), { sendable: false, blocked: "no_public_link", card: null }, why);
  }
  b.app.db.run("UPDATE items SET url = ? WHERE id = ?", "https://example.org/post#access_token=SECRETFRAGMENT123", lib.itemIds[1]!);
  const fragment = await target("item", lib.itemIds[1]!);
  assert.equal(fragment.card.url, "https://example.org/post");
  assert.ok(!JSON.stringify(fragment).includes("SECRETFRAGMENT123"));

  // A bridged source sends its site, never its descriptor.
  const bridged = library(b.app, ada, { title: "Telegram channel", feed: "bridge:telegram/durov" });
  assert.equal((await target("source", bridged.sourceId)).blocked, "no_public_link", "a descriptor with no site is not an address");
  b.app.db.run("UPDATE sources SET site_url = 'https://t.me/durov' WHERE id = ?", bridged.sourceId);
  const viaSite = await target("source", bridged.sourceId);
  assert.deepEqual([viaSite.card.url, viaSite.card.followAddress], ["https://t.me/durov", "https://t.me/durov"]);
  assert.ok(!JSON.stringify(viaSite).includes("bridge:"));
  assert.equal((await target("item", bridged.itemIds[0]!)).card.followAddress, "https://t.me/durov");

  // A published page isn't something that can be sent: the kind is refused, to look at or to send.
  assert.equal((await b.api(ada.session, "GET", `/api/sends/targets/publication/${lib.sourceId}`)).status, 400);
  assert.equal((await b.send(ada, { kind: "publication" as "item", targetId: lib.sourceId, address: "ben@example.org" })).status, 400);

  // Someone else's thing is not there.
  const eve = person(b.app, { name: "Eve" });
  assert.equal((await b.api(eve.session, "GET", `/api/sends/targets/item/${lib.itemIds[0]}`)).json.blocked, "gone");
  assert.equal((await b.send(eve, { targetId: lib.itemIds[0]!, address: "ben@example.org" })).status, 404);
});

test("accepting: the answer is constant; the same request again is the same send; another under the same id is refused", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const [one, two] = library(b.app, ada).itemIds as [string, string];

  const first = await b.send(ada, { targetId: one, address: "Ben@Example.org", note: "You will like this", requestId: ids(1) });
  assert.deepEqual([first.status, first.json], [200, { ok: true }]);
  const again = await b.send(ada, { targetId: one, address: "ben@example.org", note: "You will like this", requestId: ids(1) });
  assert.deepEqual([again.status, again.text], [200, first.text], "the same request, whatever the address's case, is the same answer");
  assert.equal(count(b, "send_attempts"), 1);
  assert.equal(count(b, "sends"), 1);

  const changed = await b.send(ada, { targetId: two, address: "ben@example.org", requestId: ids(1) });
  assert.deepEqual([changed.status, changed.json.error.message], [409, errors.requestChanged]);

  // A double tap: two copies of one request arriving together make one send.
  const both = await Promise.all([1, 2].map(() => b.send(ada, { targetId: two, address: "cy@example.org", requestId: ids(2) })));
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal(both[0]!.text, both[1]!.text);
  assert.equal(count(b, "send_attempts"), 2);

  // What the request itself gets wrong depends only on the request.
  for (const bad of ["not an address", "a@b", "two@example.org, three@example.org", "x@example.org\r\nBcc: spy@example.org", "<x@example.org>", ""]) {
    const r = await b.send(ada, { targetId: one, address: bad });
    assert.ok([400].includes(r.status), `${JSON.stringify(bad)} is refused`);
  }
  const noteLink = await b.send(ada, { targetId: one, address: "ben@example.org", note: "see https://evil.example/login" });
  assert.deepEqual([noteLink.status, noteLink.json.error.message], [400, errors.noteHasAddress]);
  for (const note of ["visit www.evil.example now", "try evil.example/login", "ｗｗｗ．ｅｖｉｌ．ｅｘａｍｐｌｅ", "mailto:x@evil.example"]) {
    assert.equal((await b.send(ada, { targetId: one, address: "ben@example.org", note })).status, 400, note);
  }
  assert.equal((await b.api(ada.session, "POST", "/api/sends", { requestId: "short", kind: "item", targetId: one, address: "ben@example.org" })).status, 400);
  assert.equal(count(b, "send_attempts"), 2, "nothing refused made a send");
});

test("limits: free 10 sends and 3 new addresses a day, paid 100 and 25, self-hosted from settings; counted from what was sent, after a restart too", async (t) => {
  const b = await bootSend({ PURSS_MODE: "hosted" });
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  assert.equal(b.app.db.get<{ plan: string }>("SELECT plan FROM accounts WHERE id = ?", ada.accountId)!.plan, "free");
  const item = library(b.app, ada).itemIds[0]!;
  const tell = (r: { status: number; json: any }) => (r.status === 200 ? "ok" : r.json.error.message);

  for (const n of [1, 2, 3]) assert.equal(tell(await b.send(ada, { targetId: item, address: `new${n}@example.org` })), "ok");
  assert.equal(tell(await b.send(ada, { targetId: item, address: "new4@example.org" })), errors.limit, "the fourth new address");
  assert.equal(errors.limit, "You've sent a lot today. You can send again tomorrow.");
  for (let n = 0; n < 7; n++) assert.equal(tell(await b.send(ada, { targetId: item, address: "new1@example.org" })), "ok", "the same address again is not new");
  assert.equal(tell(await b.send(ada, { targetId: item, address: "new1@example.org" })), errors.limit, "the eleventh send");
  assert.deepEqual(sendUse(b.app, ada.accountId), { sends: 10, newAddresses: 3 });

  // A restart forgets nothing: another process on the same database counts the same.
  const reopened = { ...b.app, db: openDatabase(b.app.config.dbFile) };
  assert.throws(() => acceptSend(reopened, ada, { requestId: ids(900), kind: "item", targetId: item, address: "new1@example.org" }), (e: any) => e.status === 429 && e.message === errors.limit);
  reopened.db.close();

  // Forgetting addresses changes no limit.
  forgetAllPeople(b.app, ada);
  assert.deepEqual(listPeople(b.app, ada).people, []);
  assert.equal(tell(await b.send(ada, { targetId: item, address: "new1@example.org" })), errors.limit);

  // The window rolls: sends older than 24 hours no longer count.
  b.app.db.run("UPDATE send_attempts SET created_at = ?", new Date(Date.now() - 25 * 3600_000).toISOString());
  assert.equal(tell(await b.send(ada, { targetId: item, address: "new9@example.org" })), "ok");

  // Paid: 100 sends and 25 new addresses.
  const paid = person(b.app, { name: "Pat" });
  b.app.db.run("UPDATE accounts SET plan = 'plus' WHERE id = ?", paid.accountId);
  const pitem = library(b.app, paid).itemIds[0]!;
  let n = 0;
  // Through the service: the route's own pace limit (60 requests in ten minutes) would stop a loop this long before the day's limit does.
  const direct = (address: string) => { clearRateLimit(`send:${paid.accountId}`); try { acceptSend(b.app, paid, { requestId: `paid-${++n}-abcdefgh`, kind: "item", targetId: pitem, address }); return "ok"; } catch (e) { return (e as Error).message; } };
  for (let i = 1; i <= 25; i++) assert.equal(direct(`p${i}@example.org`), "ok");
  assert.equal(direct("p26@example.org"), errors.limit);
  for (let i = 25; i < 100; i++) assert.equal(direct("p1@example.org"), "ok");
  assert.equal(direct("p1@example.org"), errors.limit);
  assert.equal(tell(await b.send(paid, { targetId: pitem, address: "p1@example.org" })), errors.limit, "and the same answer over HTTP");

  // Self-hosted: whatever the administrator sets.
  const own = await bootSend({ PURSS_SEND_DAILY_LIMIT: "2", PURSS_SEND_NEW_ADDRESSES: "1" });
  t.after(own.close);
  const sam = person(own.app);
  const sitem = library(own.app, sam).itemIds[0]!;
  assert.equal(tell(await own.send(sam, { targetId: sitem, address: "a@example.org" })), "ok");
  assert.equal(tell(await own.send(sam, { targetId: sitem, address: "b@example.org" })), errors.limit);
  assert.equal(tell(await own.send(sam, { targetId: sitem, address: "a@example.org" })), "ok");
  assert.equal(tell(await own.send(sam, { targetId: sitem, address: "a@example.org" })), errors.limit);
  assert.ok(own.app.db.get("SELECT 1 FROM send_refusals"), "refusals are counted for administrators");
});

test("an address that has had three sends today gets no more from anyone, and an installation's ceiling holds, without the sender being told", async (t) => {
  const b = await bootSend({ PURSS_SEND_CEILING: "5" });
  t.after(b.close);
  const answers: string[] = [];
  for (let n = 0; n < 4; n++) {
    const sender = person(b.app, { name: `Sender ${n}` });
    const item = library(b.app, sender).itemIds[0]!;
    answers.push((await b.send(sender, { targetId: item, address: "popular@example.org" })).text);
    await b.flush();
  }
  assert.equal(new Set(answers).size, 1, "all four were answered alike");
  assert.equal(b.box.sent.filter((m) => m.to === "popular@example.org").length, 3, "the fourth send to one address in a day is dropped");
  const a = person(b.app);
  const item = library(b.app, a).itemIds[0]!;
  for (const to of ["x1", "x2", "x3"]) { await b.send(a, { targetId: item, address: `${to}@example.org` }); await b.flush(); }
  assert.equal(b.box.sent.length, 5, "five sends in all, the installation's ceiling");
  assert.equal(count(b, "sends WHERE state = 'dropped'"), 2);
});

test("a member gets a card and a bell notification; the email goes to the address as well", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const [one] = library(b.app, ada).itemIds as [string];
  assert.deepEqual(b.sendNow(ada, { targetId: one, address: "BEN@example.org", note: "Read this one" }), { ok: true });
  assert.equal(count(b, "received_cards"), 0, "nothing is decided in the request");
  await b.flush();

  const cards = (await b.api(ben.session, "GET", "/api/sends/cards")).json;
  assert.equal(cards.length, 1);
  assert.deepEqual([cards[0].card.title, cards[0].sender, cards[0].note, cards[0].canBlock, cards[0].canReport], ["Tidal flats part 1", { name: "Ada", address: ada.email }, "Read this one", true, true]);
  assert.equal(b.box.sent.length, 1);
  assert.equal(b.box.sent[0]!.to, "BEN@example.org");

  const bell = listNotifications(b.app, ben);
  assert.equal(bell.length, 1);
  assert.deepEqual([bell[0]!.kind, bell[0]!.title, bell[0]!.body, bell[0]!.cardId, bell[0]!.pinned], ["sent", server.send.notification.title("Ada", "article"), "Tidal flats part 1", cards[0].id, true]);
  assert.equal(listNotifications(b.app, ada).length, 0, "the sender is told nothing");

  // Pinned while unhandled, even once seen; handled, it is not.
  b.app.db.run("UPDATE notifications SET seen_at = ?", nowIso());
  assert.equal(listNotifications(b.app, ben)[0]!.pinned, true);
  assert.deepEqual((await b.api(ben.session, "POST", `/api/sends/cards/${cards[0].id}/handle`)).json, { ok: true });
  assert.equal(listNotifications(b.app, ben)[0]!.pinned, false);
  assert.equal((await b.api(ben.session, "GET", "/api/sends/cards")).json.length, 0, "handled cards leave the list");
  assert.equal((await b.api(ben.session, "GET", "/api/sends/cards?all=1")).json.length, 1);

  // A second account that confirms the address later gets nothing from a send that was decided.
  const late = person(b.app, { name: "Late", email: "late@example.org", confirmed: false });
  await b.send(ada, { targetId: one, address: "late@example.org" });
  await b.flush();
  b.app.db.run("UPDATE accounts SET email_verified_at = ? WHERE id = ?", nowIso(), late.accountId);
  dispatchPending(b.app);
  assert.equal((await b.api(late.session, "GET", "/api/sends/cards")).json.length, 0);
});

test("cards: keep goes through the ordinary keep, remove leaves a marker nothing can recreate, block and report need the sender to still be there", async (t) => {
  const b = await bootSend({ PURSS_SEND_PER_ADDRESS: "10" });
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const [one, two, three] = library(b.app, ada, { posts: 3 }).itemIds as [string, string, string];
  for (const item of [one, two, three]) { await b.send(ada, { targetId: item, address: "ben@example.org" }); await b.flush(); }
  const cards = listCards(b.app, ben);
  assert.equal(cards.length, 3);
  const byTitle = (title: string) => cards.find((c) => c.card.title === title)!;

  // Keep: a link kept by hand in the recipient's own basket (the metadata lookup is theirs and is stubbed here).
  const basket = createBasket(b.app, ben, { name: "From friends", captureMode: "metadata" });
  const kept = await keepCard(b.app, ben, byTitle("Tidal flats part 1").id, { basketId: basket.id }, async () => null);
  assert.equal(kept.alreadyInBasket, false);
  assert.equal(count(b, "basket_items WHERE basket_id = ?", basket.id), 1);
  assert.ok(b.app.db.get("SELECT 1 FROM received_cards WHERE id = ? AND handled_at IS NOT NULL", byTitle("Tidal flats part 1").id));

  // Remove: the card is emptied and stays as a marker; a replay of the dispatch can't make it again.
  const removed = byTitle("Tidal flats part 2");
  assert.deepEqual((await b.api(ben.session, "DELETE", `/api/sends/cards/${removed.id}`)).json, { ok: true });
  const row = b.app.db.get<Record<string, unknown>>("SELECT * FROM received_cards WHERE id = ?", removed.id)!;
  assert.deepEqual([row.snapshot, row.sender_name, row.sender_address, row.note, row.kind], [null, null, null, null, null]);
  assert.ok(row.removed_at && row.send_id);
  assert.equal((await b.api(ben.session, "GET", `/api/sends/cards/${removed.id}`)).status, 404);
  assert.equal(b.app.db.get("SELECT 1 FROM notifications WHERE account_id = ? AND dedup_key = ?", ben.accountId, `sent:${row.send_id}`), undefined);
  assert.equal(b.app.db.run("INSERT OR IGNORE INTO received_cards (id, account_id, send_id, created_at, expires_at) VALUES ('crd_x', ?, ?, ?, ?)", ben.accountId, row.send_id as string, nowIso(), nowIso()).changes, 0, "the marker blocks a second card for that send");

  // Report: kept with the card as it was; one open report per card and person.
  const reported = byTitle("Tidal flats part 3");
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${reported.id}/report`, { reason: "spam", details: "unwanted" })).status, 200);
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${reported.id}/report`, { reason: "spam" })).status, 200);
  assert.equal(count(b, "send_reports"), 1);
  const report = b.app.db.get<{ snapshot: string; sender_account_id: string; reporter_account_id: string; reason: string }>("SELECT * FROM send_reports")!;
  assert.deepEqual([report.sender_account_id, report.reporter_account_id, report.reason, JSON.parse(report.snapshot).title], [ada.accountId, ben.accountId, "spam", "Tidal flats part 3"]);

  // Block: the sender's later sends give no card, but the person can undo it.
  const more = library(b.app, ada, { title: "More letters", posts: 1 }).itemIds[0]!;
  await b.send(ada, { targetId: more, address: "ben@example.org" });
  await b.flush();
  const fresh = listCards(b.app, ben)[0]!;
  assert.deepEqual((await b.api(ben.session, "POST", `/api/sends/cards/${fresh.id}/block`)).json, { ok: true });
  const blocks = (await b.api(ben.session, "GET", "/api/sends/blocks")).json;
  assert.deepEqual([blocks.length, blocks[0].senderName, blocks[0].senderAddress], [1, "Ada", ada.email]);
  const before = count(b, "received_cards");
  await b.send(ada, { targetId: more, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards"), before, "a blocked sender makes no card");
  assert.equal((await b.api(ben.session, "DELETE", `/api/sends/blocks/${blocks[0].id}`)).status, 200);

  // Someone else's card is not there.
  assert.equal((await b.api(ada.session, "DELETE", `/api/sends/cards/${removed.id}`)).status, 404);
  assert.equal((await b.api(ada.session, "POST", `/api/sends/cards/${reported.id}/block`)).status, 404);
});

test("receiving off: the card and its notification aren't made, the email still goes", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  setPreferences(b.app, ben.accountId, { notifications: { include: { sent: false } } });
  assert.equal(getPreferences(b.app, ben.accountId).notifications.include.sent, false);
  assert.equal(getPreferences(b.app, person(b.app).accountId).notifications.include.sent, true, "on by default");
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards"), 0);
  assert.equal(listNotifications(b.app, ben).length, 0);
  assert.equal(b.box.sent.length, 1);
});

test("the phone is told a card arrived, never what it holds: a fixed title, and the sender and title only with previews on", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const phone = createDeviceToken(b.app, ben.accountId, "mobile", "Phone");
  const fetchToken = "purss_push_test-token";
  b.app.db.run("INSERT INTO push_devices (device_id, account_id, relay, handle, fetch_hash, shown_until, created_at) VALUES (?, ?, 'https://push.example.org', ?, ?, ?, ?)",
    phone.device.id, ben.accountId, `rh_${"P".repeat(43)}`, sha256(fetchToken), "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org", note: "A secret note" });
  await b.flush();
  const cardId = listCards(b.app, ben)[0]!.id;
  const quiet = takePending(b.app, fetchToken)!;
  assert.equal(quiet.notifications.length, 1);
  assert.deepEqual([quiet.notifications[0]!.title, quiet.notifications[0]!.body, quiet.notifications[0]!.cardId, quiet.notifications[0]!.itemId], [server.send.notification.anonymous, null, cardId, null]);
  assert.ok(!JSON.stringify(quiet).includes("Tidal") && !JSON.stringify(quiet).includes("Ada") && !JSON.stringify(quiet).includes("secret note"));

  setPreferences(b.app, ben.accountId, { notifications: { previews: true } });
  b.app.db.run("UPDATE push_devices SET shown_until = '2000-01-01T00:00:00.000Z'");
  const shown = takePending(b.app, fetchToken)!;
  assert.equal(shown.notifications[0]!.title, server.send.notification.title("Ada", "article"));
  assert.equal(shown.notifications[0]!.body, "Tidal flats part 1");
});

test("remembered addresses: suggested newest first, forgotten one by one or all, off forgets and stays off", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app);
  const item = library(b.app, ada).itemIds[0]!;
  for (const to of ["Ben@Example.org", "cy@example.org", "dee@example.org"]) await b.send(ada, { targetId: item, address: to });
  await b.send(ada, { targetId: item, address: "ben@example.org" });
  const list = (await b.api(ada.session, "GET", "/api/sends/people")).json;
  assert.deepEqual([list.remember, list.people.map((p: any) => p.address)], [true, ["ben@example.org", "dee@example.org", "cy@example.org"]]);
  assert.equal((await b.api(ada.session, "DELETE", `/api/sends/people/${list.people[1].id}`)).status, 200);
  assert.equal((await b.api(ada.session, "GET", "/api/sends/people")).json.people.length, 2);
  assert.equal((await b.api(ada.session, "DELETE", "/api/sends/people")).status, 200);
  assert.equal((await b.api(ada.session, "GET", "/api/sends/people")).json.people.length, 0);

  await b.send(ada, { targetId: item, address: "ben@example.org" });
  const off = (await b.api(ada.session, "PUT", "/api/sends/people/remember", { remember: false })).json;
  assert.deepEqual([off.remember, off.people], [false, []], "off forgets what was remembered");
  await b.send(ada, { targetId: item, address: "eve@example.org" });
  assert.equal(count(b, "send_people"), 0, "and remembers nothing new");
  assert.equal(getPreferences(b.app, ada.accountId).rememberAddresses, false);
  assert.equal((await b.api(ada.session, "PUT", "/api/sends/people/remember", { remember: true })).json.remember, true);
  assert.equal((await b.api(person(b.app).session, "DELETE", `/api/sends/people/${list.people[0].id}`)).status, 404, "another person's list is not there");
});

test("the maintenance step drops what is old: expired sends and cards go, a send held too long is never delivered late", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app);
  const ben = person(b.app, { email: "ben@example.org" });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: "ben@example.org" });
  await b.flush();
  assert.equal(count(b, "received_cards"), 1);
  purgeSends(b.app, Date.now() + 91 * 86400_000);
  assert.deepEqual([count(b, "sends"), count(b, "send_attempts"), count(b, "received_cards"), count(b, "send_queue")], [0, 0, 0, 0]);
  assert.equal(listCards(b.app, ben).length, 0);

  // Waiting more than a day (Send was off or held): dropped when it is next looked at, not delivered late.
  b.sendNow(ada, { targetId: item, address: "ben@example.org" });
  b.app.db.run("UPDATE sends SET created_at = ?", new Date(Date.now() - 25 * 3600_000).toISOString());
  const sentBefore = b.box.sent.length;
  await b.flush();
  assert.equal(b.box.sent.length, sentBefore);
  assert.equal(count(b, "sends WHERE state = 'dropped'"), 1);
});

test("Send is unavailable unless the public origin is a plain http(s) origin, with the reason in the administration: its links are built from it", async (t) => {
  const cases: [string, boolean][] = [
    ["https://purss.example.org", true], ["http://purss.example.org", true], ["http://192.168.1.20:8940", true], ["http://localhost:8940", true],
    ["https://purss.example.org/app", false], ["https://purss.example.org\\app", false], ["https://purss.example.org/?x=1", false], ["https://purss.example.org?x=1", false], ["https://purss.example.org#top", false],
    ["https://ann:secret@purss.example.org", false], ["https://ann@purss.example.org", false], ["ftp://purss.example.org", false], ["https://purss.example.org//", false],
  ];
  for (const [origin, ok] of cases) {
    const b = await bootSend({ PURSS_PUBLIC_ORIGIN: origin });
    t.after(b.close);
    const ada = person(b.app, { name: "Ada" });
    const admin = person(b.app, { admin: true, name: "Root" });
    const lib = library(b.app, ada);
    assert.equal((await b.api(ada.session, "GET", "/api/sends/status")).json.unavailable, ok ? null : "off", origin);
    const sent = await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org" });
    assert.deepEqual([sent.status, ok ? null : sent.json.error.code], [ok ? 200 : 403, ok ? null : "send_off"], `${origin}: ${ok ? "sends" : "refused"}`);
    const overview = (await b.api(admin.session, "GET", "/api/admin/sends")).json;
    assert.deepEqual([overview.enabled, overview.originProblem], [ok, !ok], `${origin}: the administration says why`);
    await b.flush();
    assert.equal(b.box.sent.length, ok ? 1 : 0, `${origin}: ${ok ? "the email goes" : "no email is made"}`);
    if (ok) for (const link of b.box.sent[0]!.text.match(/https?:\/\/\S*(?:\/app\/sent#|\/send\/optout\/|\/send\/report\/|\/follow\?)\S*/g)!) assert.ok(link.startsWith(`${origin}/`), `${link} is built from ${origin}`);
  }
});

test("PURSS_SEND=off is still off with a good origin, and says so without blaming the origin", async (t) => {
  const b = await bootSend({ PURSS_SEND: "off" });
  t.after(b.close);
  const admin = person(b.app, { admin: true, name: "Root" });
  const overview = (await b.api(admin.session, "GET", "/api/admin/sends")).json;
  assert.deepEqual([overview.enabled, overview.originProblem], [false, false]);
});
