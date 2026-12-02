import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import type { SessionInfo } from "@purss/domain";
import { sessionConfirmed, sessionEpoch } from "../state/session-epoch.ts";
import { OFFLINE_HEADER } from "../sw/protocol.ts";
import { fetchSession } from "./session-fetch.ts";
import type { SessionIo } from "./session-fetch.ts";

const session = (account: string | null) => ({ state: account ? "signed_in" : "signed_out", csrf: `csrf-${account}`, account: account ? { id: account } : null, installation: {} }) as unknown as SessionInfo;

/** What the request did besides asking, in order, and the io that records it. */
function recorder(ask: SessionIo["ask"]) {
  const did: string[] = [];
  const io: SessionIo = { ask, setCsrf: (t) => did.push(`csrf ${t}`), setOutboxAccount: (a) => did.push(`outbox ${a}`), announce: (a) => did.push(`announce ${a}`) };
  return { did, io };
}
const live = (s: SessionInfo): SessionIo["ask"] => async (_signal, onHeaders) => { onHeaders(new Headers()); return s; };
/** The copy this device saved of an answer, which the service worker serves when PURSS is slow or out of reach. */
const saved = (s: SessionInfo): SessionIo["ask"] => async (_signal, onHeaders) => { onHeaders(new Headers({ [OFFLINE_HEADER]: "2026-12-02T10:00:00.000Z" })); return s; };
/** A change of account, and the answer the page held until then (which is nobody's to trust now). */
const changeAccount = (held: SessionInfo) => { sessionEpoch.bump(); assert.equal(sessionConfirmed.has(held), false, "the answer held from before is not trusted"); };

test("a copy of the session saved on this device is never one to trust, and a live answer is", async () => {
  const old = session("acc_ben");
  changeAccount(old);
  const copy = session("acc_ann");
  const recorded = recorder(saved(copy));
  assert.equal(await fetchSession(undefined, recorded.io), copy);
  assert.deepEqual(recorded.did, ["csrf csrf-acc_ann", "outbox acc_ann", "announce acc_ann"], "it is still what this device shows and keeps its queue under");
  assert.equal(sessionConfirmed.has(copy), false, "but it is the old account's answer as likely as the new one's: nothing may be authorised by it");
  const fresh = session("acc_ben");
  await fetchSession(undefined, recorder(live(fresh)).io);
  assert.equal(sessionConfirmed.has(fresh), true, "PURSS's own answer is");
});

test("a live answer to a request begun in this epoch is one to trust, after a failed one too; an answer to a request begun before a newer change is not", async () => {
  const old = session("acc_ben");
  changeAccount(old);
  await assert.rejects(fetchSession(undefined, recorder(async () => { throw new Error("offline"); }).io), /offline/);
  assert.equal(sessionConfirmed.has(old), false, "a failed request confirms nothing");
  const next = session("acc_ann");
  await fetchSession(undefined, recorder(live(next)).io);
  assert.equal(sessionConfirmed.has(next), true, "the next live answer is, whoever asked");

  changeAccount(next);
  let answer!: (s: SessionInfo) => void;
  const lateAnswer = session("acc_ann");
  const slow = recorder((_signal, onHeaders) => new Promise<SessionInfo>((resolve) => { answer = (s) => { onHeaders(new Headers()); resolve(s); }; }));
  const late = fetchSession(undefined, slow.io);
  changeAccount(next);
  answer(lateAnswer);
  await late;
  assert.equal(sessionConfirmed.has(lateAnswer), false, "an answer to a request begun before the last change is the old account's");
  const last = session("acc_ben");
  await fetchSession(undefined, recorder(live(last)).io);
  assert.equal(sessionConfirmed.has(last), true);
});

test("the mark is on the answer the page ends up holding: the answer held before can't be seen as trusted while the new one is on its way into the cache", async () => {
  const qc = new QueryClient();
  const old = session("acc_ben");
  qc.setQueryData(["session"], old);
  sessionEpoch.bump();
  const fresh = session("acc_ann");
  let heldWhenQueryFnReturned: unknown = "not yet";
  await qc.fetchQuery({
    queryKey: ["session"], staleTime: 0, structuralSharing: false,
    queryFn: async () => {
      const s = await fetchSession(undefined, recorder(live(fresh)).io);
      heldWhenQueryFnReturned = qc.getQueryData(["session"]);
      return s;
    },
  });
  assert.equal(heldWhenQueryFnReturned, old, "the answer is not in the cache yet when the request is done");
  assert.equal(sessionConfirmed.has(qc.getQueryData(["session"])), true, "once it is, it is the trusted one");
  assert.equal(sessionConfirmed.has(heldWhenQueryFnReturned as SessionInfo), false, "and what was held before never was, not even at that moment");
});

test("a request that was cancelled changes nothing: not the CSRF token, the outbox, what the other tabs are told, or what is trusted", async () => {
  const old = session("acc_ben");
  changeAccount(old);
  const abort = new AbortController();
  let seenSignal: AbortSignal | undefined;
  let answer!: () => void;
  const lateAnswer = session("acc_ann");
  const slow = recorder((signal, onHeaders) => { seenSignal = signal; return new Promise<SessionInfo>((resolve) => { answer = () => { onHeaders(new Headers()); resolve(lateAnswer); }; }); });
  const asked = fetchSession(abort.signal, slow.io);
  assert.equal(seenSignal, abort.signal, "the query's own signal goes to the request");
  abort.abort();
  answer();
  await assert.rejects(asked, (err: Error) => err.name === "AbortError");
  assert.deepEqual(slow.did, [], "a late answer, though it arrived, is not acted on");
  assert.equal(sessionConfirmed.has(lateAnswer), false);
});
