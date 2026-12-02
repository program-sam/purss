/*
 * The token of a link in an email lives in the fragment of /app/sent, and it must never be read by anything but this module: not by a
 * script that runs earlier, not by the router, not by an error report or a stored address. So this file has no imports and is all that
 * runs before the app (entry.ts imports only it, takes the token, removes the fragment from the address, and only then loads the app),
 * and it goes on guarding the address after that: a second link opened in the same tab changes only the fragment, and the router would
 * read it on `popstate`, so the same scrubbing listens in the capture phase, ahead of every listener the app adds later. The token is kept
 * in memory, and in the state of the history entry (never the address) so the same tab can reload or go back to the page and show the card
 * again; never in storage, a query, `next` or an error. The entry also says which session saved it (the account's id, or "" for no one
 * signed in), and the page uses the token only for the session that saved it: another account in this tab, or in another tab, finds none.
 */

/** What the server issues: 32 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** The token in an address's fragment, or null when it holds none. */
export function tokenFromHash(hash: string): string | null {
  const t = hash.startsWith("#") ? hash.slice(1) : hash;
  return TOKEN.test(t) ? t : null;
}

/** The names the token, and the session that saved it, go under in a history entry's state. */
const STATE_KEY = "purssSentToken";
const SESSION_KEY = "purssSentSession";

/** A token the page holds, and the session it belongs to: null until the page knows who is signed in and says so. */
export type HeldToken = { token: string; session: string | null };

export const sameHeld = (a: HeldToken | null, b: HeldToken | null): boolean => (a === null || b === null ? a === b : a.token === b.token && a.session === b.session);

/** The token a history entry's state carries, with the session that saved it; null when it carries none (or something that isn't one). */
export function heldInHistory(state: unknown): HeldToken | null {
  if (typeof state !== "object" || state === null) return null;
  const record = state as Record<string, unknown>;
  const token = record[STATE_KEY];
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const session = record[SESSION_KEY];
  return { token, session: typeof session === "string" ? session : null };
}

/** A history entry's state with the token (and the session it belongs to, once known) in it, whatever else the state holds. */
export function stateWithToken(state: unknown, token: string, session: string | null = null): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(typeof state === "object" && state !== null ? state : {}), [STATE_KEY]: token };
  if (session === null) delete next[SESSION_KEY]; else next[SESSION_KEY] = session;
  return next;
}

/** A history entry's state without the token or its session, whatever else the state holds. */
export function stateWithoutToken(state: unknown): unknown {
  if (typeof state !== "object" || state === null) return state;
  const { [STATE_KEY]: _token, [SESSION_KEY]: _session, ...rest } = state as Record<string, unknown>;
  return rest;
}

/** What the page does with the token it holds, given who is signed in (`session`: the account's id, "" for no one, null while that is being asked). */
export function judgeToken(held: HeldToken | null, session: string | null): "none" | "wait" | "refuse" | "use" {
  if (!held) return "none";
  if (session === null) return "wait";
  return held.session !== null && held.session !== session ? "refuse" : "use";
}

export type SentLocation = { pathname: string; search: string; hash: string };

/**
 * Read the token out of the fragment of /sent and remove the whole fragment from the address, whatever it held. Returns the token (null
 * when there was none or this isn't that page).
 */
export function captureFragment(at: SentLocation, replace: (url: string, token: string | null) => void, isSentPath: (pathname: string) => boolean): string | null {
  if (!isSentPath(at.pathname) || !at.hash) return null;
  const token = tokenFromHash(at.hash);
  replace(`${at.pathname}${at.search}`, token);
  return token;
}

