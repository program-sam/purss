/** How far the indicator comes down, in pixels, before letting go refreshes; the finger travels twice as far. */
export const PULL_READY = 60;
const PULL_MAX = 90;
/** Finger movement that tells a pull from a tap. It is below the browsers' own start of a scroll, so a pull can still be taken over. */
const SLOP = 6;
/** A finger that rests this long before moving is holding (a menu, selecting text, dragging a card), not pulling. */
const HOLD_MS = 500;

export type Pull = {
  /** The finger moved: how far the indicator has come down, or null when this touch isn't a pull (yet). */
  move: (x: number, y: number, at: number) => number | null;
  /** This touch is no pull, whatever it does next. */
  drop: () => void;
};

/** One touch that starts with the page scrolled to its top. The first clear movement decides: straight down is a pull, anything else never becomes one. */
export function startPull(x0: number, y0: number, t0: number): Pull {
  let state: "waiting" | "pulling" | "no" = "waiting";
  return {
    move(x, y, at) {
      const dx = Math.abs(x - x0), dy = y - y0;
      if (state === "waiting" && Math.max(dx, Math.abs(dy)) >= SLOP) state = dy > dx && at - t0 < HOLD_MS ? "pulling" : "no";
      return state === "pulling" ? Math.min(PULL_MAX, Math.max(0, dy - SLOP) / 2) : null;
    },
    drop() { state = "no"; },
  };
}

/** Whether a touch on `target` may pull `scroller`'s page down: nothing between them, nor the page itself, is scrolled down, and it isn't on a field. */
export function canPull(target: Element, scroller: Element): boolean {
  if (target.closest("input, textarea, select, [contenteditable]")) return false;
  for (let el: Element | null = target; el && el !== scroller; el = el.parentElement) if (el.scrollTop > 0) return false;
  return scroller.scrollTop <= 0;
}
