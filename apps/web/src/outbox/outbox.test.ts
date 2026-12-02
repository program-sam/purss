import { test } from "node:test";
import assert from "node:assert/strict";
import type { WorkflowState } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Outbox } from "./outbox.ts";
import type { Deps, Outcome, Sender } from "./outbox.ts";
import { scopeOf } from "./entries.ts";
import type { Entry } from "./entries.ts";
import { signOutGate } from "./sign-out.ts";
import { FallbackStore, MemoryStore } from "./store.ts";
import { FakePurss as Fake, itemDto, offline } from "./fake-purss.ts";
import type { Fail } from "./fake-purss.ts";

function make(fake: Fake, store = new MemoryStore(), account: string | null = "acc_1", installation = "https://purss.test", extra: Partial<Deps> = {}) {
  let t = 1_000_000;
  const timers: { fn: () => void; at: number }[] = [];
  let n = 0;
  const outbox = new Outbox({
    store, sender: fake.sender, installation, now: () => t, newId: () => `ent_${++n}_${installation.length}_${Math.random().toString(36).slice(2, 6)}`, ...extra,
    schedule: (fn, ms) => { const timer = { fn, at: t + ms }; timers.push(timer); return () => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); }; },
  });
  const seen: Outcome[] = [];
  outbox.onOutcome((o) => seen.push(o));
  if (account) outbox.setAccount(account);
  return { outbox, store, seen, timers, advance: (ms: number) => { t += ms; }, now: () => t };
}

const workflow = (itemId: string, from: WorkflowState, to: WorkflowState, revision = 5) => ({ kind: "workflow", itemId, from, to, revision }) as const;

test("a change that reaches PURSS is confirmed and leaves nothing behind", async () => {
  const fake = new Fake({ a: "undecided" });
  const { outbox, store } = make(fake);
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  assert.equal(out.status, "sent");
  assert.equal(out.status === "sent" && out.result.kind === "workflow" ? out.result.undoToken : null, "und_workflow_a_6");
  assert.deepEqual(fake.log, ["workflow a toread @5"]);
  assert.equal(outbox.pendingCount(), 0);
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
});

test("a change is on disk before it is sent, and stays while PURSS is out of reach", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox, store } = make(fake);
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  assert.equal(out.status, "deferred");
  assert.deepEqual([...outbox.pendingItemIds()], ["a"]);
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1"))).length, 1);
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
});

test("a lost connection stops the pass: nothing is sent out of order and nothing is dropped", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided", c: "undecided" });
  fake.down = true;
  const { outbox } = make(fake);
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.submit(workflow("b", "undecided", "finished"));
  await outbox.submit(workflow("c", "undecided", "ignored"));
  await outbox.drain();
  assert.equal(outbox.pendingCount(), 3);
  assert.equal(fake.log.filter((l) => l.startsWith("workflow a")).length >= 1, true);
  assert.equal(fake.log.some((l) => l.startsWith("workflow b") || l.startsWith("workflow c")), false, "later changes wait behind the one that could not be sent");
});

test("when the connection is back the kept changes are sent in the order they were made", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const { outbox, seen } = make(fake);
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.submit(workflow("b", "undecided", "finished"));
  await outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true });
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @5", "workflow b finished @5", "keep a bkt_1"]);
  assert.equal(outbox.pendingCount(), 0);
  assert.deepEqual(seen.map((o) => (o.status === "sent" ? o.late : null)), [true, true, true], "the person was already told these were kept for later");
});

test("changes kept on disk are found and sent after a reload, by a new outbox", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const store = new MemoryStore();
  const first = make(fake, store);
  await first.outbox.submit(workflow("a", "undecided", "finished"));
  await first.outbox.settled();
  // The tab is closed here. A new page opens later with the same on-disk store.
  fake.down = false; fake.log.length = 0;
  const second = make(fake, store);
  await second.outbox.ready;
  assert.deepEqual([...second.outbox.pendingItemIds()], ["a"], "the pending mark comes back with the page");
  await second.outbox.drain();
  assert.deepEqual(fake.log, ["workflow a finished @5"]);
  assert.equal(fake.rows.get("a")!.workflow, "finished");
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
  assert.equal(second.seen.length, 1);
  assert.equal(second.seen[0]!.status === "sent" && second.seen[0]!.late, true);
});

test("a request lost mid-flight is sent again without being counted as a conflict", async () => {
  // PURSS applied the change but the answer never arrived (tab closed, signal lost).
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("workflow a"), error: offline, applied: true });
  const store = new MemoryStore();
  const first = make(fake, store);
  assert.equal((await first.outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  assert.equal(fake.rows.get("a")!.workflow, "toread", "PURSS has it");
  await first.outbox.settled();
  fake.log.length = 0;
  const second = make(fake, store);
  await second.outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @5", "get a"], "stale revision, so the item is looked at");
  assert.equal(second.seen.length, 1);
  const o = second.seen[0]!;
  assert.equal(o.status, "sent");
  assert.equal(o.status === "sent" && o.result.kind === "workflow" ? o.result.item : "x", null, "already had it: nothing more to say");
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
});

test("an item that went new, finished, new elsewhere is not 'unchanged': the stale change is dropped with a message", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.rows.get("a")!.revision = 9; // elsewhere: new -> finished -> new
  const { outbox } = make(fake);
  const out = await outbox.submit(workflow("a", "undecided", "toread", 5));
  assert.equal(out.status, "dropped");
  assert.equal(out.status === "dropped" ? out.message : "", app.outbox.entries.conflict);
  assert.deepEqual(fake.log, ["workflow a toread @5", "get a"], "resent once with its own revision, then the item was read; no second try");
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
});

test("the page's own writes to an item (opening it, progress) carry the waiting change along to the new revision", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox } = make(fake);
  await outbox.submit(workflow("a", "undecided", "toread", 5));
  await outbox.settled();
  fake.rows.get("a")!.revision = 6; // the page opened the item meanwhile
  outbox.noteOwnWrite("a", 5, 6);
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @6"], "no refusal, no look at the item");
  assert.equal(fake.rows.get("a")!.workflow, "toread");
});

test("a lost answer followed by a second change to the item: the first counts as done, the second goes through", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("workflow a toread"), error: offline, applied: true });
  const { outbox, seen } = make(fake);
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  await outbox.settled();
  fake.down = true; // still no signal when the second change is made
  assert.equal((await outbox.submit(workflow("a", "toread", "inprogress"))).status, "deferred");
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @5", "get a", "workflow a inprogress @6"]);
  assert.equal(fake.rows.get("a")!.workflow, "inprogress");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "sent"]);
  assert.equal(outbox.pendingCount(), 0);
});

test("a workflow change is dropped, with a plain message, if the workflow changed elsewhere", async () => {
  const fake = new Fake({ a: "finished" }); // another device finished it
  fake.rows.get("a")!.revision = 9;
  const { outbox, store } = make(fake);
  const out = await outbox.submit(workflow("a", "undecided", "toread", 5));
  assert.equal(out.status, "dropped");
  assert.equal(out.status === "dropped" ? out.message : "", app.outbox.entries.conflict);
  assert.equal(out.status === "dropped" ? out.reason : "", "conflict");
  assert.equal(fake.rows.get("a")!.workflow, "finished", "the other device's choice stands");
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
  assert.equal(outbox.pendingCount(), 0);
});

test("a change that depended on a dropped one is dropped too", async () => {
  const fake = new Fake({ a: "finished" });
  fake.rows.get("a")!.revision = 9;
  fake.down = true;
  const { outbox, seen } = make(fake);
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.submit(workflow("a", "toread", "inprogress"));
  await outbox.settled();
  fake.down = false;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(seen.map((o) => o.status), ["dropped", "dropped"]);
  assert.equal(fake.rows.get("a")!.workflow, "finished");
});

test("two quick changes to one item are sent in order, each with the revision the last one produced", async () => {
  const fake = new Fake({ a: "undecided" });
  const { outbox } = make(fake);
  const [one, two] = await Promise.all([outbox.submit(workflow("a", "undecided", "toread")), outbox.submit(workflow("a", "toread", "inprogress"))]);
  assert.equal(one.status, "sent");
  assert.equal(two.status, "sent");
  assert.deepEqual(fake.log, ["workflow a toread @5", "workflow a inprogress @6"]);
});

test("keep and un-keep are repeated safely and a refusal is reported once, with PURSS's words", async () => {
  const fake = new Fake({ a: "undecided" });
  const { outbox, seen } = make(fake);
  assert.equal((await outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true })).status, "sent");
  assert.equal((await outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true })).status, "sent", "keeping again changes nothing");
  assert.equal((await outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: false })).status, "sent");
  assert.equal((await outbox.submit({ kind: "keep", itemId: "gone", basketId: "bkt_1", on: true })).status, "dropped");
  const last = seen[seen.length - 1]!;
  assert.equal(last.status === "dropped" ? last.message : "", app.outbox.entries.rejected("That item wasn't found."));
  assert.equal(outbox.pendingCount(), 0);
});

