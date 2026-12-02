/*
 * The token of a link in an email lives in the fragment of /app/sent, and it must never be read by anything but this module: not by a
 * script that runs earlier, not by the router, not by an error report or a stored address. So this file has no imports and is all that
 * runs before the app (entry.ts imports only it, takes the token, removes the fragment from the address, and only then loads the app),
 * and it goes on guarding the address after that: a second link opened in the same tab changes only the fragment, and the router would
 * read it on `popstate`, so the same scrubbing listens in the capture phase, ahead of every listener the app adds later. The token is kept
 * in memory only: never in the address, the history entry's state, storage, a query, `next` or an error. A link therefore works in the tab it
 * was opened in; a reload, or coming back to the page, finds no token.
 */

/** What the server issues: 32 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** The token in an address's fragment, or null when it holds none. */
export function tokenFromHash(hash: string): string | null {
  const t = hash.startsWith("#") ? hash.slice(1) : hash;
  return TOKEN.test(t) ? t : null;
}

export type SentLocation = { pathname: string; search: string; hash: string };

/**
 * Read the token out of the fragment of /sent and remove the whole fragment from the address, whatever it held. Returns the token (null
 * when there was none or this isn't that page).
 */
export function captureFragment(at: SentLocation, replace: (url: string) => void, isSentPath: (pathname: string) => boolean): string | null {
  if (!isSentPath(at.pathname) || !at.hash) return null;
  const token = tokenFromHash(at.hash);
  replace(`${at.pathname}${at.search}`);
  return token;
}

/** What holds a token and tells the page when there is a new one, or none. */
export function createTokenHolder() {
  let held: string | null = null;
  const listeners = new Set<() => void>();
  const tell = () => { for (const fn of listeners) fn(); };
  return {
    take(token: string): void { held = token; tell(); },
    get: (): string | null => held,
    /** Forget it, but only if it is still this one (a newer link's token stays). */
    drop(token: string | null): void { if (token !== null && held === token) held = null; },
    /** Forget whatever is held, and tell the page. */
    clear(): void { if (held !== null) { held = null; tell(); } },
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
 * and then start the app, never before. The history entry's state is left as it was. `sentPath` is the page's address, such as /app/sent.
 */
export function installCapture(win: CaptureWindow, o: { sentPath: string; holder: ReturnType<typeof createTokenHolder>; start: () => void }): void {
  const take = () => {
    const found = captureFragment(win.location, (url) => win.history.replaceState(win.history.state, "", url), (path) => path === o.sentPath);
    if (found) o.holder.take(found);
  };
  take();
  // In the capture phase, so they run before the router's own popstate listener, which is added later and reads the address.
  win.addEventListener("popstate", take, true);
  win.addEventListener("hashchange", take, true);
  o.start();
}

/** The one place the token is held, for the page that shows the card. */
export const sentTokens = createTokenHolder();
export const heldSentToken = sentTokens.get;
export const subscribeSentToken = sentTokens.subscribe;
/** Forget it (after the page has used it, or when the person leaves), unless a newer link has replaced it. */
export const dropSentToken = sentTokens.drop;
/** Forget whatever is held and tell the page: the account changed under it. */
export const forgetSentToken = sentTokens.clear;
