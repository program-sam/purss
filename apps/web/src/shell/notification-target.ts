import type { NotificationDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import type { Place, ListSearch } from "../nav.ts";

/**
 * Where a notification leads, from the bell or from a notification tapped on the phone: its item in its
 * source, the source, or the item on Home when the source is gone. Nothing (null) when it names neither.
 */
export function notificationPlace(t: { itemId: string | null; sourceId: string | null }, hasSource: (id: string) => boolean): { place: Place; search?: ListSearch } | null {
  const src = t.sourceId && hasSource(t.sourceId) ? t.sourceId : null;
  if (t.itemId && src) return { place: { t: "s", id: src }, search: { item: t.itemId } };
  if (src) return { place: { t: "s", id: src } };
  if (t.itemId) return { place: { t: "home" }, search: { item: t.itemId } };
  return null;
}

/** What a click on a notification does: open the card someone sent, an app page, or go to the notification's source (and item). */
export type NotificationAction = { card: string } | { path: string } | { place: Place; search?: ListSearch } | null;

/**
 * What an alert does when it is clicked, and what the bell does with a card: a notification that something was sent opens its card
 * (nothing else of it travels anywhere), one that names an app page opens it (Administration, for a bridged service that stopped working),
 * one that says several sources stopped working opens Home, where "Needs attention" lists them,
 * any other goes to its source, and its item when it names one, while that source is followed.
 */
export function notificationAction(n: Pick<NotificationDTO, "kind" | "cardId" | "itemId" | "sourceId" | "page">, hasSource: (id: string) => boolean): NotificationAction {
  if (n.kind === "sent") return n.cardId ? { card: n.cardId } : null;
  if (n.page) return { path: n.page };
  if (n.kind === "source" && !n.sourceId) return { place: { t: "home" } };
  if (!n.sourceId || !hasSource(n.sourceId)) return null;
  return { place: { t: "s", id: n.sourceId }, ...(n.itemId ? { search: { item: n.itemId } } : {}) };
}

/**
 * The words of an alert (the browser's or the desktop app's). The title of a notification that something was sent names the sender and what it is,
 * and its body is the full title, so they show only where titles in notifications are on; otherwise it says only that something was sent.
 */
export function alertText(n: Pick<NotificationDTO, "kind" | "title" | "body">, previews: boolean): { title: string; body: string | undefined } {
  if (n.kind === "sent" && !previews) return { title: app.send.alert.anonymous, body: undefined };
  return { title: n.title, body: previews ? n.body ?? undefined : undefined };
}

/**
 * Whether a notification is news for an alert (the browser's or the desktop app's): not yet seen, made since the page opened (a second of slack for clocks),
 * and not quiet. A quiet notification only waits in the bell.
 */
export function isAlertable(n: Pick<NotificationDTO, "read" | "quiet" | "createdAt">, openedAt: number): boolean {
  return !n.read && !n.quiet && Date.parse(n.createdAt) >= openedAt - 1000;
}