test("a server fault holds back only that item; other items carry on, and it is tried again later", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("workflow a"), error: { status: 503, code: "error", message: "" } });
  const { outbox, timers, advance } = make(fake);
  const first = await outbox.submit(workflow("a", "undecided", "toread"));
  assert.equal(first.status, "deferred");
  const second = await outbox.submit(workflow("b", "undecided", "finished"));
  assert.equal(second.status, "sent");
  const third = outbox.submit(workflow("a", "toread", "inprogress"));
  await outbox.drain();
  assert.deepEqual(fake.log.filter((l) => l.startsWith("workflow a")), ["workflow a toread @5"], "a's second change waits behind its first");
  assert.equal(timers.length > 0, true, "a retry is scheduled");
  advance(60_000);
  await outbox.drain();
  assert.equal((await third).status, "deferred");
  assert.deepEqual(fake.log.filter((l) => l.startsWith("workflow a")), ["workflow a toread @5", "workflow a toread @5", "workflow a inprogress @6"]);
  assert.equal(outbox.pendingCount(), 0);
});

test("a signed-out session sends nothing and drops nothing; signing in sends it", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: () => true, error: { status: 401, code: "unauthorized", message: "" } });
  const { outbox, seen } = make(fake);
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  assert.equal(outbox.needsSignIn(), true);
  await outbox.drain();
  assert.equal(fake.log.length, 1, "no more attempts while signed out");
  outbox.resume();
  await outbox.drain();
  assert.equal(outbox.needsSignIn(), false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.status, "sent");
});

test("two accounts on one browser never replay each other's changes", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const store = new MemoryStore();
  const one = make(fake, store, "acc_1");
  await one.outbox.submit(workflow("a", "undecided", "toread"));
  await one.outbox.settled();
  fake.down = false; fake.log.length = 0;
  // Same browser, same page: someone else signs in. Account 1's queue is set aside, untouched.
  one.outbox.setAccount("acc_2");
  await one.outbox.drain();
  assert.deepEqual(fake.log, [], "nothing of account 1 is sent under account 2");
  assert.equal(one.outbox.pendingCount(), 0, "and it is not shown to account 2");
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1"))).length, 1, "it is still on disk for account 1");
  // A fresh page for account 2 finds nothing either.
  const two = make(fake, store, "acc_2");
  await two.outbox.drain();
  assert.deepEqual(fake.log, []);
  // Account 1 comes back: its change is sent then.
  one.outbox.setAccount("acc_1");
  await one.outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @5"]);
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
});

test("another installation served from the same browser has its own queue", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const store = new MemoryStore();
  const here = make(fake, store, "acc_1", "https://purss.test");
  await here.outbox.submit(workflow("a", "undecided", "toread"));
  await here.outbox.settled();
  fake.down = false; fake.log.length = 0;
  const there = make(fake, store, "acc_1", "https://other.example");
  await there.outbox.drain();
  assert.deepEqual(fake.log, [], "the same account id on another installation is a different person");
  assert.equal(there.outbox.pendingCount(), 0);
});

test("switching accounts while a change is in flight leaves it filed for its own account, never dropped", async () => {
  const fake = new Fake({ a: "undecided" });
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  fake.sender.workflow = async () => { await hold; throw { status: 404, code: "not_found", message: "That item wasn't found." } satisfies Fail; };
  const store = new MemoryStore();
  const { outbox, seen } = make(fake, store, "acc_1");
  const pending = outbox.submit(workflow("a", "undecided", "toread"));
  await tick();
  outbox.setAccount("acc_2"); // the answer will come back under the other session
  release();
  await outbox.settled();
  assert.equal((await pending).status, "deferred", "the person who was waiting is told it is kept for later");
  assert.deepEqual(seen, [], "no outcome is reported to account 2");
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1"))).length, 1);
});

test("a change PURSS confirms after another account signed in leaves nothing on disk, and is not sent again when its own account comes back", async () => {
  const fake = new Fake({ a: "undecided" });
  let release!: () => void;
  fake.holds.set("workflow a", new Promise<void>((r) => { release = r; }));
  const store = new MemoryStore();
  const { outbox, seen } = make(fake, store, "acc_1");
  const pending = outbox.submit(workflow("a", "undecided", "toread"));
  await tick(); // the request is out and PURSS has not answered
  outbox.setAccount("acc_2");
  release();
  await outbox.settled();
  assert.equal((await pending).status, "deferred", "the person who was waiting is told it is kept for later");
  assert.equal(fake.rows.get("a")!.workflow, "toread", "PURSS made the change");
  assert.deepEqual(seen, [], "no outcome is reported to account 2");
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), [], "it went through: nothing of it stays on disk");
  outbox.setAccount("acc_1");
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @5"], "so account 1 does not send it again");
  assert.equal(outbox.pendingCount(), 0);
});

/** A device that holds what it is given but refuses to let go of it. */
class RefusesRemoves extends MemoryStore {
  override async remove(): Promise<void> { throw new Error("the device refuses"); }
}

test("a change PURSS confirmed stays confirmed when the device will not remove it: it is not sent again", async () => {
  const fake = new Fake({ a: "undecided" });
  const store = new RefusesRemoves();
  const { outbox } = make(fake, store);
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  assert.equal(out.status, "sent");
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1"))).length, 1, "the device still holds it");
  assert.equal(outbox.pendingCount(), 0, "but it is not waiting any more");
  await outbox.drain();
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow a toread @5"], "what the device kept is not sent a second time");
});

test("a change taken back stays taken back when the device will not remove it: it is not sent later", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox, store } = make(fake, new RefusesRemoves(), "acc_1", "https://purss.test", { online: () => false });
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  assert.deepEqual(await outbox.cancel(out.status === "deferred" ? out.entry.id : ""), { status: "cancelled" });
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1"))).length, 1, "the device still holds it");
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, [], "what the device kept is not sent");
  assert.equal(outbox.pendingCount(), 0);
});

test("signing out asks what to do with changes that were not sent", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const { outbox, store } = make(fake);
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.submit(workflow("b", "undecided", "finished"));
  await outbox.settled();
  const asked: { count: number; failed: boolean }[] = [];

  // Nothing waiting: straight through, nothing asked.
  const empty = make(new Fake(), new MemoryStore());
  assert.equal(await signOutGate(empty.outbox, async () => { throw new Error("asked"); }), "go");

  // "Stay signed in": nothing is touched.
  assert.equal(await signOutGate(outbox, async (i) => { asked.push(i); return "stay"; }), "stay");
  assert.deepEqual(asked, [{ count: 2, failed: false }]);
  assert.equal(outbox.pendingCount(), 2);

  // "Send them first" while PURSS cannot be reached: asked again, saying so; then "Stay".
  const answers = ["send", "stay"] as const;
  let n = 0;
  assert.equal(await signOutGate(outbox, async (i) => { asked.push(i); return answers[n++]!; }), "stay");
  assert.deepEqual(asked.slice(1), [{ count: 2, failed: false }, { count: 2, failed: true }]);
  assert.equal(outbox.pendingCount(), 2, "still there");

  // "Send them first" with the connection back: sent, then signing out goes ahead.
  fake.down = false; fake.log.length = 0;
  assert.equal(await signOutGate(outbox, async () => "send"), "go");
  assert.deepEqual(fake.log, ["workflow a toread @5", "workflow b finished @5"]);
  assert.equal(outbox.pendingCount(), 0);

  // "Discard them": gone from memory and from the device, and nothing is sent.
  fake.down = true;
  await outbox.submit(workflow("a", "toread", "finished", 6));
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  assert.equal(await signOutGate(outbox, async () => "discard"), "go");
  assert.equal(outbox.pendingCount(), 0);
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
  await outbox.drain();
  assert.deepEqual(fake.log, []);
});

test("a change that never left can be taken back, once, and nothing is sent for it later", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox, store } = make(fake, new MemoryStore(), "acc_1", "https://purss.test", { online: () => false });
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  assert.equal(out.status, "deferred");
  await outbox.settled();
  const id = out.status === "deferred" ? out.entry.id : "";
  assert.notEqual((await store.load(scopeOf("https://purss.test", "acc_1")))[0]?.tried, true, "no connection: it cannot have reached PURSS");
  assert.deepEqual(await outbox.cancel(id), { status: "cancelled" });
  assert.equal(outbox.pendingCount(), 0);
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
  assert.deepEqual(await outbox.cancel(id), { status: "undo" }, "a second Undo finds nothing to take back: whatever happened to it, the opposite change is the only way");
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, []);
});

