import type { NotificationDTO } from "@purss/domain";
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

/** What a click on a notification does: open the card someone sent, or go to the notification's source (and item). */
export type NotificationAction = { card: string } | { place: Place; search?: ListSearch } | null;

/**
 * What an alert does when it is clicked, and what the bell does with a card: a notification that something was sent opens its card
 * (nothing else of it travels anywhere), any other goes to its source, and its item when it names one, while that source is followed.
 */
export function notificationAction(n: Pick<NotificationDTO, "kind" | "cardId" | "itemId" | "sourceId">, hasSource: (id: string) => boolean): NotificationAction {
  if (n.kind === "sent") return n.cardId ? { card: n.cardId } : null;
  if (!n.sourceId || !hasSource(n.sourceId)) return null;
  return { place: { t: "s", id: n.sourceId }, ...(n.itemId ? { search: { item: n.itemId } } : {}) };
}
