import type { QueryClient } from "@tanstack/react-query";
import type { Bootstrap, Preferences } from "@purss/domain";
import { messageOf } from "../api/client.ts";
import { keys } from "../api/queries.ts";

export type PreferencePatch = Partial<Omit<Preferences, "notifications">> & { notifications?: Preferences["notifications"] };

/** What saving preferences needs of the page: the request, a message to show, and a way to ask whether the account is still the one the save began for. */
export type SaveIo = { patch: (change: PreferencePatch) => Promise<Preferences>; toast: (message: string) => void; sameSession: () => boolean };

/**
 * Save preferences on the account. The screen updates immediately and snaps back with a message if the save fails. If the account changed under
 * the page while the request was out (another tab signed in as someone else), the answer is not the new account's to show: it writes none of the
 * displayed settings, rolls nothing back and says nothing.
 */
export async function savePreferences(qc: QueryClient, change: PreferencePatch, io: SaveIo): Promise<void> {
  const before = qc.getQueryData<Bootstrap>(keys.bootstrap);
  if (before) qc.setQueryData<Bootstrap>(keys.bootstrap, { ...before, preferences: { ...before.preferences, ...change } });
  try {
    const saved = await io.patch(change);
    if (!io.sameSession()) return;
    // Take the server's answer only for what was changed here, so a second change made while this one was in flight keeps showing.
    qc.setQueryData<Bootstrap>(keys.bootstrap, (cur) => {
      if (!cur) return cur;
      const merged: Record<string, unknown> = { ...cur.preferences };
      for (const k of Object.keys(change)) merged[k] = (saved as Record<string, unknown>)[k];
      return { ...cur, preferences: merged as Preferences };
    });
  } catch (err) {
    if (!io.sameSession()) return;
    if (before) qc.setQueryData<Bootstrap>(keys.bootstrap, (cur) => (cur ? { ...cur, preferences: before.preferences } : cur));
    io.toast(messageOf(err));
  }
}
