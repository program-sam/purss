import test from "node:test";
import assert from "node:assert/strict";
import { bootSend, library, person } from "../send-testing.ts";
import { server } from "@purss/translations/server";

/*
 * What an administrator sees of Send: counts for each sender and the content of what was reported, nothing else; and what they can do:
 * dismiss a report, pause a sender (with a reason, and a recent sign-in), let them send again.
 */

const errors = server.send.errors;

test("an administrator sees counts for each sender, never what was sent or to whom, and the reported card only once it is reported", async (t) => {
  const b = await bootSend({ PURSS_SEND_DAILY_LIMIT: "4", PURSS_SEND_NEW_ADDRESSES: "3" });
  t.after(b.close);
  const admin = person(b.app, { admin: true, name: "Root" });
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const quiet = person(b.app, { name: "Quiet" });
  const item = library(b.app, ada).itemIds[0]!;
  for (const to of ["ben@example.org", "cy@example.org", "dee@example.org", "ben@example.org"]) { await b.send(ada, { targetId: item, address: to, note: "Hello" }); await b.flush(); }
  assert.equal((await b.send(ada, { targetId: item, address: "eve@example.org" })).status, 429);
  const card = (await b.api(ben.session, "GET", "/api/sends/cards")).json[0];
  const optOut = /\/send\/optout\/[\w.-]+/.exec(b.box.sent.find((m) => m.to === "cy@example.org")!.text)![0];
  await fetch(b.server.base + optOut, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "scope=all" });

  const quietOverview = (await b.api(admin.session, "GET", "/api/admin/sends")).json;
  assert.deepEqual(quietOverview.senders.map((s: any) => s.accountId), [ada.accountId], "a person who sent nothing isn't listed");
  assert.deepEqual(quietOverview.senders[0], { accountId: ada.accountId, name: "Ada", email: ada.email, sends24h: 4, sendsTotal: 4, newAddresses: 3, reports: 0, refusals: 1, optOuts: 1, paused: null });
  assert.deepEqual([quietOverview.enabled, quietOverview.hold, quietOverview.queue, quietOverview.health.status], [true, null, { waiting: 0, oldest: null }, "ok"]);
  const text = JSON.stringify(quietOverview);
  for (const secret of ["ben@example.org", "cy@example.org", "Tidal flats", "Hello", item]) assert.ok(!text.includes(secret), `the overview doesn't hold ${secret}`);
  assert.deepEqual((await b.api(admin.session, "GET", "/api/admin/send-reports")).json, [], "nothing reported, nothing shown");

  await b.api(ben.session, "POST", `/api/sends/cards/${card.id}/report`, { reason: "harassment", details: "again and again" });
  const reports = (await b.api(admin.session, "GET", "/api/admin/send-reports")).json;
  assert.equal(reports.length, 1);
  assert.deepEqual([reports[0].reason, reports[0].details, reports[0].via, reports[0].note, reports[0].card.title, reports[0].sender], ["harassment", "again and again", "card", "Hello", "Tidal flats part 1", { accountId: ada.accountId, name: "Ada", address: ada.email, paused: false, openReports: 1 }]);
  assert.equal((await b.api(admin.session, "GET", "/api/admin/sends")).json.senders[0].reports, 1);

  // Only an administrator sees any of it.
  for (const path of ["/api/admin/sends", "/api/admin/send-reports"]) assert.equal((await b.api(quiet.session, "GET", path)).status, 403);
  assert.equal((await b.api(null, "GET", "/api/admin/sends")).status, 401);
});

test("pausing a sender stops their sends, closes their open reports as acted on, and can be undone; dismissing a report is audited too", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const admin = person(b.app, { admin: true, name: "Root" });
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const item = library(b.app, ada).itemIds[0]!;
  for (const to of ["ben@example.org", "ben@example.org"]) { await b.send(ada, { targetId: item, address: to }); await b.flush(); }
  const [first, second] = (await b.api(ben.session, "GET", "/api/sends/cards")).json;
  await b.api(ben.session, "POST", `/api/sends/cards/${first.id}/report`, { reason: "spam" });
  await b.api(ben.session, "POST", `/api/sends/cards/${second.id}/report`, { reason: "other" });
  const [r1, r2] = (await b.api(admin.session, "GET", "/api/admin/send-reports")).json;

  assert.equal((await b.api(admin.session, "POST", `/api/admin/send-reports/${r1.id}/dismiss`)).status, 200);
  assert.equal((await b.api(admin.session, "POST", `/api/admin/send-reports/${r1.id}/dismiss`)).status, 404, "once");

  const stale = person(b.app, { admin: true, authAgeSeconds: 3600 });
  assert.equal((await b.api(stale.session, "POST", `/api/admin/sends/senders/${ada.accountId}/pause`, { reason: "reported twice" })).json.error.code, "step_up");
  assert.equal((await b.api(admin.session, "POST", `/api/admin/sends/senders/${ada.accountId}/pause`, { reason: "x" })).status, 400, "a reason is needed");
  assert.equal((await b.api(admin.session, "POST", `/api/admin/sends/senders/acc_nope/pause`, { reason: "reported twice" })).status, 404);
  b.sendNow(ada, { targetId: item, address: "pending@example.org" });
  assert.deepEqual((await b.api(admin.session, "POST", `/api/admin/sends/senders/${ada.accountId}/pause`, { reason: "reported twice" })).json, { ok: true });

  const open = (await b.api(admin.session, "GET", "/api/admin/send-reports?status=all")).json;
  assert.deepEqual(open.map((r: any) => [r.resolution, r.sender.paused]).sort(), [["dismissed", true], ["paused", true]].sort());
  assert.equal(r2.id !== r1.id, true);
  assert.deepEqual((await b.api(admin.session, "GET", "/api/admin/send-reports")).json, [], "none left open");
  assert.equal((await b.api(admin.session, "GET", "/api/admin/sends")).json.senders[0].paused.reason, "reported twice");

  const refused = await b.send(ada, { targetId: item, address: "cy@example.org" });
  assert.deepEqual([refused.status, refused.json.error.code, refused.json.error.message], [403, "send_paused", errors.paused]);
  const before = b.box.sent.length;
  await b.flush();
  assert.equal(b.box.sent.length, before, "what was waiting when they were paused doesn't go");

  assert.equal((await b.api(admin.session, "POST", `/api/admin/sends/senders/${ada.accountId}/resume`)).status, 200);
  assert.equal((await b.api(admin.session, "POST", `/api/admin/sends/senders/${ada.accountId}/resume`)).status, 409);
  assert.equal((await b.send(ada, { targetId: item, address: "cy@example.org" })).status, 200);
  const actions = b.app.db.all<{ action: string; actor_account_id: string | null }>("SELECT action, actor_account_id FROM audit_events WHERE action LIKE 'send_%' ORDER BY at, id").map((a) => a.action);
  for (const a of ["send_report", "send_report_dismiss", "send_pause", "send_resume"]) assert.ok(actions.includes(a), `${a} is audited`);
});
