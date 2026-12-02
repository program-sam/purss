import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { keys, sessionQuery } from "../api/queries.ts";

/*
 * What a tab does when another tab of the browser signs out or in as someone else (see lib/session-sync.ts and SessionWatcher): nothing of the
 * account it was showing may be rendered again, not while the new answers are on their way and not if they never come.
 */

let epoch = 0;
/** The epoch the session this page holds was last confirmed by the server in. A change of account makes it differ until the new answer comes. */
let confirmedIn = 0;
const listeners = new Set<() => void>();
const tell = () => { for (const fn of listeners) fn(); };

/** Counts the times the account changed under this page. The signed-in frame is keyed by it, so a change remounts it and every dialog, popup and draft in it is gone. */
export const sessionEpoch = {
  get: (): number => epoch,
  bump(): void { epoch++; tell(); },
  subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
};

/**
 * Whether the session answer this page holds is known to be current: false from a change of account until the server has answered afresh. The old
 * answer is kept meanwhile (the page shows it rather than nothing), but nothing may be authorised by it: an entry saved by the old account would
 * match it.
 */
export const sessionConfirmed = {
  get: (): boolean => confirmedIn === epoch,
  /** Say the answer is current, if no other change of account has happened since `at`. */
  confirm(at: number): void { if (at === epoch && confirmedIn !== at) { confirmedIn = at; tell(); } },
};

export function useSessionConfirmed(): boolean {
  return useSyncExternalStore(sessionEpoch.subscribe, sessionConfirmed.get, sessionConfirmed.get);
}

export function useSessionEpoch(): number {
  return useSyncExternalStore(sessionEpoch.subscribe, sessionEpoch.get, sessionEpoch.get);
}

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
  const at = epoch;
  return () => epoch === at;
}

/**
 * After a change of account: ask who is signed in, afresh (an answer on its way from before the change is cancelled), and call the session confirmed
 * only when that answer comes. If it doesn't, the session stays unconfirmed and nothing is authorised by the old one.
 */
export async function refreshSession(qc: QueryClient, ask: () => Promise<unknown> = () => qc.fetchQuery({ ...sessionQuery, staleTime: 0 })): Promise<void> {
  const at = epoch;
  await qc.cancelQueries({ queryKey: keys.session });
  try { await ask(); sessionConfirmed.confirm(at); } catch { /* unconfirmed */ }
}
