import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/queries.ts";
import type { SessionInfo } from "@purss/domain";
import { accountChanged, dropAccountData, sameSession, sessionEpoch } from "./session-change.ts";

test("when the account changes in another tab every cached answer of the old account is removed, the bell and the administration's Send data included, and only the session is kept to ask again", () => {
  const qc = new QueryClient();
  const bell = [{ id: "ntf_1", kind: "sent", title: "Someone sent you something", body: "Ann sent you “Tidal flats”" }];
  qc.setQueryData(keys.notifications, bell);
  qc.setQueryData(keys.bootstrap, { sources: [] });
  qc.setQueryData(["send", "acc_1", "status"], { available: true });
  qc.setQueryData(["feature", "admin", "send-reports", "acc_1", "open"], [{ id: "srp_1" }]);
  qc.setQueryData(keys.item("itm_1"), { title: "Private" });
  qc.setQueryData(keys.session, { state: "signed_in" });
  const epoch = sessionEpoch.get();
  dropAccountData(qc);
  for (const key of [keys.notifications, keys.bootstrap, ["send", "acc_1", "status"], ["feature", "admin", "send-reports", "acc_1", "open"], keys.item("itm_1")]) {
    assert.equal(qc.getQueryData(key), undefined, `${key.join("/")} is gone, not merely stale`);
    assert.equal(qc.getQueryState(key), undefined, "and it is not in the cache to be shown while it is asked for again");
  }
  assert.deepEqual(qc.getQueryData(keys.session), { state: "signed_in" }, "the session stays, to be asked for again");
  assert.equal(sessionEpoch.get(), epoch + 1, "the signed-in frame, and every dialog and popup in it, starts afresh");
});

test("the signed-in frame is told once per change, and a frame that has gone is not told", () => {
  let told = 0;
  const stop = sessionEpoch.subscribe(() => { told++; });
  sessionEpoch.bump();
  assert.equal(told, 1);
  stop();
  sessionEpoch.bump();
  assert.equal(told, 1);
});

test("work that finishes later can tell that the account changed under it, and each piece of work is judged from when it began", () => {
  const first = sameSession();
  assert.equal(first(), true);
  sessionEpoch.bump();
  assert.equal(first(), false, "a request that began before the change is not the new account's to announce, toast or close over");
  const second = sameSession();
  assert.equal(second(), true, "work that began after it is");
  assert.equal(first(), false, "and stays false");
});

const signedIn = (account: string) => ({ state: "signed_in", csrf: "c", account: { id: account }, installation: {} }) as unknown as SessionInfo;
const signedOut = { state: "signed_out", csrf: null, account: null, installation: {} } as unknown as SessionInfo;

function effects(over: Partial<Parameters<typeof accountChanged>[2]> = {}) {
  const log: string[] = [];
  const fx = { closeDialogs: () => log.push("dialogs"), forgetLink: () => log.push("link"), askSession: async () => { log.push("ask"); }, revalidateRouter: () => { log.push("router"); }, ...over };
  return { log, fx };
}

test("a change learned from this tab's own session answer resets the other account's things and nothing else: the request that announced it commits, once, and the router is left alone", async () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.bootstrap, { sources: ["Ann's"] });
  const epoch = sessionEpoch.get();
  const { log, fx } = effects();
  let requests = 0;
  // A sign-in: the session request announces the new account before its answer is committed, and the caller awaits it.
  const answer = await qc.fetchQuery({
    queryKey: keys.session, staleTime: 0,
    queryFn: async () => {
      if (++requests > 1) throw new Error("a second session request");
      accountChanged(qc, "local", fx);
      return signedIn("acc_ben");
    },
  });
  assert.deepEqual(answer, signedIn("acc_ben"), "the sign-in's own request is not cancelled or replaced: its caller gets the answer");
  assert.equal(requests, 1, "and no other session request is made (one that fails can't fail the sign-in)");
  assert.deepEqual(qc.getQueryData(keys.session), signedIn("acc_ben"), "the answer is what is held");
  assert.deepEqual(log, ["dialogs", "link"], "dialogs closed and the email link forgotten; no asking again, no router");
  assert.equal(qc.getQueryData(keys.bootstrap), undefined, "the other account's answers are gone");
  assert.equal(sessionEpoch.get(), epoch + 1, "and the frame starts afresh");
});

test("a failing second session request does not fail a sign-in that learns a change of account", async () => {
  const qc = new QueryClient();
  const { fx } = effects({ askSession: async () => { throw new Error("offline"); } });
  const signIn = qc.fetchQuery({ queryKey: keys.session, staleTime: 0, queryFn: async () => { accountChanged(qc, "local", fx); return signedIn("acc_ann"); } });
  await assert.doesNotReject(signIn);
});

test("a change another tab announced removes the session held (nothing renders from the old account's), asks again once, and lets the router check after the answer, whether or not it comes", async () => {
  for (const outcome of ["answers", "fails"] as const) {
    const qc = new QueryClient();
    qc.setQueryData(keys.session, signedIn("acc_ann"));
    qc.setQueryData(keys.bootstrap, { sources: ["Ann's"] });
    let answer!: () => void;
    let asked = 0;
    const { log, fx } = effects({
      askSession: () => { asked++; log.push("ask"); return new Promise<void>((resolve, reject) => { answer = () => (outcome === "answers" ? resolve() : reject(new Error("offline"))); }); },
    });
    accountChanged(qc, "other", fx);
    assert.equal(qc.getQueryData(keys.session), undefined, `${outcome}: the old account's session is not held while the new one is asked for`);
    assert.equal(qc.getQueryData(keys.bootstrap), undefined);
    assert.deepEqual(log, ["dialogs", "link", "ask"]);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(log, ["dialogs", "link", "ask", "router"], `${outcome}: the router checks once, after`);
    assert.equal(asked, 1);
  }
});