test("pending items are shown as they will look, and the view tells its watchers when it changes", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox } = make(fake);
  let views = 0;
  outbox.subscribe(() => { views++; });
  const before = outbox.pendingItemIds();
  await outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true });
  assert.notEqual(outbox.pendingItemIds(), before);
  assert.equal(views > 0, true);
  const shown = outbox.overlay([itemDto({ id: "a", workflow: "undecided", revision: 5 }), itemDto({ id: "other", workflow: "undecided", revision: 5 })]);
  assert.deepEqual(shown[0]!.basketIds, ["bkt_1"]);
  assert.deepEqual(shown[1]!.basketIds, []);
});

test("without a way to keep changes on disk they are still sent from memory", async () => {
  const fake = new Fake({ a: "undecided" });
  const broken = { load: async () => { throw new Error("denied"); }, put: async () => { throw new Error("quota"); }, remove: async () => { throw new Error("denied"); }, count: async () => { throw new Error("denied"); }, clearAll: async () => { throw new Error("denied"); } };
  let t = 0;
  const outbox = new Outbox({ store: broken, sender: fake.sender, now: () => t++ });
  outbox.setAccount("acc_1");
  const out = await outbox.submit(workflow("a", "undecided", "finished"));
  assert.equal(out.status, "sent");
});

// ---------- clearing New, several items, and taking a change back across tabs ----------

test("a clear of the New marker whose answer was lost does not strand a change queued behind it", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("clearNew"), error: offline, applied: true }); // it committed, the answer never came
  const { outbox, seen } = make(fake);
  assert.equal((await outbox.submit({ kind: "clearNew", itemIds: ["a"] })).status, "deferred");
  await outbox.settled();
  assert.equal(fake.rows.get("a")!.isNew, false, "PURSS cleared it");
  assert.equal(fake.rows.get("a")!.revision, 5, "and the clear did not move the revision");
  fake.down = true; // still no signal when the second change is made, on the revision from before the clear
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread", 5))).status, "deferred");
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["clearNew a", "workflow a toread @5"], "the clear finds nothing left to do, and the change goes out on its own revision");
  assert.equal(fake.rows.get("a")!.workflow, "toread");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "sent"]);
  assert.equal(outbox.pendingCount(), 0);
});

test("a write made elsewhere is still caught behind a clear of the New marker", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox, seen } = make(fake);
  await outbox.submit({ kind: "clearNew", itemIds: ["a"] });
  await outbox.submit(workflow("a", "undecided", "toread", 5));
  await outbox.settled();
  fake.rows.get("a")!.revision = 8; // elsewhere, the item was changed and came back to Undecided
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["clearNew a", "workflow a toread @5", "get a"], "the conflict is found and the change dropped");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "dropped"]);
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
});

test("several changes made at once are each kept on disk with their own revision, and all go out after a lost connection", async () => {
  const fake = new Fake({ a: "undecided", b: "toread", c: "undecided" });
  fake.rows.get("b")!.revision = 9;
  fake.down = true;
  const { outbox, store } = make(fake);
  const outs = await outbox.submitMany([workflow("a", "undecided", "finished", 5), workflow("b", "toread", "finished", 9), workflow("c", "undecided", "finished", 5)]);
  assert.deepEqual(outs.map((o) => o.status), ["deferred", "deferred", "deferred"]);
  const kept = await store.load(scopeOf("https://purss.test", "acc_1"));
  assert.deepEqual(kept.map((e) => (e.kind === "workflow" ? [e.itemId, e.revision] : null)), [["a", 5], ["b", 9], ["c", 5]], "each item's own revision");
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  const reloaded = make(fake, store); // the page was closed and opened again
  await reloaded.outbox.drain();
  assert.deepEqual(fake.log, ["workflow a finished @5", "workflow b finished @9", "workflow c finished @5"]);
  assert.deepEqual([...fake.rows.values()].map((i) => i.workflow), ["finished", "finished", "finished"]);
});

test("one of several changes made against an old revision is dropped on its own, the others go through", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.rows.get("b")!.revision = 8;
  fake.rows.get("b")!.workflow = "ignored"; // changed elsewhere meanwhile
  const { outbox } = make(fake);
  const outs = await outbox.submitMany([workflow("a", "undecided", "toread", 5), workflow("b", "undecided", "toread", 5)]);
  assert.deepEqual(outs.map((o) => o.status), ["sent", "dropped"]);
  assert.equal(fake.rows.get("a")!.workflow, "toread");
  assert.equal(fake.rows.get("b")!.workflow, "ignored", "the other device's choice stands");
});

/** Two tabs of one browser share the store and take turns on one lock. */
function sharedLock() {
  let held = false;
  const waiters: (() => void)[] = [];
  const release = () => { held = false; waiters.shift()?.(); };
  return {
    exclusive: async (fn: () => Promise<void>) => { if (held) return false; held = true; try { await fn(); return true; } finally { release(); } },
    locked: async <T>(fn: () => Promise<T>): Promise<T> => {
      while (held) await new Promise<void>((r) => waiters.push(r));
      held = true;
      try { return await fn(); } finally { release(); }
    },
  };
}
/**
 * One turn of the event loop. Everything here runs on promises that settle at once, so after a turn nothing can move on without
 * the test releasing something: it is how a test shows that a step is waiting, and lets the steps that can run, run.
 */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const fault = { status: 503, code: "error", message: "" } satisfies Fail;
const stored = (store: MemoryStore, account = "acc_1") => store.load(scopeOf("https://purss.test", account));

test("\"Send them first\" sends a change that is waiting out a server fault, without waiting for its retry", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: "workflow a", error: fault });
  const { outbox, store } = make(fake);
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  const asked: boolean[] = [];
  assert.equal(await signOutGate(outbox, async (i) => { asked.push(i.failed); return asked.length === 1 ? "send" : "stay"; }), "go");
  assert.deepEqual(asked, [false], "asked once: it was sent");
  assert.deepEqual(fake.log, ["workflow a toread @5", "workflow a toread @5"]);
  assert.deepEqual(await stored(store), []);
});

test("\"Send them first\" in one tab does not send again a change another tab sent meanwhile", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: "keep a", error: fault });
  const lock = sharedLock();
  const store = new MemoryStore();
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  assert.equal((await tabA.outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true })).status, "deferred");
  tabB.advance(60_000);
  await tabB.outbox.drain(); // tab B's retry comes round first and sends it
  fake.rows.get("a")!.baskets.clear(); // then the item is taken out of the basket
  await tabA.outbox.sendNow();
  assert.deepEqual(fake.log, ["keep a bkt_1", "keep a bkt_1"], "the keep is not sent a second time");
  assert.deepEqual([...fake.rows.get("a")!.baskets], [], "the later removal stands");
});

test("\"Send them first\" while one of the tab's own writes is still on its way to disk does not send a change another tab sent", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.failures.push({ when: "keep a", error: fault });
  const lock = sharedLock();
  let letWrite!: () => void;
  const held = new Promise<void>((r) => { letWrite = r; });
  class SlowStore extends MemoryStore { override async put(entry: Entry): Promise<void> { if ("itemId" in entry && entry.itemId === "b") await held; return super.put(entry); } }
  const store = new SlowStore();
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  assert.equal((await tabA.outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true })).status, "deferred");
  tabB.advance(60_000);
  await tabB.outbox.drain();
  fake.rows.get("a")!.baskets.clear();
  tabA.advance(60_000); // tab A's own retry time has come as well
  const writing = tabA.outbox.submit({ kind: "keep", itemId: "b", basketId: "bkt_1", on: true });
  await tabA.outbox.sendNow();
  letWrite();
  await writing;
  await tabA.outbox.settled();
  assert.deepEqual(fake.log.filter((l) => l.startsWith("keep a")), ["keep a bkt_1", "keep a bkt_1"], "the keep tab B sent is not sent again");
  assert.deepEqual([...fake.rows.get("a")!.baskets], []);
});

test("after \"Send them first\" fails and the person stays signed in, the changes keep their waits", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.failures.push({ when: "workflow a", error: fault }, { when: "workflow b", error: fault });
  const { outbox, store } = make(fake);
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.submit(workflow("b", "undecided", "toread"));
  const waits = (await stored(store)).map((e) => e.notBefore);
  fake.down = true;
  const asked: boolean[] = [];
  assert.equal(await signOutGate(outbox, async (i) => { asked.push(i.failed); return asked.length === 1 ? "send" : "stay"; }), "stay");
  assert.deepEqual(asked, [false, true], "asked again, saying it could not be sent");
  fake.down = false; fake.log.length = 0;
  await outbox.drain();
  assert.deepEqual(fake.log, [], "an ordinary pass still waits out the pauses");
  assert.deepEqual((await stored(store)).map((e) => e.notBefore), waits, "nothing about their waits was written");
});

