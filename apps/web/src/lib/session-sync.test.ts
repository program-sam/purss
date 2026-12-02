import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionSync } from "./session-sync.ts";
import type { SessionPort } from "./session-sync.ts";

/** Tabs of one browser: what one posts the others receive, never itself, like a BroadcastChannel. */
function bus() {
  const ports: FakePort[] = [];
  class FakePort implements SessionPort {
    onmessage: ((e: MessageEvent) => void) | null = null;
    constructor() { ports.push(this); }
    postMessage(data: unknown) { for (const p of ports) if (p !== this) p.onmessage?.({ data } as MessageEvent); }
    close() { ports.splice(ports.indexOf(this), 1); }
  }
  return { tab: () => createSessionSync(() => new FakePort()), raw: (data: unknown) => { for (const p of ports) p.onmessage?.({ data } as MessageEvent); } };
}

test("a tab hears when another tab is signed in as someone else, or signed out", () => {
  const b = bus();
  const a = b.tab(), other = b.tab();
  const heard: (string | null)[] = [];
  a.onChange((account) => heard.push(account));
  a.seen("ann");
  other.seen("ann");
  assert.deepEqual(heard, [], "the same account: nothing changed");
  other.seen("ben");
  assert.deepEqual(heard, ["ben"], "another account is signed in");
  other.seen(null);
  assert.deepEqual(heard, ["ben", null], "signed out");
});

test("a tab that has not seen who is signed in yet has nothing to change, and a tab never hears itself", () => {
  const b = bus();
  const a = b.tab(), other = b.tab();
  const heard: (string | null)[] = [];
  a.onChange((account) => heard.push(account));
  other.seen("ben");
  assert.deepEqual(heard, [], "no account known here yet");
  a.seen("ann");
  assert.deepEqual(heard, [], "its own announcement is not an event");
});

test("hearing a change and asking again who is signed in does not start a conversation", () => {
  const b = bus();
  const a = b.tab(), other = b.tab();
  const log: string[] = [];
  a.onChange((account) => { log.push(`a:${account}`); a.seen(account); });
  other.onChange((account) => { log.push(`other:${account}`); other.seen(account); });
  a.seen("ann");
  other.seen("ann");
  other.seen("ben");
  assert.deepEqual(log, ["a:ben"], "a asks again, finds ben, tells other, which already knows");
});

test("messages that are not an account are ignored, and a listener that is removed hears nothing", () => {
  const b = bus();
  const a = b.tab();
  a.seen("ann");
  const heard: unknown[] = [];
  const stop = a.onChange((account) => heard.push(account));
  for (const junk of [null, 5, "ben", {}, { account: 7 }, { account: { id: "x" } }]) b.raw(junk);
  assert.deepEqual(heard, []);
  b.raw({ account: "ben" });
  assert.deepEqual(heard, ["ben"]);
  stop();
  b.raw({ account: null });
  assert.deepEqual(heard, ["ben"]);
});

test("where the browser has no channel nothing happens and nothing fails", () => {
  const none = createSessionSync(() => null);
  none.seen("ann");
  none.onChange(() => assert.fail("nothing to hear"))();
});
