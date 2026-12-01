import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { REPORT_REASON_LABELS } from "@purss/domain";
import { bootSend, library, person } from "../send-testing.ts";
import type { SendBoot } from "../send-testing.ts";
import { rowsMentioning } from "../deletion-testing.ts";
import { publicationRow } from "../features-testing.ts";
import { createBasket } from "./collections.ts";
import { nowIso } from "../http.ts";
import { inHtml } from "../translations-testing.ts";

/*
 * The links in an email: the preview (a bearer link whose token never leaves the page's fragment), and the opt-out and report pages
 * (outside /api, no session, no cookie, inert until a button is pressed). They are exercised through real HTTP requests.
 */

type Links = { preview: string; optOut: string; report: string };
const links = (text: string): Links => ({
  preview: /https:\/\/purss\.example\.org\/app\/sent#([A-Za-z0-9_-]+)/.exec(text)![1]!,
  optOut: /https:\/\/purss\.example\.org(\/send\/optout\/[\w.-]+)/.exec(text)![1]!,
  report: /https:\/\/purss\.example\.org(\/send\/report\/[\w.-]+)/.exec(text)![1]!,
});

/** Ada sends her first post to `address`; returns what the email linked to. */
async function sendOne(b: SendBoot, o: { address?: string; note?: string } = {}) {
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: o.address ?? "ben@example.org", ...(o.note ? { note: o.note } : {}) });
  await b.flush();
  const mail = b.box.sent.at(-1)!;
  return { ada, item, mail, ...links(mail.text) };
}