test("discarding at sign-out waits for a send in another tab, and the discarded change is not brought back", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: "keep a", error: fault });
  const lock = sharedLock();
  const store = new MemoryStore();
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  assert.equal((await tabA.outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true })).status, "deferred");
  let letGo!: () => void;
  fake.holds.set("keep a", new Promise<void>((r) => { letGo = r; }));
  const sending = tabA.outbox.sendNow();
  await tick();
  let discarded = false;
  const discarding = tabB.outbox.discard().then((n) => { discarded = true; return n; });
  await tick();
  assert.equal(discarded, false, "Discard waits for the tab that is sending");
  letGo();
  await sending;
  await discarding;
  assert.deepEqual(fake.log, ["keep a bkt_1", "keep a bkt_1"], "sent once by Send them first, never again");
  assert.deepEqual(await stored(store), []);
  await tabA.outbox.drain();
  await tabB.outbox.drain();
  assert.equal(fake.log.length, 2);
});

test("\"Send them first\" asked for one account does nothing once another account is signed in", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.failures.push({ when: "workflow a", error: fault }, { when: "workflow b", error: fault });
  const lock = sharedLock();
  const store = new MemoryStore();
  const { outbox } = make(fake, store, "acc_2", "https://purss.test", lock);
  await outbox.ready;
  await outbox.submit(workflow("b", "undecided", "toread")); // acc_2's own change, waiting out a pause
  outbox.setAccount("acc_1");
  await outbox.ready;
  await outbox.submit(workflow("a", "undecided", "toread"));
  let letGo!: () => void;
  const otherTab = lock.locked(() => new Promise<void>((r) => { letGo = r; }));
  const sending = outbox.sendNow(); // for acc_1, waiting for the lock
  outbox.setAccount("acc_2");
  await outbox.ready;
  letGo();
  await otherTab;
  await sending;
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow b toread @5", "workflow a toread @5"], "acc_2's change still waits out its pause");
});

test("Discard chosen for one account removes nothing once another account is signed in", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const lock = sharedLock();
  const store = new MemoryStore();
  const { outbox } = make(fake, store, "acc_2", "https://purss.test", lock);
  await outbox.ready;
  await outbox.submit(workflow("b", "undecided", "toread"));
  outbox.setAccount("acc_1");
  await outbox.ready;
  await outbox.submit(workflow("a", "undecided", "toread"));
  let letGo!: () => void;
  const otherTab = lock.locked(() => new Promise<void>((r) => { letGo = r; }));
  const discarding = outbox.discard(); // for acc_1, waiting for the lock
  outbox.setAccount("acc_2");
  await outbox.ready;
  letGo();
  await otherTab;
  assert.equal(await discarding, 0);
  assert.equal((await stored(store, "acc_2")).length, 1, "acc_2's change stays");
  assert.equal((await stored(store, "acc_1")).length, 1, "acc_1's change stays filed under acc_1");
});

test("Discard removes the account's changes another tab queued too", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const lock = sharedLock();
  const store = new MemoryStore();
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  await tabA.outbox.submit(workflow("a", "undecided", "toread"));
  await tabB.outbox.submit(workflow("b", "undecided", "toread"));
  assert.equal(await tabA.outbox.discard(), 2);
  assert.deepEqual(await stored(store), []);
});

test("without Web Locks, \"Send them first\" and a pass the page starts meanwhile send a change once", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: "workflow a", error: fault });
  let holdReads = false;
  let letRead!: () => void;
  class SlowReads extends MemoryStore { override async load(scope: string): Promise<Entry[]> { if (holdReads) await new Promise<void>((r) => { letRead = r; }); return super.load(scope); } }
  const store = new SlowReads();
  const { outbox, advance } = make(fake, store); // no lock: exclusive and locked let everything through
  await outbox.ready;
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  await outbox.settled();
  advance(60_000);
  let letSend!: () => void;
  fake.holds.set("workflow a", new Promise<void>((r) => { letSend = r; }));
  holdReads = true;
  const sending = outbox.sendNow(); // reads the device: held
  await tick();
  holdReads = false;
  const passing = outbox.drain(); // a pass of the page's own: its request held
  await tick();
  letRead(); // the change is still on the device while that request is out
  await tick();
  letSend();
  await sending;
  await passing;
  await outbox.settled();
  assert.deepEqual(fake.log, ["workflow a toread @5", "workflow a toread @5"], "the retry after the fault, once");
});

test("a \"Send them first\" that cannot reach PURSS does not send again at once for a pass asked for meanwhile", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: "workflow a", error: fault });
  let letAnswer!: () => void;
  const answer = new Promise<void>((r) => { letAnswer = r; });
  let calls = 0;
  const sender: Sender = { ...fake.sender, workflow: async (...args) => { calls += 1; if (calls === 2) { await answer; throw offline; } return fake.sender.workflow(...args); } };
  const { outbox, advance } = make(fake, new MemoryStore(), "acc_1", "https://purss.test", { sender });
  await outbox.ready;
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  await outbox.settled();
  advance(60_000); // its wait is over, so any pass would send it
  const sending = outbox.sendNow();
  await tick();
  void outbox.drain(); // the retry timer, say, while the request is out
  letAnswer();
  await sending;
  await outbox.settled();
  assert.equal(calls, 2, "no second try straight after the connection failed");
  assert.equal(outbox.pendingCount(), 1);
});

test("\"Send them first\" while one of the tab's own writes is on its way to disk also sends a change only another tab knew about", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided", c: "undecided" });
  fake.down = true;
  const lock = sharedLock();
  let letWrite!: () => void;
  const held = new Promise<void>((r) => { letWrite = r; });
  class SlowStore extends MemoryStore { override async put(entry: Entry): Promise<void> { if ("itemId" in entry && entry.itemId === "c") await held; return super.put(entry); } }
  const store = new SlowStore();
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  await tabA.outbox.submit(workflow("a", "undecided", "toread"));
  await tabB.outbox.submit(workflow("b", "undecided", "toread")); // tab A has not read it
  await Promise.all([tabA.outbox.settled(), tabB.outbox.settled()]);
  fake.down = false;
  const writing = tabA.outbox.submit(workflow("c", "undecided", "toread")); // its write to the device is held
  await tick();
  await tabA.outbox.sendNow();
  assert.ok(fake.log.includes("workflow b toread @5"), "tab B's change went too");
  assert.ok(fake.log.includes("workflow a toread @5"));
  letWrite();
  await writing;
  await tabA.outbox.settled();
  assert.deepEqual(await stored(store), []);
});

test("a change submitted while Discard reads the device gets an answer", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  let holdReads = false;
  let letRead!: () => void;
  class SlowReads extends MemoryStore { override async load(scope: string): Promise<Entry[]> { if (holdReads) await new Promise<void>((r) => { letRead = r; }); return super.load(scope); } }
  const store = new SlowReads();
  const { outbox } = make(fake, store);
  await outbox.ready;
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  holdReads = true;
  const discarding = outbox.discard();
  await tick();
  holdReads = false;
  let answered = false;
  const late = outbox.submit(workflow("b", "undecided", "toread")).then((o) => { answered = true; return o; });
  await tick();
  letRead();
  await discarding;
  await outbox.settled();
  await tick();
  assert.equal(answered, true, "the caller is not left waiting");
  await late;
});

test("a change held back on one item holds back later changes to every other item it touches", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.failures.push({ when: "workflow a", error: fault });
  const { outbox } = make(fake);
  await outbox.ready;
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred"); // a waits out a pause
  fake.down = true;
  await outbox.submit({ kind: "clearNew", itemIds: ["a", "b"] }); // waits behind a's change
  await outbox.submit(workflow("b", "undecided", "finished")); // must not overtake the clear of b's New marker
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  await outbox.drain();
  assert.deepEqual(fake.log, [], "nothing goes before a's change");
});

test("a pass asked for by the account signed in while \"Send them first\" ran for another goes ahead", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const store = new MemoryStore();
  const { outbox } = make(fake, store, "acc_2");
  await outbox.ready;
  await outbox.submit(workflow("b", "undecided", "toread")); // acc_2's change, kept while PURSS was out of reach
  await outbox.settled();
  outbox.setAccount("acc_1");
  await outbox.ready;
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  fake.down = false;
  let letGo!: () => void;
  fake.holds.set("workflow a", new Promise<void>((r) => { letGo = r; }));
  const sending = outbox.sendNow();
  await tick();
  outbox.setAccount("acc_2"); // its sign-in asks for a pass
  await outbox.ready;
  void outbox.drain();
  letGo();
  await sending;
  await outbox.settled();
  assert.equal(fake.log.filter((l) => l === "workflow b toread @5").length, 2, "acc_2's change is sent again without waiting for another reason to");
});

