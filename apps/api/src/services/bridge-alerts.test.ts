import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { appUrl } from "@purss/domain";
import { server as copy } from "@purss/translations/server";
import { makeOwner, makeTestApp } from "../testing.ts";
import { checkMail, settleMail, useTransport } from "../mail/mailer.ts";
import { checkBridgeBreakages } from "./bridge-alerts.ts";

const HOUR = 3_600_000;

test("administrators get one notification and one email per bridged service that stops working; followers and other accounts get none", async (t) => {
  const summary = { days: 7, failing: [] as unknown[], services: [
    { service: "instagram", attempts: 40, ok: 30, empty: 0, failed: 10, cachedAnswers: 0, brokenSince: "2026-12-20T08:00:00.000Z" as string | null },
    { service: "telegram", attempts: 40, ok: 40, empty: 0, failed: 0, cachedAnswers: 0, brokenSince: null },
  ] };
  let asked = 0;
  const egress = createServer((req, res) => {
    if (req.url !== "/bridge/summary?days=7") return void res.writeHead(404).end();
    asked++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(summary));
  });
  await new Promise<void>((r) => egress.listen(0, "127.0.0.1", r));
  t.after(() => { egress.close(); egress.closeAllConnections(); });
  const { app, cleanup } = makeTestApp({
    PURSS_EGRESS_CONTROL_URL: `http://127.0.0.1:${(egress.address() as AddressInfo).port}/status`, PURSS_BRIDGE_URL: "http://172.31.88.10:8945",
    PURSS_PUBLIC_ORIGIN: "https://news.example.org", PURSS_SMTP_HOST: "smtp.example.org", PURSS_MAIL_FROM: "PURSS <news@example.org>",
  });
  t.after(cleanup);
  const sent: { to: string; subject: string; text: string }[] = [];
  useTransport(app, { send: async (m) => { sent.push(m); }, verify: async () => {} });
  await checkMail(app);
  const admin = makeOwner(app, { admin: true });
  const person = makeOwner(app, { admin: false });
  const adminEmail = app.db.get<{ email: string }>("SELECT email FROM accounts WHERE id = ?", admin.accountId)!.email;
  const notes = (id: string) => app.db.all<{ kind: string; title: string }>("SELECT kind, title FROM notifications WHERE account_id = ?", id).map((n) => ({ ...n }));

  const t0 = Date.parse("2026-12-20T15:00:00.000Z");
  assert.equal(await checkBridgeBreakages(app, t0), 1);
  await settleMail(app);
  assert.deepEqual(notes(admin.accountId), [{ kind: "system", title: copy.api.notifications.serviceBroken("Instagram") }]);
  assert.deepEqual(notes(person.accountId), [], "people who aren't administrators are not told");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, adminEmail);
  assert.equal(sent[0]!.subject, "Instagram stopped working");
  assert.ok(sent[0]!.text.includes("since 2026-12-20 08:00 UTC") && sent[0]!.text.includes(`https://news.example.org${appUrl("/admin")}`), sent[0]!.text);

  assert.equal(await checkBridgeBreakages(app, t0 + 60_000), 0);
  assert.equal(asked, 1, "the egress service is asked at most every ten minutes");
  assert.equal(await checkBridgeBreakages(app, t0 + HOUR), 0, "the same breakage is told once");
  await settleMail(app);
  assert.equal(sent.length, 1);

  summary.services[0]!.brokenSince = null; // works again …
  await checkBridgeBreakages(app, t0 + 2 * HOUR);
  summary.services[0]!.brokenSince = "2026-12-21T01:00:00.000Z"; // … and breaks again: a new breakage
  assert.equal(await checkBridgeBreakages(app, t0 + 3 * HOUR), 1);
  await settleMail(app);
  assert.equal(sent.length, 2);
  assert.equal(notes(admin.accountId).length, 2);
});

test("without the bridge, nothing is asked or told", async (t) => {
  const { app, cleanup } = makeTestApp({});
  t.after(cleanup);
  makeOwner(app, { admin: true });
  assert.equal(await checkBridgeBreakages(app), 0);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications")!.n, 0);
});
