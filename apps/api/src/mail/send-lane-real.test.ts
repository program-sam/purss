import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { bootSend, library, person, waitFor } from "../send-testing.ts";
import type { SendBoot } from "../send-testing.ts";
import { drainSend, setSendGapForTests, settleSend } from "./send-lane.ts";
import { dispatchPending } from "../services/send-dispatch.ts";

/*
 * Send's lane against a real SMTP conversation over a real socket, because what a mail server does after the message is whole (closes the
 * connection, resets it) is exactly what no fake transport can say. Nodemailer reports those as ECONNECTION or ESOCKET with the command CONN,
 * the same as a connection that never opened, so the only safe rule is to send again only what was positively not taken.
 */

type Mode = "ok" | "close-after-dot" | "reset-after-dot" | "close-after-data-command" | "refuse-rcpt";

async function smtpServer() {
  const state = { mode: "ok" as Mode, connections: 0, delivered: 0 };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    let inData = false;
    const reply = (line: string) => socket.write(`${line}\r\n`);
    reply("220 real.test ESMTP");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          buffer = buffer.slice(end + 5);
          inData = false;
          state.delivered++; // the whole message is here
          if (state.mode === "close-after-dot") { socket.end(); return; }
          if (state.mode === "reset-after-dot") { socket.resetAndDestroy(); return; }
          reply("250 2.0.0 queued");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl).toUpperCase();
        buffer = buffer.slice(nl + 2);
        if (line.startsWith("EHLO")) reply("250 real.test");
        else if (line.startsWith("MAIL") || line.startsWith("RSET") || line.startsWith("NOOP")) reply("250 OK");
        else if (line.startsWith("RCPT")) reply(state.mode === "refuse-rcpt" ? "451 4.7.1 try later" : "250 OK");
        else if (line.startsWith("DATA")) {
          if (state.mode === "close-after-data-command") { reply("354 go ahead"); socket.destroy(); return; }
          inData = true;
          reply("354 go ahead");
        } else if (line.startsWith("QUIT")) { reply("221 bye"); socket.end(); return; }
        else reply("502 not here");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { state, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }) };
}

async function boot(port: number): Promise<SendBoot> {
  return bootSend({ PURSS_SMTP_HOST: "127.0.0.1", PURSS_SMTP_PORT: String(port), PURSS_SMTP_SECURITY: "none" }, { transport: "none" });
}
const count = (b: SendBoot, sql: string) => b.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`)!.n;
const later = (b: SendBoot) => { drainSend(b.app, Date.now() + 3_600_000); return settleSend(b.app); };

for (const mode of ["close-after-dot", "reset-after-dot", "close-after-data-command"] as const) {
  test(`a server that ${mode.replaceAll("-", " ")} may have the whole message, so it is never sent again`, async (t) => {
    const smtp = await smtpServer();
    t.after(smtp.close);
    const b = await boot(smtp.port);
    t.after(b.close);
    smtp.state.mode = mode;
    const ada = person(b.app, { name: "Ada" });
    await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
    await b.flush();
    assert.equal(smtp.state.connections, 1);
    assert.equal(count(b, "send_queue"), 0, "gone, not put back for another try");
    smtp.state.mode = "ok";
    await later(b);
    await later(b);
    assert.equal(smtp.state.connections, 1, "no second connection was made for it");
    assert.ok(smtp.state.delivered <= 1, "the server was handed the message at most once");
    assert.match(b.app.db.get<{ error: string }>("SELECT error FROM mail_log WHERE kind = 'send'")!.error, /^not_sure /);
  });
}

test("a server that is down, or that answers 4xx to an address, is tried again, and the message goes once when it can", async (t) => {
  const smtp = await smtpServer();
  t.after(smtp.close);
  const b = await boot(smtp.port);
  t.after(b.close);
  smtp.state.mode = "refuse-rcpt";
  const ada = person(b.app, { name: "Ada" });
  await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  assert.deepEqual([smtp.state.delivered, count(b, "send_queue WHERE state = 'queued' AND attempts = 1")], [0, 1], "refused with 4xx: waiting for another try");
  smtp.state.mode = "ok";
  await later(b);
  assert.deepEqual([smtp.state.delivered, count(b, "send_queue")], [1, 0], "and it goes once");

  // Nothing listening at all: connect() fails, which is positive proof nothing was sent.
  const dead = await smtpServer();
  const port = dead.port;
  await dead.close();
  const down = await boot(port);
  t.after(down.close);
  const bo = person(down.app, { name: "Bo" });
  await down.send(bo, { targetId: library(down.app, bo).itemIds[0]!, address: "cy@example.org" });
  await down.flush();
  assert.equal(count(down, "send_queue WHERE state = 'queued' AND attempts = 1"), 1, "put back to try again");
  assert.deepEqual(down.app.db.all("SELECT 1 FROM mail_log WHERE kind = 'send'"), [], "and not given up");
});

test("the pause between messages holds across calls to the lane, and account mail is looked at again once it is over", async (t) => {
  const b = await bootSend();
  t.after(b.close);
  setSendGapForTests(160);
  t.after(() => setSendGapForTests(0));
  const ada = person(b.app, { name: "Ada" });
  const item = library(b.app, ada).itemIds[0]!;
  b.sendNow(ada, { targetId: item, address: "a@example.org" });
  dispatchPending(b.app);
  await waitFor("the first message", () => b.box.sent.length === 1);
  await settleSend(b.app); // the first call to the lane is over
  // The second arrives after that: a fresh call must still wait out the pause.
  b.sendNow(ada, { targetId: item, address: "b@example.org" });
  dispatchPending(b.app);
  assert.equal(b.box.sent.length, 1, "not at once");
  // Account mail turns up during the pause: the lane looks again after the pause, finds it, and waits.
  b.app.db.run("INSERT INTO mail_queue (id, kind, account_id, sealed, created_at, next_attempt_at) VALUES ('mlq_wait', 'verify', NULL, 'x', ?, ?)", new Date().toISOString(), new Date().toISOString());
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(b.box.sent.length, 1, "after the pause it still lets account mail go first");
  b.app.db.run("DELETE FROM mail_queue WHERE id = 'mlq_wait'");
  await waitFor("the second message", () => b.box.sent.length === 2, 4000);
  assert.ok(b.box.times[1]! - b.box.times[0]! >= 150, `the messages were ${b.box.times[1]! - b.box.times[0]!} ms apart`);
  assert.equal(b.box.maxActive, 1);
});