/** A store whose writes for the given items wait until let go. */
function heldPuts(...items: string[]) {
  const waiting = new Map<string, () => void>();
  class Held extends MemoryStore {
    override async put(entry: Entry): Promise<void> {
      if ("itemId" in entry && items.includes(entry.itemId) && !waiting.has(entry.itemId)) await new Promise<void>((r) => waiting.set(entry.itemId, r));
      return super.put(entry);
    }
  }
  return { store: new Held(), letGo: (item: string) => waiting.get(item)?.() };
}

for (const choice of ["send", "discard"] as const) {
  test(`a change of a batch that is half on the device is not taken up again after signing out ${choice === "send" ? "sent" : "discarded"} it`, async () => {
    const fake = new Fake({ a: "undecided", b: "undecided", c: "undecided" });
    fake.down = true;
    const { store, letGo } = heldPuts("b", "c");
    const { outbox } = make(fake, store);
    await outbox.ready;
    const other = outbox.submit(workflow("c", "undecided", "toread")); // keeps the page from reading the device again
    const batch = outbox.submitMany([workflow("a", "undecided", "toread"), workflow("b", "undecided", "toread")]); // a is on the device, b on its way
    await tick();
    fake.down = false;
    if (choice === "send") await outbox.sendNow(); else await outbox.discard();
    const sentA = fake.log.filter((l) => l === "workflow a toread @5").length;
    letGo("b"); // the batch is kept; c is still on its way, so the next pass does not read the device first
    await batch;
    await outbox.settled();
    assert.equal(fake.log.filter((l) => l === "workflow a toread @5").length, sentA, "a is not sent again");
    letGo("c");
    await other;
    assert.equal(sentA, choice === "send" ? 1 : 0);
  });
}

test("a change of another tab that \"Send them first\" sends and PURSS refuses is still told", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const lock = sharedLock();
  const { store, letGo } = heldPuts("b");
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  await tabB.outbox.submit(workflow("a", "undecided", "toread")); // only tab B knows it
  await tabB.outbox.settled();
  const writing = tabA.outbox.submit(workflow("b", "undecided", "toread")); // tab A's own write, held
  fake.down = false;
  fake.failures.push({ when: "workflow a", error: { status: 400, code: "invalid", message: "No." } });
  const sending = tabA.outbox.sendNow();
  await new Promise((r) => setTimeout(r, 2_100)); // past the wait for writes on their way to the device
  letGo("b");
  await sending;
  await writing;
  const dropped = tabA.seen.find((o) => o.status === "dropped");
  assert.ok(dropped && dropped.status === "dropped" && dropped.late, "told as a late answer, which the page shows");
});

test("signing out with \"Send them first\" waits for a change still on its way to the device, and sends it", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const { store, letGo } = heldPuts("b");
  const { outbox } = make(fake, store);
  await outbox.ready;
  await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  const writing = outbox.submit(workflow("b", "undecided", "toread")); // held before it reaches the device
  fake.down = false;
  const gate = signOutGate(outbox, async () => "send");
  await new Promise((r) => setTimeout(r, 300)); // it reaches the device a moment after Send them first was pressed
  letGo("b");
  assert.equal(await gate, "go");
  assert.ok(fake.log.includes("workflow b toread @5"), "b went before signing out went ahead");
  await writing;
  assert.deepEqual(await stored(store), []);
});

test("\"Send them first\" sends a change as another tab last moved it, not this page's older copy", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const lock = sharedLock();
  const store = new MemoryStore();
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  await tabA.outbox.submit(workflow("a", "undecided", "toread"));
  await tabA.outbox.submit(workflow("a", "toread", "finished"));
  await tabA.outbox.settled();
  fake.down = false;
  fake.failures.push({ when: "workflow a finished", error: offline });
  await tabB.outbox.drain(); // sends To read (revision 6) and moves Finished on to 6 on the device, then loses the connection
  await tabA.outbox.sendNow();
  assert.equal(fake.rows.get("a")!.workflow, "finished", "Finished went through on the revision tab B left it at");
  assert.equal(tabA.seen.filter((o) => o.status === "dropped").length, 0);
});

test("changes queued behind a send in progress are not sent once Discard is chosen", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const { outbox, store } = make(fake);
  await outbox.ready;
  await outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true });
  await outbox.submit({ kind: "keep", itemId: "b", basketId: "bkt_1", on: true });
  await outbox.settled();
  fake.down = false; fake.log.length = 0;
  let letGo!: () => void;
  fake.holds.set("keep a", new Promise<void>((r) => { letGo = r; }));
  const passing = outbox.drain(); // a is out
  await tick();
  const discarding = outbox.discard();
  await tick();
  letGo();
  await passing;
  await discarding;
  assert.deepEqual(fake.log, ["keep a bkt_1"], "b is not sent after Discard was chosen");
  assert.deepEqual(await stored(store), []);
});

test("signing out asks about a change that is still on its way to the device", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { store, letGo } = heldPuts("a");
  const { outbox } = make(fake, store);
  await outbox.ready;
  const writing = outbox.submit(workflow("a", "undecided", "toread"));
  await tick();
  let asked = 0;
  assert.equal(await signOutGate(outbox, async () => { asked += 1; return "stay"; }), "stay");
  assert.equal(asked, 1, "it is not signed out as if nothing waited");
  letGo("a");
  await writing;
});

test("a change of one account still on its way to the device is not asked about when another account signs out", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { store, letGo } = heldPuts("a");
  const { outbox } = make(fake, store, "acc_1");
  await outbox.ready;
  const writing = outbox.submit(workflow("a", "undecided", "toread"));
  await tick();
  outbox.setAccount("acc_2");
  await outbox.ready;
  assert.equal(await signOutGate(outbox, async () => { throw new Error("asked"); }), "go");
  letGo("a");
  await writing;
});

test("a change still on its way to the device when another account signs in gets an answer and stays filed under its own account", { timeout: 5_000 }, async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { store, letGo } = heldPuts("a");
  const { outbox } = make(fake, store, "acc_1");
  await outbox.ready;
  let answer: Outcome | null = null;
  const writing = outbox.submit(workflow("a", "undecided", "toread")).then((o) => { answer = o; });
  await tick();
  outbox.setAccount("acc_2");
  await outbox.ready;
  letGo("a");
  await writing;
  assert.equal(answer!.status, "deferred");
  assert.equal((await stored(store, "acc_1")).length, 1);
  assert.equal(outbox.pendingCount(), 0, "nothing of it in the other account's queue");
});

test("taking a change back while another tab is sending it waits for that tab, and then undoes what it did", async () => {
  const fake = new Fake({ a: "undecided", x: "undecided" });
  const lock = sharedLock();
  const store = new MemoryStore();
  let letGo!: () => void;
  fake.holds.set("keep x", new Promise<void>((r) => { letGo = r; }));
  let letGoA!: () => void;
  fake.holds.set("keep a", new Promise<void>((r) => { letGoA = r; }));
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  // Tab B is busy sending x, so tab A's keep waits in the queue.
  const first = tabB.outbox.submit({ kind: "keep", itemId: "x", basketId: "bkt_1", on: true });
  await tick();
  const second = await tabA.outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: true });
  assert.equal(second.status, "deferred");
  const entryId = second.status === "deferred" ? second.entry.id : "";
  // Tab B goes round again, finds tab A's keep in the shared queue and sends it.
  void tabB.outbox.drain();
  letGo();
  await first;
  await tick();
  assert.ok(fake.log.includes("keep a bkt_1"), "tab B has taken tab A's keep to PURSS");
  // Undo in tab A, while that request is in the air.
  const undo = tabA.outbox.cancel(entryId);
  let settledEarly = false;
  void undo.then(() => { settledEarly = true; });
  await tick();
  assert.equal(settledEarly, false, "Undo waits for the tab that is sending");
  letGoA();
  const result = await undo;
  assert.deepEqual(result, { status: "undo" }, "it was sent, so it is not simply cancelled");
  assert.deepEqual([...fake.rows.get("a")!.baskets], ["bkt_1"], "PURSS has it kept");
  // The caller sends the opposite change; afterwards nothing is kept and no queue holds anything.
  assert.equal((await tabA.outbox.submit({ kind: "keep", itemId: "a", basketId: "bkt_1", on: false })).status, "sent");
  assert.deepEqual([...fake.rows.get("a")!.baskets], []);
  assert.equal(tabA.outbox.pendingCount() + tabB.outbox.pendingCount(), 0);
});

test("an answer lost after the request left is not taken back as if it never went; the item is read to find out", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("workflow a"), error: offline, applied: true }); // it committed, the answer never came
  const { outbox, store } = make(fake);
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  assert.equal(out.status, "deferred");
  await outbox.settled();
  const entryId = out.status === "deferred" ? out.entry.id : "";
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1")))[0]?.tried, true, "kept on disk as started before it left");
  fake.log.length = 0;
  const result = await outbox.cancel(entryId);
  assert.deepEqual(result, { status: "undo", revision: 6 }, "it took effect: undo must send the opposite change, on the revision read back");
  assert.deepEqual(fake.log, ["get a"]);
  assert.equal(outbox.pendingCount(), 0);
  // The opposite change, on that revision, restores the workflow.
  assert.equal((await outbox.submit(workflow("a", "toread", "undecided", 6))).status, "sent");
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
});

