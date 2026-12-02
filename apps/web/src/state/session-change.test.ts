import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/queries.ts";
import type { SessionInfo } from "@purss/domain";
import { fetchSession } from "../api/session-fetch.ts";
import { dropAccountData, refreshSession, sameSession, sessionConfirmed, sessionEpoch } from "./session-change.ts";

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

test("after a change of account the session answer held is not trusted until PURSS has answered afresh; the refresh asks again, and its own failure leaves it unconfirmed until a later live answer", async () => {
  const qc = new QueryClient();
  const held = { state: "signed_in", account: { id: "acc_ann" } };
  qc.setQueryData(keys.session, held);
  const live = (account: string) => fetchSession(undefined, {
    ask: async (_signal, onHeaders) => { onHeaders(new Headers()); return { state: "signed_in", csrf: "c", account: { id: account }, installation: {} } as unknown as SessionInfo; },
    setCsrf: () => undefined, setOutboxAccount: () => undefined, announce: () => undefined,
  });
  sessionConfirmed.confirm(sessionEpoch.get());
  assert.equal(sessionConfirmed.get(), true, "a session fetched in this epoch is current");

  dropAccountData(qc);
  assert.equal(sessionConfirmed.get(), false, "at once, synchronously, before anything is asked");
  assert.deepEqual(qc.getQueryData(keys.session), held, "though the old answer is still what the page holds");
  let answer!: () => void;
  const refreshing = refreshSession(qc, () => new Promise<unknown>((resolve) => { answer = () => resolve(live("acc_ben")); }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sessionConfirmed.get(), false, "while the server hasn't answered, still no");
  answer();
  await refreshing;
  assert.equal(sessionConfirmed.get(), true, "its live answer confirms the session");

  dropAccountData(qc);
  await refreshSession(qc, () => Promise.reject(new Error("offline")));
  assert.equal(sessionConfirmed.get(), false, "a refresh that fails confirms nothing");
  await live("acc_ben");
  assert.equal(sessionConfirmed.get(), true, "the next live answer to a request begun in this epoch does, whoever asked (a new link then previews with no reload)");
});