/** What holds a token and tells the page when there is a new one, or none. */
export function createTokenHolder() {
  let held: HeldToken | null = null;
  const listeners = new Set<() => void>();
  const tell = () => { for (const fn of listeners) fn(); };
  return {
    take(token: string, session: string | null = null): void { held = { token, session }; tell(); },
    get: (): HeldToken | null => held,
    /** Say which session the token belongs to, if it is still this token. */
    bind(token: string, session: string): void { if (held?.token === token && held.session !== session) { held = { token, session }; tell(); } },
    /** Forget it, but only if it is still this one (a newer link's token stays). */
    drop(token: string | null): void { if (token !== null && held?.token === token) held = null; },
    /** Forget whatever is held, and tell the page. */
    clear(): void { if (held) { held = null; tell(); } },
    subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

/** The parts of the browser's window this module uses, so it can be tried without one. */
export type CaptureWindow = {
  location: SentLocation;
  history: { state: unknown; replaceState(state: unknown, title: string, url: string): void };
  addEventListener(type: string, listener: () => void, capture?: boolean): void;
};

/**
 * Take the token out of the address now, keep taking it whenever only the fragment changes (before any listener the app adds can read it),
 * and then start the app, never before. The token goes into the state of this history entry, so that a reload of the tab, or going back to
 * the entry, finds it there when the address has none. `sentPath` is the page's address, such as /app/sent.
 */
export function installCapture(win: CaptureWindow, o: { sentPath: string; holder: ReturnType<typeof createTokenHolder>; start: () => void }): void {
  const take = () => {
    const found = captureFragment(win.location, (url, token) => {
      win.history.replaceState(token ? stateWithToken(win.history.state, token) : win.history.state, "", url);
    }, (path) => path === o.sentPath);
    if (found) { o.holder.take(found); return; }
    if (win.location.pathname !== o.sentPath) return;
    const kept = heldInHistory(win.history.state);
    if (kept && !sameHeld(o.holder.get(), kept)) o.holder.take(kept.token, kept.session);
  };
  take();
  // In the capture phase, so they run before the router's own popstate listener, which is added later and reads the address.
  win.addEventListener("popstate", take, true);
  win.addEventListener("hashchange", take, true);
  o.start();
}

/** Reads and writes the state of the current history entry, without touching the address. */
export type EntryState = { read(): unknown; write(state: unknown): void };

/**
 * The page knows who is signed in: say so. The token is held for that session, and the entry's state keeps both, put back when something else
 * has replaced the state without them (the router does, when it starts on an entry whose state it doesn't know).
 */
export function bindToken(holder: ReturnType<typeof createTokenHolder>, entry: EntryState, token: string, session: string): void {
  holder.bind(token, session);
  const kept = heldInHistory(entry.read());
  if (!kept || kept.token !== token || kept.session !== session) entry.write(stateWithToken(entry.read(), token, session));
}

/** The account changed: forget the token, in memory and in the current history entry. The page is told. */
export function forgetToken(holder: ReturnType<typeof createTokenHolder>, entry: EntryState): void {
  // The entry first: whoever the holder tells reads the entry when it has nothing in memory.
  if (heldInHistory(entry.read())) entry.write(stateWithoutToken(entry.read()));
  holder.clear();
}

/** The current history entry's state, written without telling the router and without changing the address. */
const here: EntryState | null = typeof window === "undefined" ? null : {
  read: () => window.history.state,
  write: (state) => { History.prototype.replaceState.call(window.history, state, ""); },
};

/** The one place the token is held, for the page that shows the card. */
export const sentTokens = createTokenHolder();
/** The token for the page: the one held in memory, or else the one the history entry carries (a page that starts again keeps its card). */
export const heldSentToken = (): HeldToken | null => sentTokens.get() ?? heldInHistory(here?.read());
export const subscribeSentToken = sentTokens.subscribe;
/** Forget it (after the page has used it, or when the person leaves), unless a newer link has replaced it. */
export const dropSentToken = sentTokens.drop;
export const bindSentToken = (token: string, session: string): void => { if (here) bindToken(sentTokens, here, token, session); };
export const forgetSentToken = (): void => { if (here) forgetToken(sentTokens, here); else sentTokens.clear(); };
