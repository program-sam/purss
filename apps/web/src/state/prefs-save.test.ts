import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import type { Bootstrap, Preferences } from "@purss/domain";
import { ApiError } from "../api/client.ts";
import { keys } from "../api/queries.ts";
import { savePreferences } from "./prefs-save.ts";
import { dropAccountData, sameSession } from "./session-change.ts";

const prefs = (over: Record<string, unknown> = {}) => ({ theme: "light", rememberAddresses: true, ...over }) as unknown as Preferences;
const account = (name: string, over: Record<string, unknown> = {}) => ({ who: name, preferences: prefs(over) }) as unknown as Bootstrap;
const shown = (qc: QueryClient) => (qc.getQueryData<Bootstrap>(keys.bootstrap) as unknown as { who: string; preferences: Record<string, unknown> });

/** A request that answers when the test says so, and the messages the page showed. */
function slow() {
  const toasts: string[] = [];
  let finish!: (saved: Preferences) => void;
  let fail!: (err: unknown) => void;
  const answer = new Promise<Preferences>((resolve, reject) => { finish = resolve; fail = reject; });
  return { toasts, finish, fail, io: (here: () => boolean) => ({ patch: () => answer, toast: (m: string) => { toasts.push(m); }, sameSession: here }) };
}

test("a save shows at once, takes the server's answer for what it changed, and snaps back with a message when it fails", async () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.bootstrap, account("ann"));
  const ok = slow();
  const saving = savePreferences(qc, { rememberAddresses: false }, ok.io(sameSession()));
  assert.equal(shown(qc).preferences.rememberAddresses, false, "the screen updates before the answer");
  ok.finish(prefs({ rememberAddresses: false, theme: "dark" }));
  await saving;
  assert.deepEqual([shown(qc).preferences.rememberAddresses, shown(qc).preferences.theme], [false, "light"], "only what was changed is taken from the answer");

  const bad = slow();
  const failing = savePreferences(qc, { rememberAddresses: true }, bad.io(sameSession()));
  assert.equal(shown(qc).preferences.rememberAddresses, true);
  bad.fail(new ApiError(500, "boom", "Couldn't save that."));
  await failing;
  assert.equal(shown(qc).preferences.rememberAddresses, false, "it snaps back");
  assert.deepEqual(bad.toasts, ["Couldn't save that."], "with the reason");
});

test("a save that answers after another tab signed in as someone else writes none of the new account's settings and says nothing", async () => {
  for (const outcome of ["answers", "fails"] as const) {
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, account("ann", { rememberAddresses: true }));
    const request = slow();
    const saving = savePreferences(qc, { rememberAddresses: false }, request.io(sameSession()));
    // Another tab signs in as Ben: Ann's answers are removed and Ben's are fetched.
    dropAccountData(qc);
    qc.setQueryData(keys.bootstrap, account("ben", { rememberAddresses: true, theme: "dark" }));
    if (outcome === "answers") request.finish(prefs({ rememberAddresses: false }));
    else request.fail(new ApiError(500, "boom", "Couldn't save that."));
    await saving;
    assert.deepEqual(shown(qc), { who: "ben", preferences: prefs({ rememberAddresses: true, theme: "dark" }) }, `${outcome}: Ben's settings are as they were fetched, not Ann's change or her rollback`);
    assert.deepEqual(request.toasts, [], `${outcome}: and no message about Ann's save is shown on Ben's page`);
  }
});
