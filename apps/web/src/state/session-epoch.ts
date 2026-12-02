import { useSyncExternalStore } from "react";

/*
 * Who the session says is signed in, as far as this page can trust it: a count of the times the account changed under the page, and whether the
 * answer held is known to be current since. No imports of its own, so the request that fetches the session can say so (api/session-fetch.ts).
 */

let epoch = 0;
const listeners = new Set<() => void>();
const tell = () => { for (const fn of listeners) fn(); };

/** Counts the times the account changed under this page. The signed-in frame is keyed by it, so a change remounts it and every dialog, popup and draft in it is gone. */
export const sessionEpoch = {
  get: (): number => epoch,
  bump(): void { epoch++; tell(); },
  subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
};

/** The answers PURSS itself gave, each with the epoch of the request it answered (a WeakMap, so it is bound to that answer and to nothing else). */
const liveAnswers = new WeakMap<object, number>();

/**
 * Whether a session answer is one to trust. Before any change of account, the page's own is. After one, the answer held is kept for display (the page
 * shows it rather than nothing) but trusted for nothing until a live answer from PURSS itself, to a request begun in this epoch, has taken its place:
 * an entry saved by the old account would match the old answer. The mark belongs to the answer, so it can't be seen on the old one while the new one is
 * still on its way into the cache.
 */
export const sessionConfirmed = {
  /** Say that `answer`, to a request begun in epoch `at`, came from PURSS itself (not a copy saved on this device). It counts only if no change of account has happened since. */
  confirm(answer: object, at: number): void { if (at === epoch) liveAnswers.set(answer, at); },
  has(answer: object | null | undefined): boolean { return !!answer && (epoch === 0 || liveAnswers.get(answer) === epoch); },
};

export function useSessionEpoch(): number {
  return useSyncExternalStore(sessionEpoch.subscribe, sessionEpoch.get, sessionEpoch.get);
}
