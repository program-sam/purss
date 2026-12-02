import assert from "node:assert/strict";
import { test } from "node:test";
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
/** A change of account: the session is unconfirmed from now until a live answer to a request begun after it. */
const changeAccount = () => { sessionEpoch.bump(); assert.equal(sessionConfirmed.get(), false); };

test("a copy of the session saved on this device never confirms it, and a live answer after it does", async () => {
  changeAccount();
  const copy = recorder(saved(session("acc_ann")));
  await fetchSession(undefined, copy.io);
  assert.deepEqual(copy.did, ["csrf csrf-acc_ann", "outbox acc_ann", "announce acc_ann"], "it is still what this device shows and keeps its queue under");
  assert.equal(sessionConfirmed.get(), false, "but it is the old account's answer as likely as the new one's: nothing may be authorised by it");
  await fetchSession(undefined, recorder(live(session("acc_ben"))).io);
  assert.equal(sessionConfirmed.get(), true, "PURSS's own answer confirms");
});

test("a live answer to any request begun in this epoch confirms, after one that failed too; one begun before a newer change does not", async () => {
  changeAccount();
  await assert.rejects(fetchSession(undefined, recorder(async () => { throw new Error("offline"); }).io), /offline/);
  assert.equal(sessionConfirmed.get(), false, "a failed request confirms nothing");
  await fetchSession(undefined, recorder(live(session("acc_ann"))).io);
  assert.equal(sessionConfirmed.get(), true, "the next live answer does, whoever asked");

  changeAccount();
  let answer!: (s: SessionInfo) => void;
  const slow = recorder((_signal, onHeaders) => new Promise<SessionInfo>((resolve) => { answer = (s) => { onHeaders(new Headers()); resolve(s); }; }));
  const late = fetchSession(undefined, slow.io);
  changeAccount();
  answer(session("acc_ann"));
  await late;
  assert.equal(sessionConfirmed.get(), false, "an answer to a request begun before the last change is the old account's");
  await fetchSession(undefined, recorder(live(session("acc_ben"))).io);
  assert.equal(sessionConfirmed.get(), true);
});

test("a request that was cancelled changes nothing: not the CSRF token, the outbox, what the other tabs are told, or the session's confirmation", async () => {
  changeAccount();
  const abort = new AbortController();
  let seenSignal: AbortSignal | undefined;
  let answer!: () => void;
  const slow = recorder((signal, onHeaders) => { seenSignal = signal; return new Promise<SessionInfo>((resolve) => { answer = () => { onHeaders(new Headers()); resolve(session("acc_ann")); }; }); });
  const asked = fetchSession(abort.signal, slow.io);
  assert.equal(seenSignal, abort.signal, "the query's own signal goes to the request");
  abort.abort();
  answer();
  await assert.rejects(asked, (err: Error) => err.name === "AbortError");
  assert.deepEqual(slow.did, [], "a late answer, though it arrived, is not acted on");
  assert.equal(sessionConfirmed.get(), false);
});
