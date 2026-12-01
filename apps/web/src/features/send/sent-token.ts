import { withinApp } from "../../app-base.ts";
import { captureFragment } from "./send-model.ts";

/*
 * The token of a link in an email lives here, in memory, for as long as the page is open: never in storage, the address, a query or
 * an error. `captureSentToken` runs first thing in main.tsx, before the router reads the address, so nothing else sees the fragment, and
 * again when only the fragment changes (a second link opened in the same tab doesn't load the page again).
 */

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

const holder = createTokenHolder();

/** Take the token out of the address if this is /app/sent, and keep taking it when the fragment changes. */
export function captureSentToken(): void {
  const take = () => {
    const found = captureFragment(window.location, (url) => window.history.replaceState(window.history.state, "", url), (path) => withinApp(path) === "/sent");
    if (found) holder.take(found);
  };
  take();
  window.addEventListener("hashchange", take);
}

/** The token this page was opened with; null after a reload or when there was none. */
export const heldSentToken = holder.get;
export const subscribeSentToken = holder.subscribe;
/** Forget it (after the page has used it, or when the person leaves), unless a newer link has replaced it. */
export const dropSentToken = holder.drop;
