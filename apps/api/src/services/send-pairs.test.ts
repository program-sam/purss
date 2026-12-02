import test from "node:test";
import assert from "node:assert/strict";
import { newId } from "@purss/domain";
import type { Reply } from "../features-testing.ts";
import { bootSend, library, person } from "../send-testing.ts";
import type { Person, SendBoot } from "../send-testing.ts";
import { nowIso } from "../http.ts";
import { recipientKey } from "./send-keys.ts";
import { listNotifications, unseenCount } from "./notifications.ts";
import { setPreferences } from "./preferences.ts";
import { usedBytes } from "./storage.ts";

/*
 * Nothing the sender can see tells whether an address belongs to an account. Each case here runs the same send in a fresh installation
 * where the address belongs to nobody, and again where it belongs to an account in one state or another, and compares everything the
 * sender can read, byte for byte: the answer, its headers, what their own lists and status say, what their open event stream carried,
 * what is stored against them, and the rows kept about their send. Only what the recipient sees may differ, and that is checked too.
 */

const ADDRESS = "ben@example.org";

const normalise = (text: string) => text
  .replace(/\b[a-z]{2,8}_[0-9a-z]{26}\b/g, "<id>")
  .replace(/\b[0-9a-f]{64}\b/g, "<hash>")
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<time>")
  .replace(/\/post\/\d+/g, "/post/<n>")
  .replace(/\/feed\/[a-z0-9]+\.xml/g, "/feed/<stream>.xml")
  .replace(/%2Ffeed%2F[a-z0-9]+\.xml/g, "%2Ffeed%2F<stream>.xml")
  .replace(/Post number \d+/g, "Post number <n>");

type Observed = { reply: unknown; status: string; people: string; target: string; attempts: string; sends: string; bell: string; events: string[]; storage: string };
type Outcome = { observed: Observed; cards: number; mail: string[]; notifications: number };

const headersOf = (r: Reply) => [...r.headers.entries()].filter(([k]) => !["date", "etag", "keep-alive", "connection"].includes(k)).sort();

/** What the one message looked like, with what is random in each (the links' tokens, the Message-ID) taken out. */
const mailOf = (b: SendBoot): string[] => b.box.sent.map((m) => normalise(JSON.stringify({ ...m, text: m.text.replace(/[A-Za-z0-9_.-]{20,}/g, "<token>"), html: m.html.replace(/[A-Za-z0-9_.-]{20,}/g, "<token>"), messageId: m.messageId?.replace(/send-[^@]+/, "send-<id>") })));

async function scenario(setup: (b: SendBoot, ada: Person) => void | Promise<void>): Promise<Outcome & { close: () => Promise<void> }> {
  const b = await bootSend();
  const ada = person(b.app, { name: "Ada", email: "ada@example.org" });
  const item = library(b.app, ada).itemIds[0]!;
  await setup(b, ada);
  const events: string[] = [];
  const storage = () => JSON.stringify([b.app.db.all("SELECT * FROM storage_accounts WHERE account_id = ?", ada.accountId), usedBytes(b.app, ada.accountId)]);
  const storageBefore = storage();
  b.app.events.on(`account:${ada.accountId}`, (e) => events.push(JSON.stringify(e)));
  const reply = await b.send(ada, { targetId: item, address: ADDRESS, note: "Worth a look", requestId: "pair-request-0001" });
  await b.flush();
  const rows = (sql: string) => normalise(JSON.stringify(b.app.db.all(sql, ada.accountId)));
  const get = async (path: string) => normalise((await b.api(ada.session, "GET", path)).text);
  const observed: Observed = {
    reply: { status: reply.status, headers: headersOf(reply), text: normalise(reply.text) },
    status: await get("/api/sends/status"), people: await get("/api/sends/people"), target: await get(`/api/sends/targets/item/${item}`),
    attempts: rows("SELECT sender_account_id, request_id, fingerprint, is_new_address FROM send_attempts WHERE sender_account_id = ?"),
    // The row kept about the send: what it holds and the state it ended in, never the random parts or the recipient's own key.
    sends: rows("SELECT sender_account_id, kind, target_id, snapshot, sender_name, sender_address, note, state, (sealed_message IS NULL) AS sealed_gone, (decided_at IS NOT NULL) AS decided FROM sends WHERE sender_account_id = ?"),
    bell: JSON.stringify([unseenCount(b.app, ada.accountId), normalise(JSON.stringify(listNotifications(b.app, ada)))]),
    events: events.map(normalise),
    // Nothing is charged to the sender's storage: what they hold is the same after as before.
    storage: storage() === storageBefore ? "unchanged" : "changed",
  };
  const out: Outcome = {
    observed, mail: mailOf(b),
    cards: b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM received_cards")!.n,
    notifications: b.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'sent'")!.n,
  };
  return { ...out, close: b.close };
}

