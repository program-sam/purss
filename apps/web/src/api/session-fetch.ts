import type { SessionInfo } from "@purss/domain";

/** What fetching the session does besides asking: each is a side effect the page's other parts rely on, so none may happen for an answer that was cancelled. */
export type SessionIo = {
  ask: (signal: AbortSignal | undefined) => Promise<SessionInfo>;
  setCsrf: (token: string | null) => void;
  /** Whoever is signed in owns the outbox queue. */
  setOutboxAccount: (account: string | null) => void;
  /** The other tabs of this browser are told who is signed in here. */
  announce: (account: string | null) => void;
};

/**
 * Fetch the session. A request that was cancelled (the query was refetched or removed) changes nothing: not the CSRF token, not the outbox, not what
 * the other tabs are told, so a late answer from before can't undo what a newer one set.
 */
export async function fetchSession(signal: AbortSignal | undefined, io: SessionIo): Promise<SessionInfo> {
  const s = await io.ask(signal);
  if (signal?.aborted) throw new DOMException("The session request was cancelled.", "AbortError");
  io.setCsrf(s.csrf);
  const account = s.state === "signed_in" ? s.account?.id ?? null : null;
  io.setOutboxAccount(account);
  io.announce(account);
  return s;
}
