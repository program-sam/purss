/** A row of a list of items: `data-item` in the lists, `data-queue-item` on the Downloaded page. */
const ROW = "[data-item], [data-queue-item]";

/**
 * What plays after this item: the items below its row in the list on screen, top to bottom, each once. A box on Home and a
 * column of the board are lists of their own (`data-queue`). Empty when the item is not in a list on screen.
 */
export function queueAfter(itemId: string, main: ParentNode | null = document.getElementById("main")): string[] {
  const idOf = (el: HTMLElement) => el.dataset.item ?? el.dataset.queueItem ?? "";
  const row = [...(main?.querySelectorAll<HTMLElement>(ROW) ?? [])].find((el) => idOf(el) === itemId);
  if (!row) return [];
  const ids = [...(row.closest<HTMLElement>("[data-queue]") ?? main!).querySelectorAll<HTMLElement>(ROW)].map(idOf);
  return [...new Set(ids.slice(ids.indexOf(itemId) + 1))].filter((id) => id && id !== itemId);
}
