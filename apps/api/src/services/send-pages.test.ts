import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { REPORT_REASON_LABELS, SEND_REPORT_REASONS } from "@purss/domain";
import { bootSend, library, person, removeAccount } from "../send-testing.ts";
import type { SendBoot } from "../send-testing.ts";
import { rowsMentioning } from "../deletion-testing.ts";
import { clearRateLimit, nowIso } from "../http.ts";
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

/** The pages answer 60 requests in ten minutes from one address, and every test here is that address: each starts with the pace unspent. */
const boot = () => { for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) clearRateLimit(`send-page:${peer}`); return bootSend(); };
const count = (b: SendBoot, sql: string) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`)!.n;
/** A request with no cookie and no Origin: what a mail program's one-click POST, a scanner or a script sends. */
const bare = (b: SendBoot, method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
  fetch(b.server.base + path, { method, redirect: "manual", headers: body === undefined ? headers : { "content-type": "application/x-www-form-urlencoded", ...headers }, body });

test("a mail scanner's GET of the opt-out or report link changes nothing, however often", async (t) => {
  const b = await boot();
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
  const b = await boot();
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
  const b = await boot();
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
  const b = await boot();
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

test("a POST that asks for nothing recognised does nothing, whatever its body or content type, and is answered as if it had", async (t) => {
  const b = await boot();
  t.after(b.close);
  const s = await sendOne(b);
  const generic = await (await bare(b, "POST", s.optOut, "scope=all")).text();
  b.app.db.run("DELETE FROM mail_optouts");
  const nothingRecorded = () => [count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL"), count(b, "send_reports")];
  for (const body of ["", "x=1", "scope=", "scope=nonsense", "scope=ALL", "List-Unsubscribe=Other", "list-unsubscribe=One-Click", JSON.stringify({ scope: "all" })]) {
    assert.equal(await (await bare(b, "POST", s.optOut, body)).text(), generic, `${JSON.stringify(body)}: the answer is the same`);
    assert.deepEqual(nothingRecorded(), [0, 0, 0], `${JSON.stringify(body)} did nothing`);
  }
  // Only a form can ask: the right fields in any other encoding are not asked.
  const notForms: [string, string][] = [["application/json", JSON.stringify("scope=all")], ["application/json", JSON.stringify({ scope: "all" })], ["text/plain", "scope=all"], ["application/octet-stream", "scope=all"], ["", "scope=all"], ["application/x-www-form-urlencoded-not", "scope=all"]];
  for (const [type, body] of notForms) {
    assert.equal(await (await bare(b, "POST", s.optOut, body, { "content-type": type })).text(), generic, `${type || "no type"}: the answer is the same`);
    await bare(b, "POST", s.report, "reason=spam", { "content-type": type });
  }
  assert.deepEqual(nothingRecorded(), [0, 0, 0], "none of them did anything");
});

test("stopping one sender whose send has gone is not stopping everyone; the one-click form still stops everything", async (t) => {
  const b = await boot();
  t.after(b.close);
  const s = await sendOne(b);
  removeAccount(b.app, s.ada.accountId);
  assert.equal(count(b, "sends"), 0);
  assert.equal((await bare(b, "POST", s.optOut, "scope=sender")).status, 200);
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_blocks WHERE recipient_key IS NOT NULL")], [0, 0], "nothing was recorded");
  await bare(b, "POST", s.optOut, "List-Unsubscribe=One-Click");
  assert.equal(count(b, "mail_optouts"), 1);
});

test("a multipart form is read only when its framing is exact: the closing delimiter is a line of its own, and any part that is not a field rejects the whole form", async (t) => {
  const b = await boot();
  t.after(b.close);
  const s = await sendOne(b);
  const boundary = "----formboundary7";
  const close = `--${boundary}--`;
  const part = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const post = (path: string, body: string) => bare(b, "POST", path, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  // Each malformed body, made for a field and its value (scope=all for the opt-out page, reason=spam for the report page).
  const bad: [string, (name: string, value: string) => string][] = [
    ["a closing delimiter with trailing text after it", (n, v) => `${part(n, v)}${close}junk`],
    ["a closing delimiter with more lines after it", (n, v) => `${part(n, v)}${close}\r\nlater\r\n`],
    ["a closing delimiter that continues its own line", (n, v) => `${part(n, v)}--${boundary}--x\r\n`],
    ["a part that is not a field before a valid field", (n, v) => `--${boundary}\r\nX-Other: 1\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a part with a second header before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="x"\r\nX-Other: 1\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a part whose only header is not a Content-Disposition", (n, v) => `--${boundary}\r\nX-Other: name="${n}"\r\n\r\n${v}\r\n${close}\r\n`],
    ["a part whose Content-Disposition is not form-data", (n, v) => `--${boundary}\r\nContent-Disposition: attachment; name="${n}"\r\n\r\n${v}\r\n${close}\r\n`],
    ["text before the first delimiter", (n, v) => `preamble\r\n${part(n, v)}${close}\r\n`],
    ["a closing delimiter in the middle", (n, v) => `${part(n, v)}${close}\r\n${part("x", "y")}${close}\r\n`],
    ["no closing delimiter", (n, v) => part(n, v)],
    ["no closing delimiter and no line break after the value", (n, v) => part(n, v).slice(0, -2)],
    // The header block of a part is one header line: a name that holds a line break, or a header folded over lines, is not a field.
    ["a field name with a line feed inside the quotes before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="a\nb"\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a field name with a line break inside the quotes before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="a\r\nb"\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a header folded over two lines before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition:\r\n form-data; name="x"\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a name that is itself the wanted field with a line break after it", (n) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}\n"\r\n\r\nall\r\n${close}\r\n`],
  ];
  const accepted: string[] = [];
  for (const [what, make] of bad) {
    await post(s.optOut, make("scope", "all"));
    if (count(b, "mail_optouts") > 0) accepted.push(`${what} (opt-out)`);
    await post(s.report, make("reason", "spam"));
    if (count(b, "send_reports") > 0) accepted.push(`${what} (report)`);
    b.app.db.run("DELETE FROM mail_optouts");
    b.app.db.run("DELETE FROM send_reports");
  }
  assert.deepEqual(accepted, [], "each of these asks for nothing");
  // The exact framing still works, with or without the final line break.
  await post(s.optOut, `${part("scope", "all")}${close}`);
  assert.equal(count(b, "mail_optouts"), 1, "the closing delimiter with nothing after it");
  await post(s.report, `${part("reason", "spam")}${close}\r\n`);
  assert.equal(count(b, "send_reports"), 1, "the closing delimiter and one line break");
});

