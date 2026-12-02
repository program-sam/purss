import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { newId } from "@purss/domain";
import { server } from "@purss/translations/server";
import { createBasket } from "./collections.ts";
import { bootSend, library, person, removeAccount } from "../send-testing.ts";
import type { SendBoot } from "../send-testing.ts";
import { openDatabase } from "../db/database.ts";
import { acceptSend, forgetAllPeople, listPeople, purgeSends, SEND_ACCEPT_WINDOW_MAX } from "./sends.ts";
import { clearSendHold, prepareSend, recipientKey, setSendHold } from "./send-keys.ts";
import { sendableLink } from "./send-targets.ts";
import { breakLinks } from "./send-text.ts";
import { diskOverride } from "./storage.ts";
import { sendUse } from "./send-limits.ts";
import { keepCard, listCards } from "./send-cards.ts";
import { dispatchPending, sendTick } from "./send-dispatch.ts";
import { listNotifications, pruneNotifications } from "./notifications.ts";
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

test("what can be sent: the card is projected from public fields, and private, key-bearing and local things are refused as destinations", async (t) => {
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

  // Only an item is sent: a source or a published page is not a kind, to look at or to send.
  for (const kind of ["source", "publication"]) {
    assert.equal((await b.api(ada.session, "GET", `/api/sends/targets/${kind}/${lib.sourceId}`)).status, 400, kind);
    assert.equal((await b.send(ada, { kind: kind as "item", targetId: lib.sourceId, address: "ben@example.org" })).status, 400, kind);
  }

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
    assert.equal(r.status, 400, `${JSON.stringify(bad)} is refused`);
  }
  const noteLink = await b.send(ada, { targetId: one, address: "ben@example.org", note: "see https://evil.example/login" });
  assert.deepEqual([noteLink.status, noteLink.json.error.message], [400, errors.noteHasAddress]);
  for (const note of ["visit www.evil.example now", "try evil.example/login", "ｗｗｗ．ｅｖｉｌ．ｅｘａｍｐｌｅ", "mailto:x@evil.example"]) {
    assert.equal((await b.send(ada, { targetId: one, address: "ben@example.org", note })).status, 400, note);
  }
  assert.equal((await b.api(ada.session, "POST", "/api/sends", { requestId: "short", kind: "item", targetId: one, address: "ben@example.org" })).status, 400);
  assert.equal(count(b, "send_attempts"), 2, "nothing refused made a send");
});

