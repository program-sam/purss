import { app } from "@purss/translations/app";
import type { CollectionDTO, Preferences, SourceDTO } from "@purss/domain";
import type { OTHER_BOX_ID as DomainOtherBoxId } from "@purss/domain";

/** The id Home's "Other sources" box has in the order list; the same value as in the shared contract. */
export const OTHER_BOX_ID: typeof DomainOtherBoxId = "other";

/** The scope of the items a Home box lists. */
export const boxScope = (c: Pick<CollectionDTO, "id">): string => (c.id === OTHER_BOX_ID ? "loose" : `collection:${c.id}`);
export const isOtherBox = (c: Pick<CollectionDTO, "id">): boolean => c.id === OTHER_BOX_ID;

/** Sources that are in no collection, shaped like a collection so a Home box can show them. */
export function otherSourcesBox(loose: readonly SourceDTO[]): CollectionDTO {
  return {
    id: OTHER_BOX_ID, name: app.words.otherSources, emoji: null, mode: "sources", view: "list", position: Number.MAX_SAFE_INTEGER, showOnHome: true,
    sourceIds: loose.map((s) => s.id), query: null,
    newCount: loose.reduce((n, s) => n + s.newCount, 0), itemCount: loose.reduce((n, s) => n + s.itemCount, 0),
    aiFiltered: false, basicFiltered: false,
  };
}

/**
 * The boxes Home shows, in order: the collections chosen for Home in Customise's order, with "Other sources" among
 * them where Customise put it (last until moved), unless it is switched off or there are no such sources.
 */
export function homeBoxes(shown: readonly CollectionDTO[], loose: readonly SourceDTO[], prefs: Pick<Preferences, "homeOther" | "homeCollectionIds">): CollectionDTO[] {
  if (!loose.length || !prefs.homeOther) return [...shown];
  const rank = new Map(prefs.homeCollectionIds.map((id, i) => [id, i] as const));
  const at = rank.get(OTHER_BOX_ID);
  const other = otherSourcesBox(loose);
  if (at === undefined) return [...shown, other];
  const before = shown.filter((c) => (rank.get(c.id) ?? Infinity) < at).length;
  return [...shown.slice(0, before), other, ...shown.slice(before)];
}

/** Items a Home box asks for beyond the ones it shows: some may already be shown by an earlier box. */
export const DEDUPE_SLACK = 12;

/**
 * An item shows in one Home box only, the first that has it. These are the lists of Home's boxes in the order they are shown,
 * with how many rows each shows (none for a collapsed box). Each list loses the items an earlier box shows, keeps its first
 * `limits[i]`, and only those count as shown: an item a box fetched but has no row for is left to a later box.
 */
export function distribute<T extends { id: string }>(lists: readonly (readonly T[])[], limits: readonly number[]): T[][] {
  const taken = new Set<string>();
  return lists.map((list, i) => {
    const shown = list.filter((it) => !taken.has(it.id)).slice(0, limits[i] ?? 0);
    for (const it of shown) taken.add(it.id);
    return shown;
  });
}

/**
 * How many more items each Home box holds than Home shows, from `distribute`'s input and output: the box's total (its list's
 * `total`, null when not known) less the fetched items of it that this box or an earlier one shows. With no total, null when
 * there are more (fetched beyond the rows, or `hasNext` says the list goes on) and 0 when not.
 */
export function moreInBoxes<T extends { id: string }>(lists: readonly (readonly T[])[], shown: readonly (readonly T[])[], totals: readonly (number | null)[], hasNext: readonly boolean[]): (number | null)[] {
  const seen = new Set<string>();
  return lists.map((list, i) => {
    for (const it of shown[i] ?? []) seen.add(it.id);
    const total = totals[i] ?? null;
    if (total !== null) return Math.max(0, total - list.filter((it) => seen.has(it.id)).length);
    return list.some((it) => !seen.has(it.id)) || hasNext[i] ? null : 0;
  });
}