test("an opt-out or report link altered by a character, or made by another installation, does nothing and is answered like any made-up one", async (t) => {
  const b = await boot();
  t.after(b.close);
  const s = await sendOne(b);
  const elsewhere = await boot();
  t.after(elsewhere.close);
  const foreign = await sendOne(elsewhere);
  const flip = (token: string, at: number) => token.slice(0, at) + (token[at] === "A" ? "B" : "A") + token.slice(at + 1);
  const generic = await (await bare(b, "POST", "/send/optout/" + "A".repeat(150), "scope=all")).text();
  const altered = (path: string) => { const i = path.lastIndexOf("/") + 1; return [flip(path, path.length - 1), flip(path, i + 20), path + "A", path.slice(0, -1)]; };
  for (const path of [...altered(s.optOut), foreign.optOut]) assert.equal(await (await bare(b, "POST", path, "scope=all")).text(), generic, path.slice(0, 30));
  for (const path of [...altered(s.report), foreign.report]) await bare(b, "POST", path, "reason=spam&details=x");
  assert.deepEqual([count(b, "mail_optouts"), count(b, "send_blocks"), count(b, "send_reports")], [0, 0, 0]);
  assert.equal((await bare(b, "POST", s.optOut, "scope=all")).status, 200);
  assert.equal(count(b, "mail_optouts"), 1, "the link as it was sent still works");
});

test("reporting from an email is once for each send, even after a dismissal, and the report and its audit event stand or fall together, naming neither token nor address", async (t) => {
  const b = await boot();
  t.after(b.close);
  const admin = person(b.app, { admin: true, name: "Root" });
  const s = await sendOne(b, { address: "private.reader@example.org" });
  const token = s.report.split("/").pop()!;

  b.app.db.run("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'no audit'); END");
  const failed = await bare(b, "POST", s.report, "reason=spam");
  assert.ok(failed.status >= 500 || count(b, "send_reports") === 0);
  assert.equal(count(b, "send_reports"), 0, "an audit event that can't be written takes the report with it");
  b.app.db.run("DROP TRIGGER fail_audit");

  for (let i = 0; i < 3; i++) await bare(b, "POST", s.report, "reason=spam&details=again");
  assert.equal(count(b, "send_reports"), 1);
  const id = (await b.api(admin.session, "GET", "/api/admin/send-reports")).json[0].id as string;
  await b.api(admin.session, "POST", `/api/admin/send-reports/${id}/dismiss`);
  await bare(b, "POST", s.report, "reason=harassment");
  assert.equal(count(b, "send_reports"), 1, "dismissed, it is still the one report of that email");
  const audits = b.app.db.all<{ actor_account_id: string | null; target: string | null; detail: string | null; action: string }>("SELECT * FROM audit_events WHERE action = 'send_report'");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.actor_account_id, null);
  const text = JSON.stringify(audits);
  for (const secret of [token, "private.reader", "example.org", b.app.db.get<{ id: string }>("SELECT id FROM sends")!.id]) assert.ok(!text.includes(secret), `the audit holds no ${secret}`);
});

