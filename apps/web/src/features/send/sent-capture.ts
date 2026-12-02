/*
 * The token of a link in an email lives in the fragment of /app/sent, and it must never be read by anything but this module: not by a
 * script that runs earlier, not by the router, not by an error report or a stored address. So this file has no imports and is all that
 * runs before the app (entry.ts imports only it, takes the token, removes the fragment from the address, and only then loads the app),
 * and it goes on guarding the address after that: a second link opened in the same tab changes only the fragment, and the router would
 * read it on `popstate`, so the same scrubbing listens in the capture phase, ahead of every listener the app adds later. The token is kept
 * in memory only: never in the address, the history entry's state, storage, a query, `next` or an error. A link therefore works in the tab it
 * was opened in, and only for the entry that opened it: a reload, or going Back or Forward (even between two links opened in one tab, which are
 * both /app/sent), finds no token. Leaving the page by a navigation of the app ends it too (the route's `onLeave`), and so does the page being
 * hidden or restored from the browser's back-forward cache, which brings a page back as it was, with no `popstate` and no route change.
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
    /** Forget whatever is held, and tell the page. */
    clear(): void { if (held !== null) { held = null; tell(); } },
    subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

/** The parts of the browser's window this module uses, so it can be tried without one. */
export type CaptureWindow = {
  location: SentLocation;
  history: { state: unknown; replaceState(state: unknown, title: string, url: string): void };
  addEventListener(type: string, listener: (event?: { persisted?: boolean }) => void, capture?: boolean): void;
};

/**
 * Take the token out of the address now, keep taking it whenever only the fragment changes (before any listener the app adds can read it),
 * and then start the app, never before. The history entry's state is left as it was. A `popstate` that brings no link is the tab going Back or
 * Forward, to another entry or to the same route again: the token it held belongs to the entry that opened it, so it is forgotten. (A link opened
 * by changing the fragment fires `popstate` and `hashchange` in one turn; the second finds the fragment already gone and must not undo the first.)
 * `sentPath` is the page's address, such as /app/sent.
 */
export function installCapture(win: CaptureWindow, o: { sentPath: string; holder: ReturnType<typeof createTokenHolder>; start: () => void }): void {
  let fresh = false;
  const take = (): boolean => {
    const found = captureFragment(win.location, (url) => win.history.replaceState(win.history.state, "", url), (path) => path === o.sentPath);
    if (found === null) return false;
    o.holder.take(found);
    fresh = true;
    setTimeout(() => { fresh = false; }, 0);
    return true;
  };
  take();
  // In the capture phase, so they run before the router's own popstate listener, which is added later and reads the address.
  win.addEventListener("popstate", () => { if (!take() && !fresh) o.holder.clear(); }, true);
  win.addEventListener("hashchange", take, true);
  // The back-forward cache keeps a page, its memory and its card, and brings it back untouched: nothing else tells it. Hiding the page ends the link, and so does a
  // restore (a normal load also fires `pageshow`, with `persisted` false, and keeps the link it was just opened with).
  win.addEventListener("pagehide", () => o.holder.clear());
  win.addEventListener("pageshow", (e) => { if (e?.persisted) o.holder.clear(); });
  o.start();
}

/** The one place the token is held, for the page that shows the card. */
export const sentTokens = createTokenHolder();
export const heldSentToken = sentTokens.get;
export const subscribeSentToken = sentTokens.subscribe;
/** Forget whatever is held and tell the page: the account changed under it, or the tab navigated away from the entry that opened the link. */
export const forgetSentToken = sentTokens.clear;
