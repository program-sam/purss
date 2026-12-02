import { useSyncExternalStore } from "react";

/*
 * Who the session says is signed in, as far as this page can trust it: a count of the times the account changed under the page, and whether the
 * answer held is known to be current since. No imports of its own, so the request that fetches the session can say so (api/session-fetch.ts).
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
 * Whether the session answer this page holds is known to be current: false from a change of account until PURSS itself (not a copy saved on this
 * device) has answered afresh. The old answer is kept meanwhile (the page shows it rather than nothing), but nothing may be authorised by it: an
 * entry saved by the old account would match it.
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
