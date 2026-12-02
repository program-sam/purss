import type { QueryClient } from "@tanstack/react-query";
import { keys, sessionQuery } from "../api/queries.ts";
import { sessionEpoch } from "./session-epoch.ts";

/*
 * What a tab does when another tab of the browser signs out or in as someone else (see lib/session-sync.ts and SessionWatcher): nothing of the
 * account it was showing may be rendered again, not while the new answers are on their way and not if they never come.
 */

export { sessionConfirmed, sessionEpoch, useSessionConfirmed, useSessionEpoch } from "./session-epoch.ts";

/**
 * Remove (not merely mark stale) every cached answer except the session, which is asked again, and remount the signed-in frame. Stale data is
 * still shown while it is refetched, and for good if the refetch fails; removed data is not there to be shown.
 */
export function dropAccountData(qc: QueryClient): void {
  qc.removeQueries({ predicate: (q) => q.queryKey[0] !== keys.session[0] });
  sessionEpoch.bump();
}

/**
 * For work that finishes later (an awaited request): `const here = sameSession(); await …; if (!here()) return;`. It is false once the account changed
 * under this page, and then nothing of the old account is announced, shown, or closed over what the new one is doing.
 */
export function sameSession(): () => boolean {
  const at = sessionEpoch.get();
  return () => sessionEpoch.get() === at;
}

/**
 * After a change of account: ask who is signed in, afresh (an answer on its way from before the change is cancelled). The session counts as confirmed
 * when a live answer to a request begun in this epoch arrives (api/session-fetch.ts), this one or any later one; if this one fails, it stays unconfirmed
 * and nothing is authorised by the old answer.
 */
export async function refreshSession(qc: QueryClient, ask: () => Promise<unknown> = () => qc.fetchQuery({ ...sessionQuery, staleTime: 0 })): Promise<void> {
  await qc.cancelQueries({ queryKey: keys.session });
  try { await ask(); } catch { /* unconfirmed until a live answer comes */ }
}
