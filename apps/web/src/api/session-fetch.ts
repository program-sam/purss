import type { SessionInfo } from "@purss/domain";
import { sessionConfirmed, sessionEpoch } from "../state/session-epoch.ts";
import { OFFLINE_HEADER } from "../sw/protocol.ts";

/** What fetching the session does besides asking: each is a side effect the page's other parts rely on, so none may happen for an answer that was cancelled. */
export type SessionIo = {
  /** Ask PURSS (or the copy this device saved of its answer); `onHeaders` is told the answer's headers as they arrive. */
  ask: (signal: AbortSignal | undefined, onHeaders: (headers: Headers) => void) => Promise<SessionInfo>;
  setCsrf: (token: string | null) => void;
  /** Whoever is signed in owns the outbox queue. */
  setOutboxAccount: (account: string | null) => void;
  /** The other tabs of this browser are told who is signed in here. */
  announce: (account: string | null) => void;
};

/**
 * Fetch the session. A request that was cancelled (the query was, or the page changed account) changes nothing: not the CSRF token, not the outbox,
 * not what the other tabs are told. An answer from PURSS itself, to a request begun in the epoch that is still current, is marked as one to trust (see
 * `sessionConfirmed`; the query keeps answers as they are, so the mark is on the answer the page ends up holding); a copy of the answer saved on this
 * device (what the service worker serves when PURSS is slow or out of reach) never is.
 */
export async function fetchSession(signal: AbortSignal | undefined, io: SessionIo): Promise<SessionInfo> {
  const startedIn = sessionEpoch.get();
  let saved = false;
  const s = await io.ask(signal, (headers) => { saved = headers.get(OFFLINE_HEADER) !== null; });
  if (signal?.aborted) throw new DOMException("The session request was cancelled.", "AbortError");
  io.setCsrf(s.csrf);
  const account = s.state === "signed_in" ? s.account?.id ?? null : null;
  io.setOutboxAccount(account);
  io.announce(account);
  if (!saved) sessionConfirmed.confirm(s, startedIn);
  return s;
}
