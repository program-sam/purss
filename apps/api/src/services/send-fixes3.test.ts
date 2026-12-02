import test from "node:test";
import assert from "node:assert/strict";
import { REPORT_REASONS, SEND_REPORT_REASONS } from "@purss/domain";
import { bootSend, library, person } from "../send-testing.ts";
import { publicationRow } from "../features-testing.ts";
import { createDeviceToken } from "../connect/devices.ts";
import { sha256 } from "../secrets.ts";
import { createBasket, createCollection } from "./collections.ts";
import { listNotifications } from "./notifications.ts";
import { setPreferences } from "./preferences.ts";
import { takePending } from "./push.ts";
import { keepItem } from "./state.ts";
import type { SendBoot } from "../send-testing.ts";

const count = (b: SendBoot, sql: string) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`)!.n;
const form = (b: SendBoot, path: string, body: string, boundary = "----formboundary7") => fetch(b.server.base + path, { method: "POST", redirect: "manual", headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body });
const part = (name: string, value: string, boundary = "----formboundary7") => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;

async function pages(t: test.TestContext) {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const text = b.box.sent[0]!.text;
  return { b, optOut: /https:\/\/purss\.example\.org(\/send\/optout\/[\w.-]+)/.exec(text)![1]!, report: /https:\/\/purss\.example\.org(\/send\/report\/[\w.-]+)/.exec(text)![1]! };
}

test("F3: a multipart form is read only when its framing is exact: the closing delimiter is a line of its own, and any part that is not a field rejects the whole form", async (t) => {
  const { b, optOut, report } = await pages(t);
  const boundary = "----formboundary7";
  const close = `--${boundary}--`;
  // Each malformed body, made for a field and its value (scope=all for the opt-out page, reason=spam for the report page).
  const bad: [string, (name: string, value: string) => string][] = [
    ["a closing delimiter with trailing text after it", (n, v) => `${part(n, v)}${close}junk`],
    ["a closing delimiter with more lines after it", (n, v) => `${part(n, v)}${close}\r\nlater\r\n`],
    ["a closing delimiter that continues its own line", (n, v) => `${part(n, v)}--${boundary}--x\r\n`],
    ["a part that is not a field before a valid field", (n, v) => `--${boundary}\r\nX-Other: 1\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a part with a second header before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="x"\r\nX-Other: 1\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["text before the first delimiter", (n, v) => `preamble\r\n${part(n, v)}${close}\r\n`],
    ["a closing delimiter in the middle", (n, v) => `${part(n, v)}${close}\r\n${part("x", "y")}${close}\r\n`],
    ["no closing delimiter", (n, v) => part(n, v)],
    // The header block of a part is one header line: a name that holds a line break, or a header folded over lines, is not a field.
    ["a field name with a line feed inside the quotes before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="a\nb"\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a field name with a line break inside the quotes before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="a\r\nb"\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a header folded over two lines before a valid field", (n, v) => `--${boundary}\r\nContent-Disposition:\r\n form-data; name="x"\r\n\r\nz\r\n${part(n, v)}${close}\r\n`],
    ["a name that is itself the wanted field with a line break after it", (n) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}\n"\r\n\r\nall\r\n${close}\r\n`],
  ];
  const accepted: string[] = [];
  for (const [what, make] of bad) {
    await form(b, optOut, make("scope", "all"));
    if (count(b, "mail_optouts") > 0) accepted.push(`${what} (opt-out)`);
    await form(b, report, make("reason", "spam"));
    if (count(b, "send_reports") > 0) accepted.push(`${what} (report)`);
    b.app.db.run("DELETE FROM mail_optouts");
    b.app.db.run("DELETE FROM send_reports");
  }
  assert.deepEqual(accepted, [], "each of these asks for nothing");
  // The exact framing still works, with or without the final line break.
  await form(b, optOut, `${part("scope", "all")}${close}`);
  assert.equal(count(b, "mail_optouts"), 1, "the closing delimiter with nothing after it");
  await form(b, report, `${part("reason", "spam")}${close}\r\n`);
  assert.equal(count(b, "send_reports"), 1, "the closing delimiter and one line break");
});