const count = (b: SendBoot, sql: string) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`)!.n;
/** A request with no cookie and no Origin: what a mail program's one-click POST, a scanner or a script sends. */
const bare = (b: SendBoot, method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
  fetch(b.server.base + path, { method, redirect: "manual", headers: body === undefined ? headers : { "content-type": "application/x-www-form-urlencoded", ...headers }, body });

test("a mail scanner's GET of the opt-out or report link changes nothing, however often", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const s = await sendOne(b);
  for (const path of [s.optOut, s.report, s.optOut, s.report]) {
    for (const method of ["GET", "HEAD"]) {
      const r = await bare(b, method, path);
      assert.equal(r.status, 200, `${method} ${path.slice(0, 18)}`);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.equal(r.headers.get("set-cookie"), null, "no cookie is set");
    }
  }
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_blocks"), count(b, "send_reports")], [0, 0, 0]);
  const page = await (await bare(b, "GET", s.optOut)).text();
  assert.match(page, /<form class="card" method="post"/, "the page asks first");
  assert.ok(page.includes(inHtml("Ada")) && page.includes('value="sender"'), "and can name the sender");

  // The preview's token is in the address's fragment, which no scanner or proxy ever sends.
  assert.match(s.mail.text, /https:\/\/purss\.example\.org\/app\/sent#[A-Za-z0-9_-]{43}\n/);
});

test("the one-click POST of a mail program works with no cookie and no Origin, records the opt-out, answers the same for any token, and never redirects", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const s = await sendOne(b);
  const stranger = await sendOne(b, { address: "cy@example.org" });

  const nonsense = await bare(b, "POST", "/send/optout/" + "A".repeat(150), "List-Unsubscribe=One-Click");
  const real = await bare(b, "POST", s.optOut, "List-Unsubscribe=One-Click");
  assert.deepEqual([real.status, nonsense.status], [200, 200]);
  assert.equal(await real.text(), await nonsense.text(), "a good token and a made-up one are answered alike");
  assert.deepEqual([...real.headers.entries()].filter(([k]) => k !== "date" && k !== "keep-alive"), [...nonsense.headers.entries()].filter(([k]) => k !== "date" && k !== "keep-alive"));
  assert.equal(real.headers.get("location"), null, "no redirect");
  assert.equal(real.headers.get("set-cookie"), null);
  assert.equal(count(b, "mail_optouts"), 1);

  // Even with someone else's session cookie attached and a foreign Origin, only the token counts; nothing of the session is read.
  const ben = person(b.app, { email: "ben@example.org" });
  const crossSite = await bare(b, "POST", stranger.optOut, "List-Unsubscribe=One-Click", { cookie: ben.session.cookie, origin: "https://evil.example" });
  assert.equal(crossSite.status, 200);
  assert.equal(count(b, "mail_optouts"), 2);

  // A report token does nothing at the opt-out page, and the other way round.
  const third = await sendOne(b, { address: "dee@example.org" });
  await bare(b, "POST", third.optOut.replace("/optout/", "/report/"), "reason=spam");
  await bare(b, "POST", third.report.replace("/report/", "/optout/"), "scope=all");
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_reports")], [2, 0]);

  // The address opted out gets no more email, from anyone; others still do.
  const before = b.box.sent.length;
  const ada = person(b.app, { name: "Ada Two" });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: "ben@example.org" });
  await b.send(ada, { targetId: item, address: "eve@example.org" });
  await b.flush();
  assert.deepEqual(b.box.sent.slice(before).map((m) => m.to), ["eve@example.org"]);

  // The body is small: a large one is refused, not read.
  const big = await bare(b, "POST", s.optOut, "x=" + "y".repeat(20_000));
  assert.equal(big.status, 413);
});

test("only stopping one sender's email: the address still gets other people's", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const s = await sendOne(b);
  assert.equal((await bare(b, "POST", s.optOut, "scope=sender")).status, 200);
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL")], [0, 1]);
  const before = b.box.sent.length;
  const again = await b.send(s.ada, { targetId: s.item, address: "ben@example.org" });
  assert.equal(again.status, 200);
  const other = person(b.app, { name: "Other" });
  await b.send(other, { targetId: library(b.app, other).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.equal(b.box.sent.slice(before).length, 1, "the blocked sender's second send is not mailed; the other sender's is");
});

test("reporting from the email keeps the send as it was; a report that can't be tied to a send keeps nothing", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const s = await sendOne(b, { note: "Take a look" });
  const page = await (await bare(b, "GET", s.report)).text();
  assert.ok(page.includes(inHtml(REPORT_REASON_LABELS.spam)) && page.includes(`action="${s.report}"`));
  assert.equal((await bare(b, "POST", s.report, "reason=nonsense")).status, 200);
  assert.equal(count(b, "send_reports"), 0, "an unknown reason is not a report");
  const done = await bare(b, "POST", s.report, "reason=harassment&details=" + encodeURIComponent("they keep sending these"));
  assert.equal(await done.text(), await (await bare(b, "POST", "/send/report/" + "B".repeat(150), "reason=harassment")).text(), "a report that can't be tied to a send is thanked the same");
  assert.ok((await bare(b, "GET", "/send/report/" + "B".repeat(150))).ok);
  const row = b.app.db.get<{ reason: string; details: string; reporter_account_id: string | null; note: string; sender_address: string; snapshot: string }>("SELECT * FROM send_reports")!;
  assert.deepEqual([row.reason, row.details, row.reporter_account_id, row.note, row.sender_address, JSON.parse(row.snapshot).title], ["harassment", "they keep sending these", null, "Take a look", s.ada.email, "Tidal flats part 1"]);
  assert.equal(count(b, "send_reports"), 1, "the same email reports once while the report is open");
  const admin = person(b.app, { admin: true, name: "Admin" });
  const listed = (await b.api(admin.session, "GET", "/api/admin/send-reports")).json;
  assert.deepEqual([listed.length, listed[0].via, listed[0].sender.address, listed[0].card.title], [1, "email", s.ada.email, "Tidal flats part 1"]);
});

test("the preview: anyone with the token reads it, signed in or not; it changes nothing and makes no card", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  person(b.app, { email: "ben@example.org", name: "Ben" });
  const s = await sendOne(b, { address: "ben@example.org", note: "For you" });
  const cardsBefore = count(b, "received_cards");
  const stateBefore = JSON.stringify([b.app.db.all("SELECT * FROM sends"), b.app.db.all("SELECT * FROM received_cards"), b.app.db.all("SELECT * FROM notifications")]);

  const signedOut = await b.api(null, "POST", "/api/sends/preview", { token: s.preview });
  assert.equal(signedOut.status, 200);
  assert.deepEqual([signedOut.json.card.title, signedOut.json.sender, signedOut.json.note], ["Tidal flats part 1", { name: "Ada", address: s.ada.email }, "For you"]);
  assert.equal(signedOut.headers.get("cache-control"), "no-store");
  assert.equal(signedOut.headers.get("referrer-policy"), "no-referrer");
  const asStranger = await b.api(person(b.app).session, "POST", "/api/sends/preview", { token: s.preview });
  assert.equal(asStranger.text, signedOut.text, "a signed-in account sees the same, and gets no card of its own");
  assert.equal(count(b, "received_cards"), cardsBefore);
  assert.equal(JSON.stringify([b.app.db.all("SELECT * FROM sends"), b.app.db.all("SELECT * FROM received_cards"), b.app.db.all("SELECT * FROM notifications")]), stateBefore, "reading changed nothing");

  // One answer for a token that never was, one that expired, and one whose sender has gone.
  const never = await b.api(null, "POST", "/api/sends/preview", { token: "N".repeat(43) });
  b.app.db.run("UPDATE sends SET expires_at = ?", new Date(Date.now() - 1000).toISOString());
  const expired = await b.api(null, "POST", "/api/sends/preview", { token: s.preview });
  assert.deepEqual([never.status, expired.status, expired.text], [404, 404, never.text]);
  assert.equal(never.json.error.message, server.send.errors.previewGone);
  b.app.db.run("UPDATE sends SET expires_at = ?", new Date(Date.now() + 86400_000).toISOString());
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: s.preview })).status, 200);
  b.app.db.run("INSERT INTO account_deletions (account_id, request_id, requested_at, due_at, state) VALUES (?, 'req_x', ?, ?, 'pending')", s.ada.accountId, nowIso(), nowIso());
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: s.preview })).text, never.text, "a sender who has asked to leave stops their links");
  b.app.db.run("DELETE FROM account_deletions");
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: "short" })).status, 400);
  // The preview of a published page rechecks that the page is live.
  const page = person(b.app, { name: "Pam" });
  const pub = publicationRow(b.app, page, "basket", createBasket(b.app, page, { name: "Shelf", captureMode: "metadata" }).id);
  await b.send(page, { kind: "publication", targetId: pub, address: "ben@example.org" });
  await b.flush();
  const pageToken = links(b.box.sent.at(-1)!.text).preview;
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: pageToken })).status, 200);
  b.app.db.run("UPDATE publications SET status = 'paused' WHERE id = ?", pub);
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: pageToken })).status, 404, "a page taken down or paused can't be previewed from an old email");
});

test("the token appears in no log, no stored row and no error, and the address of someone with no account is kept nowhere readable", async (t) => {
  const logs: string[] = [];
  const spy = (level: "log" | "warn" | "error" | "info") => { const real = console[level]; console[level] = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); }; return () => { console[level] = real; }; };
  const restore = (["log", "warn", "error", "info"] as const).map(spy);
  t.after(() => restore.forEach((r) => r()));
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  await b.api(ada.session, "PUT", "/api/sends/people/remember", { remember: false });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: "private.person@example.org" });
  await b.flush();
  const mail = b.box.sent.at(-1)!;
  const l = links(mail.text);
  for (const token of [l.preview, l.optOut.split("/").pop()!, l.report.split("/").pop()!]) {
    await b.api(null, "POST", "/api/sends/preview", { token });
    await b.api(person(b.app).session, "POST", "/api/sends/preview", { token: token + "!" });
    await bare(b, "POST", `/send/optout/${token}`, "scope=sender");
    await bare(b, "GET", `/send/report/${token}`);
  }
  // And once the send has expired, so the real token is the one that finds nothing.
  b.app.db.run("UPDATE sends SET expires_at = ?", new Date(Date.now() - 1000).toISOString());
  assert.equal((await b.api(null, "POST", "/api/sends/preview", { token: l.preview })).status, 404);
  const everything = JSON.stringify([logs, b.app.db.all("SELECT * FROM mail_log")]);
  for (const secret of [l.preview, l.optOut.split("/").pop()!, l.report.split("/").pop()!, "private.person@example.org"]) {
    assert.ok(!everything.includes(secret), "not in a log or in the send log");
    assert.deepEqual(rowsMentioning(b.app, [secret]), [], "not in any stored row");
  }
  assert.ok(b.app.db.all("SELECT * FROM mail_log").every((r: any) => /^p•••@example\.org$/.test(r.recipient) || r.recipient === "•••"), "the log holds a masked address");
});
