import test from "node:test";
import assert from "node:assert/strict";
import type { MenuEntry } from "@purss/ui";
import { app } from "@purss/translations/app";
import { defaultFilterFor, filterChoices, filterFor, filterLabel, filterParam, isNarrowed, listFilters, queueTitle, typeLengthEntries, typeLengthSummary, typesIn, typesParam } from "./list-filters.ts";
import type { ListState } from "../pages/list-state.ts";

const l = app.lib.listFilters;
const c = app.lib.constants;

const state = (over: Partial<ListState> = {}): ListState => ({
  scope: "all", view: "list", modes: ["list"], filter: "all", defaultFilter: "all", sort: "newest", source: undefined, without: undefined, types: [], length: undefined, captureFailed: false, itemId: undefined, ...over,
});

test("a list's address becomes the request's filters, and only what is set", () => {
  assert.deepEqual(listFilters(state()), {});
  assert.deepEqual(listFilters(state({ source: "src_1", types: ["videos", "podcasts"], length: "short" })), { source: "src_1", type: "videos,podcasts", length: "short" });
  assert.deepEqual(listFilters(state({ without: "src_2" })), { without: "src_2" });
  assert.equal(isNarrowed(state()), false);
  for (const over of [{ source: "s" }, { without: "s" }, { types: ["articles" as const] }, { length: "long" as const }]) assert.equal(isNarrowed(state(over)), true);
});

test("the filter menu shows the chosen type and length, and changes the address by one choice at a time", () => {
  const calls: Record<string, unknown>[] = [];
  const entries = typeLengthEntries(state({ types: ["videos"], length: "long" }), (p) => calls.push(p));
  const choices = entries.filter((e): e is Extract<MenuEntry, { type: "check" | "radio" }> => "type" in e && (e.type === "check" || e.type === "radio"));
  const pick = (label: string) => choices.find((e) => e.label === label)!;
  assert.deepEqual([pick(l.types.videos).on, pick(l.types.articles).on, pick(l.lengths.long).on, pick(l.anyLength).on], [true, false, true, false]);
  pick(l.types.podcasts).onSelect();
  pick(l.types.videos).onSelect();
  pick(l.lengths.short).onSelect();
  pick(l.anyLength).onSelect();
  assert.deepEqual(calls, [{ type: "videos,podcasts" }, { type: undefined }, { length: "short" }, { length: undefined }]);
});

test("the types in an address are read in one fixed order, and anything else is dropped", () => {
  assert.equal(typesParam("podcasts,videos"), "videos,podcasts");
  assert.equal(typesParam("videos,books,videos"), "videos");
  assert.equal(typesParam("books"), undefined);
  assert.equal(typesParam(undefined), undefined);
  assert.equal(typesParam(5), undefined);
});

test("the reading list is titled after the types it shows", () => {
  assert.equal(queueTitle([]), c.toReadTitle);
  assert.equal(queueTitle(["articles", "videos", "podcasts"]), c.toReadTitle);
  assert.deepEqual([queueTitle(["articles"]), queueTitle(["videos"]), queueTitle(["podcasts"])], [app.words.toRead, app.words.toWatch, app.words.toListen]);
  assert.equal(queueTitle(["articles", "videos"]), "To read and watch");
  assert.equal(queueTitle(["podcasts", "articles"]), "To read and listen");
  assert.equal(queueTitle(typesIn("podcasts,videos,books")), "To watch and listen");
  assert.deepEqual(typesIn(undefined), []);
});

test("the reading list's filter menu leaves the type to its tabs and keeps Length", () => {
  const entries = typeLengthEntries(state({ types: ["videos"] }), () => undefined, false);
  const labels = entries.map((e) => ("label" in e ? e.label : null)).filter(Boolean);
  for (const t of Object.values(l.types)) assert.ok(!labels.includes(t));
  assert.ok(labels.includes(l.lengths.long));
  assert.equal(typeLengthSummary(state({ types: ["videos"], length: "short" }), false), l.lengthsBrief.short);
  assert.equal(typeLengthSummary(state({ types: ["videos"] }), false), "");
});

test("a list opened from a failed-text notification asks only for those items", () => {
  assert.deepEqual(listFilters(state({ source: "src_1", captureFailed: true })), { source: "src_1", capture: "failed" });
  assert.equal(isNarrowed(state({ captureFailed: true })), true);
});

test("a collection opens on its new items while it has any, then on everything but ignored", () => {
  const c = { t: "c", id: "col_1" } as const;
  assert.equal(defaultFilterFor(c, "cards", 26), "new");
  assert.equal(defaultFilterFor(c, "list", 0), "all");
  assert.equal(defaultFilterFor(c, "board", 26), "all", "the board keeps every item in its workflow columns");
  assert.equal(defaultFilterFor({ t: "s", id: "src_1" }, "list", 5), "all");
  assert.equal(defaultFilterFor(null, "list", 5), "all");
});

test("a basket has no Ignored: it shows everything kept in it, ignored or not", () => {
  const b = { t: "b", id: "b_1" } as const;
  assert.equal(defaultFilterFor(b, "list", 5), "all_with_ignored");
  assert.equal(filterFor(b, undefined, "all_with_ignored"), "all_with_ignored");
  assert.equal(filterFor(b, "all", "all_with_ignored"), "all_with_ignored", "an old address's All still shows the whole basket");
  assert.equal(filterFor(b, "ignored", "all_with_ignored"), "all_with_ignored", "an address naming Ignored falls back to the whole basket");
  assert.equal(filterFor(b, "toread", "all_with_ignored"), "toread");
  assert.ok(!filterChoices(b).includes("ignored"));
  assert.ok(!filterChoices(b).includes("all"));
  assert.equal(filterLabel(b, "all_with_ignored"), c.filters.all);
  const s = { t: "s", id: "src_1" } as const;
  assert.equal(filterFor(s, "ignored", "all"), "ignored");
  assert.ok(filterChoices(s).includes("ignored"));
  assert.equal(filterLabel(s, "all_with_ignored"), c.filters.all_with_ignored);
});

test("a chosen filter stays in the address unless it is the page's default", () => {
  assert.equal(filterParam({ defaultFilter: "new" }, "new"), undefined);
  assert.equal(filterParam({ defaultFilter: "new" }, "all"), "all");
  assert.equal(filterParam({ defaultFilter: "all" }, "all"), undefined);
  assert.equal(filterParam({ defaultFilter: "all" }, "all_with_ignored"), "all_with_ignored");
});

test("the queue page offers the filters that can show something: what is waiting, what is started, what is New", () => {
  const r = { t: "r", id: "toread" } as const;
  assert.deepEqual(filterChoices(r), ["all", "new", "toread", "inprogress"]);
  assert.equal(filterFor(r, "inprogress", "all"), "inprogress");
  assert.equal(filterFor(r, "toread", "all"), "toread");
  assert.equal(filterFor(r, "finished", "all"), "all", "an address naming a state the queue never holds opens on All");
  assert.equal(filterFor(r, "all_with_ignored", "all"), "all");
  assert.equal(filterFor(r, undefined, "all"), "all");
  assert.equal(defaultFilterFor(r, "list", 5), "all");
  assert.equal(filterLabel(r, "all"), c.filters.all);
  assert.equal(filterLabel(r, "inprogress"), app.words.inProgress);
});
