import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/queries.ts";
import type { ChangeOrigin } from "../lib/session-sync.ts";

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

/** What a tab can do about a change of account, besides its cached answers: the pieces that live outside them. */
export type ChangeEffects = {
  closeDialogs(): void;
  /** The page a link in an email opens lives outside the frame that is started afresh: its token, and the card it loaded, go too. */
  forgetLink(): void;
  /** Ask who is signed in, afresh (a request, so it can fail). */
  askSession(): Promise<unknown>;
  /** Run the router's checks again, once the new session is known. */
  revalidateRouter(): unknown;
};

/**
 * This tab learned that the account changed. Either way what belonged to the old account goes: the cached answers, the open dialogs, the
 * signed-in frame, the token of an email's link and its card. Learned from this tab's own session answer, that is all: the answer is on its way into
 * the cache (it announced itself first), and whatever asked for it, a sign-in, a sign-up with its passkey step, goes on from there and navigates as it
 * means to; asking again would cancel and replace that very request, and revalidating the router would send those flows away. Announced by another
 * tab, the session held here is the old account's: it is removed, so nothing renders from it, asked again, and the router checks once there is an answer.
 */
export function accountChanged(qc: QueryClient, origin: ChangeOrigin, effects: ChangeEffects): void {
  effects.closeDialogs();
  effects.forgetLink();
  dropAccountData(qc);
  if (origin === "local") return;
  qc.removeQueries({ queryKey: keys.session });
  void effects.askSession().catch(() => undefined).then(() => effects.revalidateRouter());
}