test("an answer lost after a change was sent, where the item turned out not to have it, is cancelled after all", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("workflow a"), error: offline }); // lost before it committed
  const { outbox } = make(fake);
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  const entryId = out.status === "deferred" ? out.entry.id : "";
  assert.deepEqual(await outbox.cancel(entryId), { status: "cancelled" }, "the item does not have the workflow, so nothing needs undoing");
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
});

test("Undo in a tab whose queued workflow change another tab already sent reads the item and gets the revision to undo on", async () => {
  const fake = new Fake({ a: "undecided", x: "undecided" });
  const lock = sharedLock();
  const store = new MemoryStore();
  let letGo!: () => void;
  fake.holds.set("keep x", new Promise<void>((r) => { letGo = r; }));
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  // Tab B is busy sending x, so tab A's change waits in the shared queue.
  const first = tabB.outbox.submit({ kind: "keep", itemId: "x", basketId: "bkt_1", on: true });
  await tick();
  const change = workflow("a", "undecided", "toread", 5);
  const second = await tabA.outbox.submit(change);
  assert.equal(second.status, "deferred");
  const entryId = second.status === "deferred" ? second.entry.id : "";
  // Tab B goes round again, sends tab A's change and takes it off the shared queue.
  void tabB.outbox.drain();
  letGo();
  await first;
  await tabB.outbox.settled();
  assert.equal(fake.rows.get("a")!.workflow, "toread", "tab B has sent it");
  assert.equal((await store.load(scopeOf("https://purss.test", "acc_1"))).length, 0, "and removed it");
  // Tab A's Undo: the entry is gone, but A still knows what the change was, so the item is read.
  fake.log.length = 0;
  const result = await tabA.outbox.cancel(entryId, change);
  assert.deepEqual(result, { status: "undo", revision: 6 }, "it has the target workflow, on revision 6");
  assert.deepEqual(fake.log, ["get a"]);
  // The opposite change on that revision restores the workflow (on the page's stale revision 5 it would have conflicted).
  assert.equal((await tabA.outbox.submit(workflow("a", "toread", "undecided", 6))).status, "sent");
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
  // And when the item turns out not to have the target workflow, there is nothing to undo.
  fake.rows.get("a")!.workflow = "finished";
  assert.deepEqual(await tabA.outbox.cancel("ent_gone", change), { status: "cancelled" });
});

/** Tab B sends tab A's queued workflow change (A is left holding a change that is gone from the queue); returns what A needs to Undo it. */
async function otherTabSent(store: MemoryStore = new MemoryStore()) {
  const fake = new Fake({ a: "undecided", x: "undecided" });
  const lock = sharedLock();
  let letGo!: () => void;
  fake.holds.set("keep x", new Promise<void>((r) => { letGo = r; }));
  const tabB = make(fake, store, "acc_1", "https://purss.test", lock);
  const tabA = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([tabA.outbox.ready, tabB.outbox.ready]);
  const first = tabB.outbox.submit({ kind: "keep", itemId: "x", basketId: "bkt_1", on: true });
  await tick();
  const change = workflow("a", "undecided", "toread", 5);
  const queued = await tabA.outbox.submit(change);
  const entryId = queued.status === "deferred" ? queued.entry.id : "";
  void tabB.outbox.drain();
  letGo();
  await first;
  await tabB.outbox.settled();
  assert.equal(fake.rows.get("a")!.workflow, "toread", "tab B sent it");
  return { fake, store, tabA, change, entryId };
}

test("Undo in a tab, with no connection to read the item, is kept and restores the workflow when the connection is back", async () => {
  const { fake, store, tabA, change, entryId } = await otherTabSent();
  fake.down = true; // no signal: the read-back fails
  const result = await tabA.outbox.cancel(entryId, change);
  assert.deepEqual(result, { status: "pending" }, "the Undo is kept rather than sent on a revision that is now stale");
  const kept = await store.load(scopeOf("https://purss.test", "acc_1"));
  assert.deepEqual(kept.map((e) => (e.kind === "undoWorkflow" ? [e.itemId, e.applied, e.restore] : e.kind)), [["a", "toread", "undecided"]], "kept on disk as its own entry");
  assert.equal(tabA.outbox.pendingCount(), 1);
  assert.equal(tabA.outbox.overlay([itemDto({ id: "a", workflow: "toread", revision: 6 })])[0]!.workflow, "undecided", "meanwhile the item shows as restored");
  await tabA.outbox.settled();
  fake.down = false; fake.log.length = 0;
  tabA.outbox.resume();
  await tabA.outbox.drain();
  assert.deepEqual(fake.log, ["get a", "workflow a undecided @6"], "read first, then put back on the revision just read");
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
  assert.equal(tabA.outbox.pendingCount(), 0);
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
});

test("a kept Undo does nothing, quietly, if the item no longer has the workflow that was applied", async () => {
  const { fake, store, tabA, change, entryId } = await otherTabSent();
  fake.down = true;
  assert.deepEqual(await tabA.outbox.cancel(entryId, change), { status: "pending" });
  await tabA.outbox.settled();
  fake.rows.get("a")!.workflow = "finished"; // changed elsewhere meanwhile
  fake.down = false; fake.log.length = 0;
  const seen: Outcome[] = [];
  tabA.outbox.onOutcome((o) => seen.push(o));
  tabA.outbox.resume();
  await tabA.outbox.drain();
  assert.deepEqual(fake.log, ["get a"], "nothing is written");
  assert.equal(fake.rows.get("a")!.workflow, "finished", "the other change stands");
  assert.deepEqual(seen.map((o) => (o.status === "sent" && o.result.kind === "undoWorkflow" ? o.result.item : "x")), [null], "finished with nothing to say");
  assert.deepEqual(await store.load(scopeOf("https://purss.test", "acc_1")), []);
});

test("changes queued behind a kept Undo are carried to the revision the Undo produced, and still go through", async () => {
  const { fake, tabA, change, entryId } = await otherTabSent();
  fake.down = true;
  assert.deepEqual(await tabA.outbox.cancel(entryId, change), { status: "pending" });
  // Offline, the item shows as restored to New at revision 6, and the person goes on to finish it.
  assert.equal((await tabA.outbox.submit(workflow("a", "undecided", "finished", 6))).status, "deferred");
  await tabA.outbox.settled();
  fake.down = false; fake.log.length = 0;
  const seen: Outcome[] = [];
  tabA.outbox.onOutcome((o) => seen.push(o));
  tabA.outbox.resume();
  await tabA.outbox.drain();
  assert.deepEqual(fake.log, ["get a", "workflow a undecided @6", "workflow a finished @7"], "the later change is sent on the revision the Undo's write produced");
  assert.equal(fake.rows.get("a")!.workflow, "finished");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "sent"], "nothing was dropped");
  assert.equal(tabA.outbox.pendingCount(), 0);
});

// ---------- an Undo and the account it belongs to ----------

/** A point a test holds a step at: `arrived` says the step is there, `release()` lets it go on. */
function holdPoint() {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => { arrive = r; });
  const released = new Promise<void>((r) => { release = r; });
  return { arrived, release, wait: async () => { arrive(); await released; } };
}
const kept = (entries: readonly Entry[]) => entries.map((e) => (e.kind === "undoWorkflow" ? [e.itemId, e.applied, e.restore] : e.kind));
const SCOPE_1 = scopeOf("https://purss.test", "acc_1");
const SCOPE_2 = scopeOf("https://purss.test", "acc_2");

test("an Undo whose read is out when another account signs in is not done for the new account, and stays filed for its own", async () => {
  const { fake, store, tabA, change, entryId } = await otherTabSent();
  const read = holdPoint();
  fake.beforeRead = async () => { await read.wait(); throw offline; };
  const cancelling = tabA.outbox.cancel(entryId, change);
  await read.arrived;
  tabA.outbox.setAccount("acc_2");
  read.release();
  assert.deepEqual(await cancelling, { status: "away" }, "not kept for the account that is signed in now");
  assert.deepEqual(await store.load(SCOPE_2), [], "nothing lands in the other account's partition");
  assert.equal(tabA.outbox.pendingCount(), 0, "nor in its queue");
  assert.deepEqual(kept(await store.load(SCOPE_1)), [["a", "toread", "undecided"]], "the Undo waits for its own account");
  // Its own account comes back: the Undo goes out.
  fake.beforeRead = undefined;
  tabA.outbox.setAccount("acc_1");
  await tabA.outbox.ready;
  await tabA.outbox.drain();
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
  assert.deepEqual(await store.load(SCOPE_1), []);
});