const member = (b: SendBoot, o: { confirmed?: boolean } = {}) => person(b.app, { name: "Ben", email: ADDRESS, ...o });

type Case = { name: string; setup: (b: SendBoot, ada: Person) => void; card: boolean; mail: boolean };
const cases: Case[] = [
  { name: "an account holds the address", setup: (b) => { member(b); }, card: true, mail: true },
  { name: "the account blocked this sender", setup: (b, ada) => { const m = member(b); b.app.db.run("INSERT INTO send_blocks (id, account_id, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'Ada', 'ada@example.org', ?)", newId("sbk"), m.accountId, ada.accountId, nowIso()); }, card: false, mail: true },
  { name: "the address opted out of email", setup: (b) => { b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, ADDRESS), nowIso()); }, card: false, mail: false },
  { name: "an account holds the address and the address opted out of email", setup: (b) => { member(b); b.app.db.run("INSERT INTO mail_optouts (recipient_key, created_at) VALUES (?, ?)", recipientKey(b.app, ADDRESS), nowIso()); }, card: true, mail: false },
  { name: "the address asked for no email from this sender", setup: (b, ada) => { b.app.db.run("INSERT INTO send_blocks (id, recipient_key, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, 'Ada', 'ada@example.org', ?)", newId("sbk"), recipientKey(b.app, ADDRESS), ada.accountId, nowIso()); }, card: false, mail: false },
  { name: "the account receives no sends", setup: (b) => { setPreferences(b.app, member(b).accountId, { notifications: { include: { sent: false } } }); }, card: false, mail: true },
  { name: "the account's address is not confirmed", setup: (b) => { member(b, { confirmed: false }); }, card: false, mail: true },
  { name: "the account is suspended", setup: (b) => { b.app.db.run("UPDATE accounts SET status = 'suspended' WHERE id = ?", member(b).accountId); }, card: false, mail: true },
  { name: "the account is being deleted", setup: (b) => { b.app.db.run("INSERT INTO account_deletions (account_id, request_id, requested_at, due_at, state) VALUES (?, ?, ?, ?, 'pending')", member(b).accountId, newId("req"), nowIso(), nowIso()); }, card: false, mail: true },
];

test("the sender sees the same whoever holds the address: an account, a block, an opt-out, receiving off, an unconfirmed, suspended or deleted account", async (t) => {
  const base = await scenario(() => {});
  t.after(base.close);
  assert.deepEqual([base.cards, base.notifications, base.mail.length], [0, 0, 1], "nobody holds the address: the email is all there is");
  assert.equal(JSON.parse(base.observed.sends)[0].state, "done", "the send was handed on");
  assert.equal(base.observed.storage, "unchanged", "and cost the sender no storage");
  assert.deepEqual((base.observed.reply as { status: number }).status, 200);

  for (const c of cases) {
    const run = await scenario(c.setup);
    try {
      assert.deepEqual(run.observed, base.observed, `${c.name}: what the sender can read`);
      assert.equal(run.cards, c.card ? 1 : 0, `${c.name}: the card`);
      assert.equal(run.notifications, c.card ? 1 : 0, `${c.name}: the notification`);
      assert.equal(run.mail.length, c.mail ? 1 : 0, `${c.name}: the email`);
      if (c.mail) assert.deepEqual(run.mail, base.mail, `${c.name}: the email is the one a stranger gets`);
    } finally {
      await run.close();
    }
  }
});