test("the same request again is answered as before after a pause, a hold or a limit, however it is spelled; a changed one under its id is refused; a new id meets the rules as they are", async (t) => {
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

test("a request with no note, a null note, an empty one and a blank one is one request; a field of the wrong type is another", async (t) => {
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

test("what a request is stored as depends on the installation's Send key, so a copy of the database says nothing about the address without it", async (t) => {
  const b = await bootSend({ PURSS_SEND_PER_ADDRESS: "10" });
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  const stored = () => b.app.db.all<{ fingerprint: string; recipient_key: string }>("SELECT fingerprint, recipient_key FROM send_attempts ORDER BY created_at, id");
  const sendAgain = async (requestId: string) => assert.equal((await b.send(ada, { targetId: item, address: "Ben@Example.org", note: "A note", requestId })).status, 200);

  await sendAgain("req-keyed-0001");
  await sendAgain("req-keyed-0002");
  const [one, two] = stored() as [ReturnType<typeof stored>[number], ReturnType<typeof stored>[number]];
  assert.equal(one.fingerprint, two.fingerprint, "the same request is the same fingerprint under one key");
  assert.notEqual(one.fingerprint, one.recipient_key, "and it is not the address's own key");

  // The administrator accepts another key: what is stored for the same request and address is different.
  writeFileSync(path.join(b.app.config.secretsDir, "send-key"), "another-send-key-entirely\n");
  prepareSend(b.app);
  clearSendHold(b.app);
  await sendAgain("req-keyed-0003");
  const [, , three] = stored() as [unknown, unknown, ReturnType<typeof stored>[number]];
  assert.notEqual(three.fingerprint, one.fingerprint, "the request's fingerprint depends on the key");
  assert.notEqual(three.recipient_key, one.recipient_key, "and so does the address's key");
});

test("reserved and special-use names, a named credential of any length in a query or a decoded path, and a user name are not sendable", () => {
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

test("a word that could be read as an address is broken the way it is detected, under NFKC too, and a scheme is dropped", () => {
  const ZW = "​";
  const linkable = /(?:[0-9a-f]{1,4}:(?:[0-9a-f]{1,4}:){1,6}[0-9a-f]{1,4}|::[0-9a-f]|\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.[a-z0-9]|\bmailto:\S|[a-z0-9-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]*:[0-9a-f:.]*\]|[^\s@]+@[a-z0-9-]+\.)/i;
  const inputs = [
    "see https://evil.example/login now", "(https://evil.com)", "\"www.evil.com\"", "<evil.com>", ".evil.com", "ｅｖｉｌ．ｃｏｍ", "evil。com", "evil｡com", "evil．com",
    "ｈｔｔｐｓ：／／evil.com", "192.168.0.1/admin", "1.1.1.1", "[::1]:8080/x", "[2001:db8::1]", "[https://localhost]", "[https://docs.purss.app]", "<https://evil.com>", "«https://evil.com»", "2001:4860:4860::8888", "::1", "fe80::1", "2001:db8:0:0:0:0:2:1", "JAVASCRIPT:alert(1)", "mailto:x@evil.com", "x@evil.com", "ftp://evil.com", "data:text/html,evil.com", "evil.com/path?x=1#y",
  ];
  for (const text of inputs) {
    const out = breakLinks(text);
    assert.ok(!linkable.test(out.normalize("NFKC").replace(/[。｡]/g, ".")), `${JSON.stringify(text)} left a readable address in ${JSON.stringify(out)}`);
    assert.ok(!/(?:https?|ftps?|mailto|javascript|data):/i.test(out.replaceAll(ZW, "").normalize("NFKC")), `${JSON.stringify(text)} kept its scheme`);
  }
  assert.equal(breakLinks("see https://evil.example/login now").replaceAll(ZW, ""), "see evil.example/login now", "the words stay, the scheme goes");
  for (const plain of ["Tidal flats and sediment", "Version 2.0 and U.S.A. e.g. fine", "Part 3: the return", "5.5 million", "Ratio 3:1 at 12:30", "10:30:15", "1:2:3:4"]) assert.equal(breakLinks(plain), plain, plain);
});

test("an item's card follows its source by a public http(s) feed, or by a bridged source's own page; nothing is guessed, and the item is still sent when there is nothing to follow", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const card = async (title: string, feed: string, site: string | null) => {
    const lib = library(b.app, ada, { title, feed });
    b.app.db.run("UPDATE sources SET feed_url = ?, site_url = ? WHERE id = ?", feed, site, lib.sourceId);
    const target = (await b.api(ada.session, "GET", `/api/sends/targets/item/${lib.itemIds[0]}`)).json;
    assert.ok(!JSON.stringify(target).includes("bridge:"), `${title}: a descriptor is never an address`);
    return target;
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
  assert.deepEqual([descriptorOnly.sendable, descriptorOnly.card.followAddress], [true, null], "nothing to follow, and the item is still sent");
  const local = await card("Local", "http://192.168.0.2/feed", null);
  assert.deepEqual([local.sendable, local.card.followAddress], [true, null]);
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

test("the ceilings count what was handed on whoever sent it, and deleting an account or its sends gives nothing back", async (t) => {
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
  // They go after 24 hours.
  purgeSends(b.app, Date.now() + 25 * 3600_000);
  assert.equal(count(b, "send_reservations"), 0);
});

test("too many accepted lately, or a full disk, gets one neutral 503 whoever the address belongs to; what is old goes whether or not anything drains", async (t) => {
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

test("the busy answer counts what was accepted, so it is the same whatever becomes of a send: an opt-out, a block, an address over its ceiling", async (t) => {
  const b = await bootSend({ PURSS_SEND_DAILY_LIMIT: "100000", PURSS_SEND_NEW_ADDRESSES: "100000", PURSS_SEND_PER_ADDRESS: "1" });
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  const variants: [string, (address: string) => void][] = [
    ["an ordinary address", () => {}],
    ["an address that opted out", (address) => { b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, address), nowIso()); }],
    ["an address whose account blocked the sender", (address) => { const m = person(b.app, { email: address, name: "Ben" }); b.app.db.run("INSERT INTO send_blocks (id, account_id, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'A', 'a@example.org', ?)", newId("sbk"), m.accountId, ada.accountId, nowIso()); }],
    ["an address over its ceiling", (address) => { b.app.db.run("INSERT INTO send_reservations (recipient_key, at) VALUES (?, ?)", recipientKey(b.app, address), nowIso()); }],
  ];
  const answers: unknown[] = [];
  for (const [i, [name, setup]] of variants.entries()) {
    b.app.db.run("DELETE FROM send_accepts");
    const address = `target${i}@example.org`;
    setup(address);
    // One short of a full window: the one real send to this address is the last that fits, and the next is not.
    for (let n = 1; n < SEND_ACCEPT_WINDOW_MAX; n++) b.app.db.run("INSERT INTO send_accepts (at) VALUES (?)", nowIso());
    clearRateLimit(`send:${ada.accountId}`);
    assert.deepEqual(acceptSend(b.app, ada, { requestId: `fill-${i}-abcdefgh`, kind: "item", targetId: item, address }), { ok: true }, `${name}: the last one that fits is accepted`);
    await b.flush();
    const next = await b.send(ada, { targetId: item, address: "someone.else@example.org" });
    const again = await b.send(ada, { targetId: item, address });
    answers.push([next.status, next.json.error.code, next.json.error.message, next.headers.get("retry-after") !== null, again.status]);
  }
  assert.deepEqual(answers, variants.map(() => [503, "send_busy", errors.busy, true, 503]), "every variant is told the same: busy");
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

test("every notification about a card still waiting is listed first, however many there are, and none is pruned by count until its card is handled", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const real = listNotifications(b.app, ben)[0]!;
  assert.deepEqual([real.kind, real.pinned], ["sent", true]);
  const expires = new Date(Date.now() + 86400_000).toISOString();
  for (let i = 0; i < 200; i++) {
    const card = newId("crd");
    b.app.db.run("INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, created_at, expires_at) VALUES (?, ?, ?, 'item', '{}', 'Ada', 'ada@example.org', ?, ?)", card, ben.accountId, `snd_${String(i).padStart(26, "0")}`, nowIso(), expires);
    b.app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, data, created_at) VALUES (?, ?, 'sent', 't', ?, ?, ?)", newId("ntf"), ben.accountId, `sent:${i}`, JSON.stringify({ cardId: card }), new Date(Date.now() - 1000 * (300 - i)).toISOString());
  }
  const fill = (n: number) => b.app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at) VALUES (?, ?, 'arrivals', 'New', ?, ?)", `ntf_fill${n}`, ben.accountId, `fill:${n}`, new Date(Date.now() + 1000 + n).toISOString());
  for (let n = 0; n < 60; n++) fill(n);
  const listed = listNotifications(b.app, ben);
  assert.equal(listed.filter((n) => n.kind === "sent").length, 201, "all of them, though only 50 others are");
  assert.ok(listed.slice(0, 201).every((n) => n.kind === "sent" && n.pinned), "and first, though sixty newer ones follow them");
  assert.equal(listed.length, 251);

  for (let n = 60; n < 560; n++) fill(n);
  pruneNotifications(b.app, ben.accountId);
  assert.equal(count(b, "notifications WHERE account_id = ? AND kind = 'sent'", ben.accountId), 201, "not pruned by count while their cards wait");
  assert.equal(count(b, "notifications WHERE account_id = ? AND kind = 'arrivals'", ben.accountId), 500, "everything else is held to the newest 500");
  await b.api(ben.session, "POST", `/api/sends/cards/${real.cardId}/handle`);
  pruneNotifications(b.app, ben.accountId);
  assert.equal(b.app.db.get("SELECT 1 FROM notifications WHERE id = ?", real.id), undefined, "handled, it is pruned like any other");
});

test("a notification's title names the sender and what was sent, whatever its kind, and its body is the item's full title", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const lib = library(b.app, ada, { title: "Sediment Letters", posts: 6 });
  const kinds = Object.keys(server.send.notification.types);
  assert.equal(kinds.length, 6);
  const titles = new Set<string>();
  for (const [i, kind] of kinds.entries()) {
    b.app.db.run("UPDATE items SET kind = ? WHERE id = ?", kind, lib.itemIds[i]!);
    const to = person(b.app, { name: `Reader ${i}`, email: `reader${i}@example.org` });
    await b.send(ada, { targetId: lib.itemIds[i]!, address: to.email });
    await b.flush();
    const [note] = listNotifications(b.app, to);
    assert.deepEqual([note?.title, note?.body], [server.send.notification.title("Ada", server.send.notification.types[kind]!), `Tidal flats part ${i + 1}`], kind);
    titles.add(note!.title);
  }
  assert.equal(titles.size, kinds.length, "each kind is named by its own words");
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