for (const reads of ["fails", "answers"] as const) {
  test(`an Undo whose read ${reads} after signing out is not reported as kept or as ready to send`, async () => {
    const { fake, store, tabA, change, entryId } = await otherTabSent();
    const read = holdPoint();
    fake.beforeRead = async () => { await read.wait(); if (reads === "fails") throw offline; };
    const cancelling = tabA.outbox.cancel(entryId, change);
    await read.arrived;
    tabA.outbox.setAccount(null);
    read.release();
    assert.deepEqual(await cancelling, { status: "away" }, reads === "fails" ? "there is no queue to keep it in" : "the opposite change must not be sent by whoever signs in next");
    assert.equal(tabA.outbox.pendingCount(), 0);
    assert.deepEqual(await store.load(SCOPE_2), []);
    assert.equal(fake.rows.get("a")!.workflow, "toread", "nothing was sent");
  });
}

test("an Undo being written to disk when another account signs in does not enter the new account's queue", async () => {
  class SlowPuts extends MemoryStore {
    point: ReturnType<typeof holdPoint> | null = null;
    override async put(entry: Entry): Promise<void> { await super.put(entry); await this.point?.wait(); }
  }
  const store = new SlowPuts();
  const { fake, tabA, change, entryId } = await otherTabSent(store);
  fake.down = true; // the read fails, so the Undo is kept
  store.point = holdPoint();
  const cancelling = tabA.outbox.cancel(entryId, change);
  await store.point.arrived;
  tabA.outbox.setAccount("acc_2");
  store.point.release();
  assert.deepEqual(await cancelling, { status: "away" });
  assert.equal(tabA.outbox.pendingCount(), 0, "the old account's entry is not in the new account's queue");
  assert.deepEqual(tabA.outbox.entries(), []);
  assert.deepEqual(await store.load(SCOPE_2), []);
  assert.deepEqual(kept(await store.load(SCOPE_1)), [["a", "toread", "undecided"]], "it is on disk under its own account");
});

test("an Undo waiting for the send lock when another account signs in does nothing for the new account", async () => {
  const fake = new Fake({ a: "undecided" });
  const lock = sharedLock();
  const { outbox } = make(fake, new MemoryStore(), "acc_1", "https://purss.test", lock);
  await outbox.ready;
  const busy = holdPoint();
  const otherTab = lock.locked(() => busy.wait()); // another tab is sending
  await busy.arrived;
  const cancelling = outbox.cancel("gone", workflow("a", "undecided", "toread", 5));
  await tick();
  outbox.setAccount("acc_2");
  busy.release();
  await otherTab;
  assert.deepEqual(await cancelling, { status: "away" });
  assert.deepEqual(fake.log, [], "the item is not read with the other account's session");
});

/** A store whose removals can be held open by a test: the entry is gone from disk, the call has not returned. */
class SlowRemoves extends MemoryStore {
  point: ReturnType<typeof holdPoint> | null = null;
  override async remove(id: string): Promise<void> { await super.remove(id); await this.point?.wait(); }
}

test("an Undo taking a sent change off the disk when another account signs in does not go on to read the item", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.failures.push({ when: (c) => c.startsWith("workflow a"), error: offline, applied: true }); // it committed, the answer never came
  const store = new SlowRemoves();
  const { outbox } = make(fake, store);
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  const entryId = out.status === "deferred" ? out.entry.id : "";
  fake.log.length = 0;
  store.point = holdPoint();
  const cancelling = outbox.cancel(entryId);
  await store.point.arrived;
  outbox.setAccount("acc_2");
  store.point.release();
  assert.deepEqual(await cancelling, { status: "away" });
  assert.deepEqual(fake.log, [], "the item is not read with the other account's session");
});

test("an Undo pressed when nobody is signed in is not done, and nothing is sent or filed", async () => {
  const fake = new Fake({ a: "undecided" });
  const { outbox, store } = make(fake, new MemoryStore(), "acc_1");
  await outbox.ready;
  outbox.setAccount(null);
  assert.deepEqual(await outbox.cancel("gone", workflow("a", "undecided", "toread", 5)), { status: "away" });
  assert.deepEqual(fake.log, []);
  assert.deepEqual(await store.load(SCOPE_1), []);
});

test("an Undo taking a change that never left off the disk when another account signs in is not done for the new account", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const store = new SlowRemoves();
  const { outbox } = make(fake, store, "acc_1", "https://purss.test", { online: () => false });
  const out = await outbox.submit(workflow("a", "undecided", "toread"));
  await outbox.settled();
  const entryId = out.status === "deferred" ? out.entry.id : "";
  assert.notEqual((await store.load(SCOPE_1))[0]?.tried, true, "it never left");
  store.point = holdPoint();
  const cancelling = outbox.cancel(entryId);
  await store.point.arrived;
  outbox.setAccount("acc_2");
  store.point.release();
  assert.deepEqual(await cancelling, { status: "away" }, "not 'cancelled': the caller must not roll anything back for the account that is signed in now");
  assert.deepEqual(await store.load(SCOPE_1), [], "the entry itself is gone from its own account's disk");
});

// ---------- changes made after a kept Undo ----------

/**
 * A send commits but its answer is lost: PURSS is at revision 1 while the page still has 0. The person takes it back with
 * no connection (the Undo is kept) and goes on from the restored state, still on the revision the page had.
 */
async function undoneWithoutConnection() {
  const fake = new Fake({ a: "undecided" });
  fake.rows.get("a")!.revision = 0;
  fake.failures.push({ when: (c) => c.startsWith("workflow a"), error: offline, applied: true });
  const { outbox, seen, store } = make(fake);
  const change = workflow("a", "undecided", "toread", 0);
  const sent = await outbox.submit(change);
  assert.equal(sent.status, "deferred");
  await outbox.settled();
  fake.down = true;
  assert.deepEqual(await outbox.cancel(sent.status === "deferred" ? sent.entry.id : "", change), { status: "pending" });
  assert.equal((await outbox.submit(workflow("a", "undecided", "finished", 0))).status, "deferred");
  await outbox.settled();
  assert.equal(fake.rows.get("a")!.revision, 1);
  fake.log.length = 0; seen.length = 0;
  return { fake, outbox, seen, store };
}

test("changes made after a kept Undo are sent on the revision the Undo produced, whatever revision the page had cached", async () => {
  const { fake, outbox, seen } = await undoneWithoutConnection();
  fake.down = false;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["get a", "workflow a undecided @1", "workflow a finished @2"], "the later change goes out on the Undo's result, not on the revision it was made against");
  assert.equal(fake.rows.get("a")!.workflow, "finished");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "sent"]);
  assert.equal(outbox.pendingCount(), 0);
});

test("a write made elsewhere is still caught behind a kept Undo: the Undo does nothing and the later change is refused", async () => {
  const { fake, outbox, seen } = await undoneWithoutConnection();
  Object.assign(fake.rows.get("a")!, { workflow: "ignored", revision: 2 }); // someone else's change, before the Undo could run
  fake.down = false;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["get a", "workflow a finished @0", "get a"], "nothing was written by the Undo, so nothing was rebased");
  assert.equal(fake.rows.get("a")!.workflow, "ignored");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "dropped"]);
});

// ---------- the player's own changes ----------

const playback = (itemId: string, to: "inprogress" | "finished", expectedWorkflowRevision: number, from: WorkflowState = "undecided") =>
  ({ kind: "workflow", itemId, from, to, revision: 5, playback: { sessionId: "play-1", expectedWorkflowRevision, startedWorkflowRevision: 0 } }) as const;

test("the player's changes made without a connection are kept, shown meanwhile, and sent in order when it is back", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox, seen } = make(fake);
  assert.equal((await outbox.submit(playback("a", "inprogress", 0))).status, "deferred");
  assert.equal((await outbox.submit(playback("a", "finished", 1, "inprogress"))).status, "deferred");
  await outbox.settled();
  const shown = outbox.overlay([itemDto({ id: "a", workflow: "undecided", revision: 5 })])[0]!;
  assert.deepEqual([shown.workflow, shown.workflowRevision, shown.playbackWorkflowSessionId], ["finished", 2, "play-1"], "what PURSS will have once they are sent");
  assert.equal(fake.rows.get("a")!.workflow, "undecided");
  fake.down = false; fake.log.length = 0;
  outbox.resume();
  await outbox.drain();
  assert.deepEqual(fake.log, ["workflow a inprogress @5", "workflow a finished @6"], "the second waits for the first, then goes on the revision it produced, as any change queued behind another");
  assert.equal(fake.rows.get("a")!.workflow, "finished");
  assert.deepEqual(seen.map((o) => o.status), ["sent", "sent"]);
  assert.equal(outbox.pendingCount(), 0);
});

