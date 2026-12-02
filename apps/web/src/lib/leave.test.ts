import test from "node:test";
import assert from "node:assert/strict";
import type { ItemDTO } from "@purss/domain";
import { leavesOn } from "./leave.ts";
import { matchesFilter } from "./items.ts";

const base: ItemDTO = {
  id: "itm_x", number: 1, sourceId: "src_x", sourceTitle: "S", keptByHand: false, kind: "article", title: "T", url: "https://example.com/a", author: null, excerpt: null, imageUrl: null,
  durationSeconds: null, readMinutes: 4, doi: null, publishedAt: null, discoveredAt: "2026-11-03T08:00:00Z", listedAt: "2026-11-03T08:00:00Z", workflow: "undecided", revision: 0, workflowRevision: 0, playbackWorkflowSessionId: null, stateVersion: 4, isNew: true,
  progress: 0, opened: false, basketIds: [], curatorNote: null, media: null, annotatedAt: null,
};
const causes = (item: ItemDTO, filter: Parameters<typeof matchesFilter>[1], inBasket = false) => leavesOn(item, (i) => matchesFilter(i, filter), inBasket).split(" ").filter(Boolean);

test("what takes an item out of a list depends on the list's own filter", () => {
  const cases: [string, ItemDTO, Parameters<typeof matchesFilter>[1], boolean, string[]][] = [
    ["a list of everything but ignored loses an item only when it is ignored", base, "all", false, ["ignored"]],
    ["Home's lists (Undecided items) lose an item put aside, started, finished or ignored", base, "undecided", false, ["toread", "inprogress", "finished", "ignored"]],
    ["a list of new items loses one whose state changes, as PURSS clears its marker then", base, "new", false, ["toread", "inprogress", "finished", "ignored"]],
    ["an item without the marker matches no state of a list of new items", { ...base, isNew: false }, "new", false, ["toread", "inprogress", "finished", "ignored"]],
    ["a state's own list loses an item moved to any other state", { ...base, workflow: "toread" }, "toread", false, ["undecided", "inprogress", "finished", "ignored"]],
    ["the ignored list loses an item when it is restored", { ...base, workflow: "ignored" }, "ignored", false, ["undecided", "toread", "inprogress", "finished", "restore"]],
    ["a list of everything never loses one", { ...base, workflow: "ignored" }, "all_with_ignored", false, []],
    ["a basket's list loses an item when it is taken out of the basket", base, "all_with_ignored", true, ["unkeep"]],
  ];
  for (const [name, item, filter, inBasket, expected] of cases) assert.deepEqual(causes(item, filter, inBasket), expected, name);
});
