import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInfo } from "@purss/domain";
import { fetchSession } from "./session-fetch.ts";
import type { SessionIo } from "./session-fetch.ts";

const session = (account: string | null) => ({ state: account ? "signed_in" : "signed_out", csrf: `csrf-${account}`, account: account ? { id: account } : null, installation: {} }) as unknown as SessionInfo;

/** What the request did besides asking, in order, and the io that records it. */
function recorder(ask: SessionIo["ask"]) {
  const did: string[] = [];
  const io: SessionIo = { ask, setCsrf: (t) => did.push(`csrf ${t}`), setOutboxAccount: (a) => did.push(`outbox ${a}`), announce: (a) => did.push(`announce ${a}`) };
  return { did, io };
}

test("an answer sets the CSRF token, gives the outbox to whoever is signed in and tells the other tabs; signed out, to no one", async () => {
  const ann = recorder(async () => session("acc_ann"));
  assert.deepEqual(await fetchSession(undefined, ann.io), session("acc_ann"));
  assert.deepEqual(ann.did, ["csrf csrf-acc_ann", "outbox acc_ann", "announce acc_ann"]);
  const out = recorder(async () => session(null));
  await fetchSession(undefined, out.io);
  assert.deepEqual(out.did, ["csrf csrf-null", "outbox null", "announce null"]);
});

test("a request that was cancelled changes nothing: not the CSRF token, the outbox, or what the other tabs are told", async () => {
  const abort = new AbortController();
  let seenSignal: AbortSignal | undefined;
  let answer!: () => void;
  const slow = recorder((signal) => { seenSignal = signal; return new Promise<SessionInfo>((resolve) => { answer = () => resolve(session("acc_ann")); }); });
  const asked = fetchSession(abort.signal, slow.io);
  assert.equal(seenSignal, abort.signal, "the query's own signal goes to the request");
  abort.abort();
  answer();
  await assert.rejects(asked, (err: Error) => err.name === "AbortError");
  assert.deepEqual(slow.did, [], "a late answer, though it arrived, is not acted on");
});
