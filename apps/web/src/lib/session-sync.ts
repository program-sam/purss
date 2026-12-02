/*
 * Tabs of one browser share a sign-in but not a page: signing out, or in as someone else, in one tab leaves another showing the
 * previous account's data until something asks again. Each tab says on a BroadcastChannel who it last saw signed in (every time it
 * learns it), and a tab that hears a different account than the one it knows has been signed out or switched: the app then drops what
 * belongs to the account it showed. There is nothing to hear where the browser has no BroadcastChannel (the tab then finds out at its next
 * session check, as it did before).
 */

/** The part of a BroadcastChannel this uses. */
export type SessionPort = { postMessage(data: unknown): void; onmessage: ((e: MessageEvent) => void) | null; close(): void };

export function createSessionSync(open: () => SessionPort | null) {
  /** undefined: this tab hasn't learned who is signed in yet. */
  let known: string | null | undefined;
  const listeners = new Set<(account: string | null) => void>();
  let port: SessionPort | null | undefined;
  const channel = (): SessionPort | null => {
    if (port !== undefined) return port;
    port = open();
    if (port) {
      port.onmessage = (e) => {
        const data = e.data;
        if (!data || typeof data !== "object" || !("account" in data)) return;
        const account = (data as { account: unknown }).account;
        if (account !== null && typeof account !== "string") return;
        if (known === undefined || account === known) return;
        for (const fn of listeners) fn(account);
      };
    }
    return port;
  };
  return {
    /** This tab learned who is signed in (null: nobody): remember it and tell the other tabs. */
    seen(account: string | null): void {
      known = account;
      channel()?.postMessage({ account });
    },
    /** Another tab is signed in as someone else, or out. Returns the function that stops listening. */
    onChange(fn: (account: string | null) => void): () => void {
      channel();
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/** This browser's tabs. */
export const sessionSync = createSessionSync(() => (typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("purss-session")));