test("a state set by hand elsewhere while the player's changes waited is kept: they are dropped, and the person's choice stands", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const { outbox, seen } = make(fake);
  await outbox.submit(playback("a", "inprogress", 0));
  await outbox.submit(playback("a", "finished", 1, "inprogress"));
  await outbox.settled();
  Object.assign(fake.rows.get("a")!, { workflow: "toread", revision: 6, workflowRevision: 1, session: null }); // on another device, by hand
  fake.down = false;
  outbox.resume();
  await outbox.drain();
  assert.equal(fake.rows.get("a")!.workflow, "toread");
  assert.deepEqual(seen.map((o) => (o.status === "dropped" ? o.reason : o.status)), ["conflict", "conflict"]);
  assert.equal(outbox.pendingCount(), 0);
});

test("the same state set by hand is not taken for the player's own change, but its own change whose answer was lost is", async () => {
  const lost = new Fake({ a: "undecided" });
  lost.failures.push({ when: (c) => c.startsWith("workflow a inprogress"), error: offline, applied: true });
  const first = make(lost);
  assert.equal((await first.outbox.submit(playback("a", "inprogress", 0))).status, "deferred");
  await first.outbox.settled();
  assert.equal(lost.rows.get("a")!.workflow, "inprogress", "PURSS has it");
  lost.log.length = 0;
  await first.outbox.drain();
  assert.deepEqual(lost.log, ["workflow a inprogress @5", "get a"]);
  assert.deepEqual(first.seen.map((o) => (o.status === "sent" && o.result.kind === "workflow" ? o.result.item : o.status)), [null], "already made by this session: nothing more to do or say");

  const byHand = new Fake({ a: "undecided" });
  byHand.down = true;
  const second = make(byHand);
  await second.outbox.submit(playback("a", "inprogress", 0));
  await second.outbox.settled();
  Object.assign(byHand.rows.get("a")!, { workflow: "inprogress", revision: 6, workflowRevision: 1, session: null });
  byHand.down = false;
  second.outbox.resume();
  await second.outbox.drain();
  assert.deepEqual(second.seen.map((o) => o.status), ["dropped"], "In progress, but chosen by the person: theirs");
});

// ---------- forgetting the device ----------

const itemChange = { kind: "keep", itemId: "x", basketId: "bkt_1", on: true } as const;

test("forgetting the device removes every account's changes from disk, those set aside and those this page never read included", async () => {
  const fake = new Fake({ a: "undecided", b: "undecided" });
  fake.down = true;
  const store = new MemoryStore();
  const tabA = make(fake, store, "acc_1");
  await tabA.outbox.submit(workflow("a", "undecided", "toread"));
  tabA.outbox.setAccount("acc_2"); // acc_1's change is set aside on disk
  const tabB = make(fake, store, "acc_3", "https://other.test"); // another tab, another installation, made a change this page has never read
  await tabB.outbox.submit(workflow("b", "undecided", "toread"));
  tabA.outbox.setAccount("acc_1");
  await tabA.outbox.ready;
  assert.equal(await tabA.outbox.countAll(), 2, "the count reads the device, not this page");
  assert.equal(tabA.outbox.pendingCount(), 1);
  await tabA.outbox.clearAll();
  assert.equal(await store.count(), 0);
  assert.equal(await tabA.outbox.countAll(), 0);
  assert.equal(tabA.outbox.pendingCount(), 0);
  assert.deepEqual(tabA.outbox.entries(), []);
});

test("forgetting the device waits for a send in another tab, so what that send writes after its answer does not bring the change back", async () => {
  const fake = new Fake({ x: "undecided" });
  const lock = sharedLock();
  const store = new MemoryStore();
  const answer = holdPoint();
  // PURSS is busy: the answer comes after the other tab asked to forget, and the send then keeps the change (and its count of attempts) on disk.
  const sender: Sender = { ...fake.sender, keep: async () => { await answer.wait(); throw { status: 503, code: "unavailable", message: "busy" } satisfies Fail; } };
  const sending = make(fake, store, "acc_1", "https://purss.test", { ...lock, sender });
  const leaving = make(fake, store, "acc_1", "https://purss.test", lock);
  await Promise.all([sending.outbox.ready, leaving.outbox.ready]);
  const submitted = sending.outbox.submit(itemChange);
  await answer.arrived;
  let cleared = false;
  const clearing = leaving.outbox.clearAll().then(() => { cleared = true; });
  await tick();
  assert.equal(cleared, false, "it waits for the tab that is sending");
  assert.equal(await store.count(), 1, "and takes nothing out from under it");
  answer.release();
  await Promise.all([clearing, submitted]);
  assert.equal(await store.count(), 0, "the entry the send wrote after its answer is gone too");
});

test("forgetting the device waits for a write of this page that is still on its way to disk, so it does not land after the clear", async () => {
  class LatePuts extends MemoryStore {
    point: ReturnType<typeof holdPoint> | null = null;
    override async put(entry: Entry): Promise<void> { await this.point?.wait(); await super.put(entry); }
  }
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const store = new LatePuts();
  const { outbox } = make(fake, store);
  await outbox.ready;
  store.point = holdPoint();
  const submitted = outbox.submit(workflow("a", "undecided", "toread"));
  await store.point.arrived; // the write has started, and the entry is not on disk yet
  let cleared = false;
  const clearing = outbox.clearAll().then(() => { cleared = true; });
  await tick();
  assert.equal(cleared, false, "the write started first, so it is waited for");
  store.point.release();
  await clearing;
  await submitted;
  await outbox.settled();
  assert.equal(await store.count(), 0);
});

test("after the device is forgotten this page writes nothing more to disk", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  const store = new MemoryStore();
  const { outbox } = make(fake, store);
  await outbox.ready;
  await outbox.clearAll();
  assert.equal((await outbox.submit(workflow("a", "undecided", "toread"))).status, "deferred");
  await outbox.settled();
  assert.equal(await store.count(), 0, "not the change, and not the mark that it was tried either");
});

test("forgetting the device when nothing is waiting changes nothing and does not hang", async () => {
  const { outbox, store } = make(new Fake({}), new MemoryStore());
  await outbox.clearAll();
  assert.equal(await store.count(), 0);
});

test("someone still waiting for the first answer of a change is not left waiting when the device is forgotten", async () => {
  const fake = new Fake({ x: "undecided" });
  const answer = holdPoint();
  const sender: Sender = { ...fake.sender, keep: async () => { await answer.wait(); throw offline; } };
  const { outbox } = make(fake, new MemoryStore(), "acc_1", "https://purss.test", { sender });
  const submitted = outbox.submit(itemChange);
  await answer.arrived;
  const clearing = outbox.clearAll();
  answer.release();
  await clearing;
  assert.equal((await submitted).status, "deferred");
});

test("a store that refuses to forget makes forgetting the device reject", async () => {
  const fake = new Fake({ a: "undecided" });
  fake.down = true;
  class Refusing extends MemoryStore { override clearAll(): Promise<void> { return Promise.reject(new Error("storage refused")); } }
  const { outbox } = make(fake, new Refusing());
  await outbox.submit(workflow("a", "undecided", "toread"));
  await assert.rejects(outbox.clearAll(), /storage refused/);
});

// The store a browser has: IndexedDB where it works, and memory where it does not (private mode, blocked, quota).
const entryOf = (id: string, accountId: string): Entry => ({ kind: "keep", itemId: "x", basketId: "bkt_1", on: true, id, installation: "https://purss.test", accountId, seq: 1, createdAt: "2026-11-01T10:00:00.000Z", attempts: 0, notBefore: 0 });

test("the browser's store counts and clears what both of its stores hold", async () => {
  const main = new MemoryStore();
  const spare = new MemoryStore();
  const both = new FallbackStore(main, spare);
  await main.put(entryOf("one", "acc_1"));
  await spare.put(entryOf("two", "acc_2"));
  assert.equal(await both.count(), 2);
  await both.clearAll();
  assert.equal(await main.count(), 0);
  assert.equal(await spare.count(), 0);
});

test("the browser's store clears the second store even when the first refuses, and then says so", async () => {
  class Refusing extends MemoryStore { override clearAll(): Promise<void> { return Promise.reject(new Error("blocked")); } }
  const main = new Refusing();
  const spare = new MemoryStore();
  await main.put(entryOf("one", "acc_1"));
  await spare.put(entryOf("two", "acc_2"));
  await assert.rejects(new FallbackStore(main, spare).clearAll(), /blocked/);
  assert.equal(await spare.count(), 0);
});

test("the browser's store counts what the second took over when the first cannot be read", async () => {
  class Unreadable extends MemoryStore { override count(): Promise<number> { return Promise.reject(new Error("denied")); } }
  const spare = new MemoryStore();
  await spare.put(entryOf("two", "acc_2"));
  assert.equal(await new FallbackStore(new Unreadable(), spare).count(), 1);
});
