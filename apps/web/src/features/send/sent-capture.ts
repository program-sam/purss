/*
 * The token of a link in an email lives in the fragment of /app/sent, and it must never be read by anything but this module: not by a
 * script that runs earlier, not by the router, not by an error report or a stored address. So this file has no imports and is all that
 * runs before the app (entry.ts imports only it, takes the token, removes the fragment from the address, and only then loads the app),
 * and it goes on guarding the address after that: a second link opened in the same tab changes only the fragment, and the router would
 * read it on `popstate`, so the same scrubbing listens in the capture phase, ahead of every listener the app adds later. The token is kept
 * in memory, and in the state of the history entry (never the address) so the same tab can reload or go back to the page and show the card
 * again; never in storage, a query, `next` or an error.
 */

/** What the server issues: 32 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** The token in an address's fragment, or null when it holds none. */
export function tokenFromHash(hash: string): string | null {
  const t = hash.startsWith("#") ? hash.slice(1) : hash;
  return TOKEN.test(t) ? t : null;
}

/** The name the token goes under in a history entry's state. */
const STATE_KEY = "purssSentToken";

/** The token a history entry's state carries, or null when it carries none (or something that isn't one). */
export function tokenInHistory(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const kept = (state as Record<string, unknown>)[STATE_KEY];
  return typeof kept === "string" && TOKEN.test(kept) ? kept : null;
}

/** A history entry's state with the token in it, whatever else the state holds. */
export function stateWithToken(state: unknown, token: string): Record<string, unknown> {
  return { ...(typeof state === "object" && state !== null ? state : {}), [STATE_KEY]: token };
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

/** What holds a token and tells the page when there is a new one. */
export function createTokenHolder() {
  let held: string | null = null;
  const listeners = new Set<() => void>();
  return {
    take(token: string): void { held = token; for (const fn of listeners) fn(); },
    get: (): string | null => held,
    /** Forget it, but only if it is still this one (a newer link's token stays). */
    drop(token: string | null): void { if (token !== null && held === token) held = null; },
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
    const kept = tokenInHistory(win.history.state);
    if (kept && o.holder.get() !== kept) o.holder.take(kept);
  };
  take();
  // In the capture phase, so they run before the router's own popstate listener, which is added later and reads the address.
  win.addEventListener("popstate", take, true);
  win.addEventListener("hashchange", take, true);
  o.start();
}

/**
 * Put the token back into this history entry's state when something else has replaced the state without it: the router does, when it starts
 * on an entry whose state it doesn't know (it makes one of its own). The address is not touched, and the router is not told.
 */
export function keepSentToken(token: string): void {
  if (typeof window === "undefined" || tokenInHistory(window.history.state) === token) return;
  History.prototype.replaceState.call(window.history, stateWithToken(window.history.state, token), "");
}

/** The one place the token is held, for the page that shows the card. */
export const sentTokens = createTokenHolder();
/** The token for the page: the one held in memory, or else the one the history entry carries (a page that starts again keeps its card). */
export const heldSentToken = (): string | null => sentTokens.get() ?? tokenInHistory(typeof window === "undefined" ? null : window.history.state);
export const subscribeSentToken = sentTokens.subscribe;
/** Forget it (after the page has used it, or when the person leaves), unless a newer link has replaced it. */
export const dropSentToken = sentTokens.drop;
