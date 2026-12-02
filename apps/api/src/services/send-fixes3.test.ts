import test from "node:test";
import assert from "node:assert/strict";
import { bootSend, library, person } from "../send-testing.ts";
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
