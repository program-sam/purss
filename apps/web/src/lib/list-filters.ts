import { app } from "@purss/translations/app";
import type { MenuEntry } from "@purss/ui";
import type { ListParams } from "../api/queries.ts";
import type { ViewMode } from "@purss/domain";
import { FILTER_LABELS, TO_READ_TITLE } from "./constants.ts";
import type { ListFilter } from "./constants.ts";
import type { ListSearch, Place } from "../nav.ts";
import type { ListState } from "../pages/list-state.ts";

/** Item types a list can be limited to. */
export type ItemTypeFilter = "articles" | "videos" | "podcasts";

/** The parts of a list request that come from the page's address besides its scope, filter and sort. */
export function listFilters(ls: ListState): Pick<ListParams, "source" | "without" | "type" | "length" | "capture"> {
  return {
    ...(ls.source ? { source: ls.source } : {}),
    ...(ls.without ? { without: ls.without } : {}),
    ...(ls.types.length ? { type: ls.types.join(",") } : {}),
    ...(ls.length ? { length: ls.length } : {}),
    ...(ls.captureFailed ? { capture: "failed" as const } : {}),
  };
}

/**
 * A collection opens on its new items while it has any, and on everything but ignored once it has none.
 * The board keeps every item, since its columns are the workflow; a basket shows everything kept in it,
 * since ignoring is for what arrives, not for what was saved; other pages show everything but ignored.
 */
export function defaultFilterFor(place: Place | null, view: ViewMode, newCount: number): ListFilter {
  if (place?.t === "b") return "all_with_ignored";
  return place?.t === "c" && view !== "board" && newCount > 0 ? "new" : "all";
}

/** The queue holds only what is put aside or started, so only these filters can show anything on its page. */
const QUEUE_FILTERS: readonly ListFilter[] = ["all", "new", "toread", "inprogress"];

/**
 * The filter a page uses for the one its address names: a basket has no Ignored filter, and its All keeps ignored items too; the
 * queue has only the filters that can show something, and an address naming another one opens on the page's own.
 */
export function filterFor(place: Place | null, named: ListFilter | undefined, fallback: ListFilter): ListFilter {
  if (place?.t === "b" && (named === "all" || named === "ignored")) return "all_with_ignored";
  if (place?.t === "r") return named && QUEUE_FILTERS.includes(named) ? named : fallback;
  return named ?? fallback;
}

/** The filters a page's menu offers: a basket's All already includes ignored items, so it has no Ignored choice. */
export function filterChoices(place: Place | null): ListFilter[] {
  if (place?.t === "r") return [...QUEUE_FILTERS];
  return place?.t === "b" ? ["all_with_ignored", "new", "undecided", "toread", "inprogress", "finished"] : ["all", "new", "undecided", "toread", "inprogress", "finished", "ignored"];
}

/** A filter's name on this page: a basket calls its everything filter All. */
export function filterLabel(place: Place | null, f: ListFilter): string {
  return place?.t === "b" && f === "all_with_ignored" ? FILTER_LABELS.all : FILTER_LABELS[f];
}

/** The address value for a chosen filter: left out when it is the page's default. */
export function filterParam(ls: Pick<ListState, "defaultFilter">, f: ListFilter): ListFilter | undefined {
  return f === ls.defaultFilter ? undefined : f;
}

/** Whether the list is narrowed by anything beyond its workflow filter: a source, a type, a length. */
export function isNarrowed(ls: ListState): boolean {
  return !!(ls.source || ls.without || ls.types.length || ls.length || ls.captureFailed);
}

const TYPE_LABELS: Record<ItemTypeFilter, string> = app.lib.listFilters.types;
const TYPE_ORDER: readonly ItemTypeFilter[] = ["articles", "videos", "podcasts"];
const LENGTH_LABELS = app.lib.listFilters.lengths;

/**
 * The filter menu's Type and Length choices. Items whose length is not known are in neither Short nor Long. The reading list
 * picks its type with the tabs under its title, so its menu has only Length.
 */
export function typeLengthEntries(ls: ListState, patch: (p: Pick<ListSearch, "type" | "length">) => void, withTypes = true): MenuEntry[] {
  const toggle = (t: ItemTypeFilter) => {
    const next = TYPE_ORDER.filter((x) => (x === t ? !ls.types.includes(t) : ls.types.includes(x)));
    patch({ type: next.length ? next.join(",") : undefined });
  };
  return [
    ...(withTypes ? [
      { type: "separator" as const },
      { type: "heading" as const, label: app.words.type },
      ...TYPE_ORDER.map<MenuEntry>((t) => ({ type: "check", label: TYPE_LABELS[t], on: ls.types.includes(t), onSelect: () => toggle(t) })),
    ] : []),
    { type: "separator" },
    { type: "heading", label: app.words.length },
    { type: "radio", label: app.lib.listFilters.anyLength, on: !ls.length, onSelect: () => patch({ length: undefined }) },
    { type: "radio", label: LENGTH_LABELS.short, on: ls.length === "short", onSelect: () => patch({ length: "short" }) },
    { type: "radio", label: LENGTH_LABELS.long, on: ls.length === "long", onSelect: () => patch({ length: "long" }) },
  ];
}

/** What the type and length choices add to the filter button, for example "Videos, Short"; empty when none is chosen. */
export function typeLengthSummary(ls: ListState, withTypes = true): string {
  const parts = [withTypes ? ls.types.map((t) => TYPE_LABELS[t]).join(", ") : "", ls.length ? app.lib.listFilters.lengthsBrief[ls.length] : ""].filter(Boolean);
  return parts.join(", ");
}

/** The known item types a value names, in one fixed order. */
export function typesIn(value: unknown): ItemTypeFilter[] {
  const given = typeof value === "string" ? value.split(",") : [];
  return TYPE_ORDER.filter((t) => given.includes(t));
}

/** The item types an address names, in one fixed order so a bookmarked address means one list; undefined when it names none. */
export function typesParam(value: unknown): string | undefined {
  const kept = typesIn(value);
  return kept.length ? kept.join(",") : undefined;
}

/** The item types the reading list's tabs offer, each on its own; All is none of them. */
export const QUEUE_TABS: readonly ItemTypeFilter[] = TYPE_ORDER;

/**
 * The reading list's title for the item types it shows: To read for articles, To watch for videos, To listen for podcasts,
 * "To read and watch" for two of them, and To read, watch and listen for all or none.
 */
export function queueTitle(types: readonly ItemTypeFilter[]): string {
  const key = TYPE_ORDER.filter((t) => types.includes(t)).join(",");
  return app.lib.constants.queueTitles[key] ?? TO_READ_TITLE;
}