test("a report's origin is its own column: a card report whose reporter has gone is still a card report, and doesn't stand in for the email's", async (t) => {
  const b = await boot();
  t.after(b.close);
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const admin = person(b.app, { admin: true, name: "Root" });
  const s = await sendOne(b, { address: "ben@example.org" });
  const cardId = (await b.api(ben.session, "GET", "/api/sends/cards")).json[0].id as string;
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${cardId}/report`, { reason: "spam" })).status, 200);
  removeAccount(b.app, ben.accountId);
  assert.equal(b.app.db.get<{ origin: string; reporter_account_id: string | null }>("SELECT origin, reporter_account_id FROM send_reports")!.reporter_account_id, null, "the reporter has gone");
  // The email still has its own report, and the card's is not mistaken for it.
  await bare(b, "POST", s.report, "reason=harassment");
  assert.deepEqual(b.app.db.all<{ origin: string }>("SELECT origin FROM send_reports ORDER BY created_at, id").map((r) => r.origin).sort(), ["card", "email"]);
  assert.deepEqual((await b.api(admin.session, "GET", "/api/admin/send-reports")).json.map((r: { via: string }) => r.via).sort(), ["card", "email"], "and the administrator is told which came from where");
});

test("copyright is not a reason to report something sent: the card's report and the email's page refuse it, and an old report keeps its stored reason", async (t) => {
  const b = await boot();
  t.after(b.close);
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const admin = person(b.app, { admin: true, name: "Root" });
  const s = await sendOne(b, { address: "ben@example.org" });
  const cards = (await b.api(ben.session, "GET", "/api/sends/cards")).json as { id: string }[];
  assert.equal(cards.length, 1);
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${cards[0]!.id}/report`, { reason: "copyright", details: "" })).status, 400, "copyright is not a reason for something sent");
  assert.equal(count(b, "send_reports"), 0);
  // The email's page lists the reasons the card's report accepts, and a POST naming copyright records nothing.
  const page = await (await bare(b, "GET", s.report)).text();
  assert.equal(page.includes('value="copyright"'), false, "the page offers no copyright");
  for (const reason of SEND_REPORT_REASONS) assert.ok(page.includes(`value="${reason}"`), `the page offers ${reason}`);
  await bare(b, "POST", s.report, "reason=copyright");
  assert.equal(count(b, "send_reports"), 0, "copyright from the email records nothing");
  // A report stored when copyright was still a reason is listed with the reason it was made with.
  b.app.db.run("INSERT INTO send_reports (id, send_id, sender_account_id, origin, reporter_account_id, kind, snapshot, sender_name, sender_address, note, reason, details, created_at) SELECT 'srp_old', id, sender_account_id, 'email', NULL, kind, snapshot, sender_name, sender_address, note, 'copyright', 'long ago', ? FROM sends LIMIT 1", new Date().toISOString());
  const listed = (await b.api(admin.session, "GET", "/api/admin/send-reports?status=all")).json as { id: string; reason: string }[];
  assert.deepEqual(listed.map((r) => [r.id, r.reason]), [["srp_old", "copyright"]], "an old report keeps its stored reason");
});

test("the preview: anyone with the token reads it, signed in or not; it changes nothing and makes no card", async (t) => {
  const b = await boot();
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
});

test("the token appears in no log, no stored row and no error, and the address of someone with no account is kept nowhere readable", async (t) => {
  const logs: string[] = [];
  const spy = (level: "log" | "warn" | "error" | "info") => { const real = console[level]; console[level] = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); }; return () => { console[level] = real; }; };
  const restore = (["log", "warn", "error", "info"] as const).map(spy);
  t.after(() => restore.forEach((r) => r()));
  const b = await boot();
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