test("round 5: copyright is not a reason to report something sent; the card's report and the email's page refuse it, and an old report keeps its stored reason", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const admin = person(b.app, { admin: true, name: "Root" });
  const item = library(b.app, ada).itemIds[0]!;
  await b.send(ada, { targetId: item, address: "ben@example.org" });
  await b.flush();
  const text = b.box.sent[0]!.text;
  const reportPath = /https:\/\/purss\.example\.org(\/send\/report\/[\w.-]+)/.exec(text)![1]!;
  const cards = (await b.api(ben.session, "GET", "/api/sends/cards")).json as { id: string }[];
  assert.equal(cards.length, 1);
  // The card's report: a reason from the shorter list.
  assert.equal((await b.api(ben.session, "POST", `/api/sends/cards/${cards[0]!.id}/report`, { reason: "copyright", details: "" })).status, 400, "copyright is not a reason for something sent");
  assert.equal(count(b, "send_reports"), 0);
  for (const reason of SEND_REPORT_REASONS) assert.ok(REPORT_REASONS.includes(reason), `${reason} is one of the reasons`);
  assert.deepEqual([...SEND_REPORT_REASONS], ["illegal", "spam", "harassment", "privacy", "other"]);
  // The email's page lists the same, and a POST naming copyright records nothing.
  const page = await (await fetch(b.server.base + reportPath)).text();
  assert.equal(page.includes('value="copyright"'), false, "the page offers no copyright");
  for (const reason of SEND_REPORT_REASONS) assert.ok(page.includes(`value="${reason}"`), `the page offers ${reason}`);
  await fetch(b.server.base + reportPath, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "reason=copyright" });
  assert.equal(count(b, "send_reports"), 0, "copyright from the email records nothing");
  // A report stored before the list was shortened is still listed, with the reason it was made with.
  b.app.db.run("INSERT INTO send_reports (id, send_id, sender_account_id, origin, reporter_account_id, kind, snapshot, sender_name, sender_address, note, reason, details, created_at) SELECT 'srp_old', id, sender_account_id, 'email', NULL, kind, snapshot, sender_name, sender_address, note, 'copyright', 'long ago', ? FROM sends LIMIT 1", new Date().toISOString());
  const listed = (await b.api(admin.session, "GET", "/api/admin/send-reports?status=all")).json as { id: string; reason: string }[];
  assert.deepEqual(listed.map((r) => [r.id, r.reason]), [["srp_old", "copyright"]], "an old report keeps its stored reason");
});

test("round 5: a notification's title names the sender and what was sent, its body is the full title, and the phone without previews is told only that something was sent", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const lib = library(b.app, ada, { title: "Sediment Letters", posts: 6 });
  const basket = createBasket(b.app, ada, { name: "Reading list", captureMode: "metadata" });
  keepItem(b.app, ada, lib.itemIds[0]!, basket.id);
  const collection = createCollection(b.app, ada, { name: "Coast", emoji: null, mode: "sources", view: "list", sourceIds: [lib.sourceId], query: null } as Parameters<typeof createCollection>[2]);
  const basketPage = publicationRow(b.app, ada, "basket", basket.id, "published", "Ada");
  const collectionPage = publicationRow(b.app, ada, "collection", collection.id, "published", "Ada");
  const cases: { what: string; kind: "item" | "source" | "publication"; id: string; set?: () => void; title: string; body: string }[] = [
    ...(["article", "video", "paper", "post", "podcast", "link"] as const).map((k, i) => ({
      what: k, kind: "item" as const, id: lib.itemIds[i]!, set: () => b.app.db.run("UPDATE items SET kind = ? WHERE id = ?", k, lib.itemIds[i]!),
      title: `Ada sent you ${k === "article" ? "an" : "a"} ${k === "podcast" ? "podcast episode" : k}`, body: `Tidal flats part ${i + 1}`,
    })),
    { what: "source", kind: "source", id: lib.sourceId, title: "Ada sent you a source", body: "Sediment Letters" },
    { what: "basket", kind: "publication", id: basketPage, title: "Ada sent you a basket", body: "Reading list" },
    { what: "collection", kind: "publication", id: collectionPage, title: "Ada sent you a collection", body: "Coast" },
  ];
  assert.equal(cases[0]!.title, "Ada sent you an article");
  for (const [i, c] of cases.entries()) {
    c.set?.();
    const to = person(b.app, { name: `Reader ${i}`, email: `reader${i}@example.org` });
    await b.send(ada, { kind: c.kind, targetId: c.id, address: to.email });
    await b.flush();
    const [note] = listNotifications(b.app, to);
    assert.deepEqual([note?.title, note?.body], [c.title, c.body], c.what);
  }
  // The phone, without previews: a fixed title and no body, whatever the type; with previews the same words as the bell.
  const ben = person(b.app, { name: "Ben", email: "ben@example.org" });
  const phone = createDeviceToken(b.app, ben.accountId, "mobile", "Phone");
  b.app.db.run("INSERT INTO push_devices (device_id, account_id, relay, handle, fetch_hash, shown_until, created_at) VALUES (?, ?, 'https://push.example.org', ?, ?, ?, ?)",
    phone.device.id, ben.accountId, `rh_${"P".repeat(43)}`, sha256("purss_push_round5"), "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
  await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const quiet = takePending(b.app, "purss_push_round5")!.notifications[0]!;
  assert.deepEqual([quiet.title, quiet.body], ["Someone sent you something", null], "without previews nothing of the sender or the thing");
  assert.equal(JSON.stringify(quiet).includes("Ada"), false);
  setPreferences(b.app, ben.accountId, { notifications: { previews: true } });
  b.app.db.run("UPDATE push_devices SET shown_until = '2000-01-01T00:00:00.000Z'");
  const shown = takePending(b.app, "purss_push_round5")!.notifications[0]!;
  assert.deepEqual([shown.title, shown.body], ["Ada sent you an article", "Tidal flats part 1"]);
});
