/*
 * Tabs of one browser share a sign-in but not a page: signing out, or in as someone else, in one tab leaves another showing the
 * previous account's data until something asks again. Each tab says on a BroadcastChannel who it last saw signed in (every time it
 * learns it), and a tab that learns of a different account than the one it knows, from another tab's announcement or from its own session
 * answer, whichever comes first, has been signed out or switched: the app then drops what belongs to the account it showed. The first account a
 * tab learns of is nothing to drop. There is nothing to hear where the browser has no BroadcastChannel (the tab then finds out at its next
 * session check, as it did before).
 */

/** The part of a BroadcastChannel this uses. */
export type SessionPort = { postMessage(data: unknown): void; onmessage: ((e: MessageEvent) => void) | null; close(): void };

/** How a tab learned of a change of account: from its own session answer, or from another tab's announcement. */
export type ChangeOrigin = "local" | "other";

export function createSessionSync(open: () => SessionPort | null) {
  /** undefined: this tab hasn't learned who is signed in yet. */
  let known: string | null | undefined;
  const listeners = new Set<(account: string | null, origin: ChangeOrigin) => void>();
  let port: SessionPort | null | undefined;
  /** Learn who is signed in. A change from an identity this tab knew (nobody is one) runs the listeners, once: the announcement and the tab's own answer then agree. */
  const learned = (account: string | null, origin: ChangeOrigin) => {
    const before = known;
    known = account;
    if (before === undefined || before === account) return;
    for (const fn of listeners) fn(account, origin);
  };
  const channel = (): SessionPort | null => {
    if (port !== undefined) return port;
    port = open();
    if (port) {
      port.onmessage = (e) => {
        const data = e.data;
        if (!data || typeof data !== "object" || !("account" in data)) return;
        const account = (data as { account: unknown }).account;
        if (account !== null && typeof account !== "string") return;
        // A tab that hasn't learned who is signed in has nothing to change: its own first answer comes first.
        if (known !== undefined) learned(account, "other");
      };
    }
    return port;
  };
  return {
    /** This tab learned who is signed in (null: nobody): remember it and tell the other tabs. */
    seen(account: string | null): void {
      learned(account, "local");
      channel()?.postMessage({ account });
    },
    /** The account changed (someone else is signed in, or no one), as `origin` tells. Returns the function that stops listening. */
    onChange(fn: (account: string | null, origin: ChangeOrigin) => void): () => void {
      channel();
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/** This browser's tabs. */
export const sessionSync = createSessionSync(() => (typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("purss-session")));
