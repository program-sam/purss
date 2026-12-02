import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/queries.ts";

/*
 * What a tab does when another tab of the browser signs out or in as someone else (see lib/session-sync.ts and SessionWatcher): nothing of the
 * account it was showing may be rendered again, not while the new answers are on their way and not if they never come.
 */

let epoch = 0;
const listeners = new Set<() => void>();

/** Counts the times the account changed under this page. The signed-in frame is keyed by it, so a change remounts it and every dialog, popup and draft in it is gone. */
export const sessionEpoch = {
  get: (): number => epoch,
  bump(): void { epoch++; for (const fn of listeners) fn(); },
  subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
};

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
