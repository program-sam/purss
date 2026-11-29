import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { CancelledError, useQueryClient } from "@tanstack/react-query";
import { app } from "@purss/translations/app";
import { Icon } from "@purss/ui";
import { messageOf } from "../api/client.ts";
import { PULL_READY, canPull, startPull } from "../lib/pull.ts";
import type { Pull } from "../lib/pull.ts";
import { showsSavedCopy, useOfflineStatus } from "../offline/status.ts";
import { useToasts } from "../state/toasts.tsx";

const t = app.shell.pullToRefresh;
/** The turning arrow stays at least this long, so a quick answer still shows that something was done. */
const MIN_SHOWN_MS = 600;

type Phase = "idle" | "pulling" | "ready" | "refreshing" | "done";

/** On a touch screen, dragging the page down from its top asks PURSS again for everything on screen. The indicator follows the finger. */
export function PullToRefresh({ target }: { target: RefObject<HTMLElement | null> }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const [phase, setPhase] = useState<Phase>("idle");
  const mark = useRef<HTMLDivElement>(null);
  const savedCopy = showsSavedCopy(useOfflineStatus());
  const latest = useRef({ toast, savedCopy });
  latest.current = { toast, savedCopy };

  useEffect(() => {
    const main = target.current;
    if (!main) return;
    let pull: Pull | null = null;
    let distance = 0;
    let refreshing = false;
    let gone = false;

    const place = (px: number) => { distance = px; mark.current?.style.setProperty("--pull", String(px)); };
    const rest = () => { pull = null; place(0); setPhase("idle"); };

    const refresh = async () => {
      refreshing = true;
      pull = null;
      place(PULL_READY);
      setPhase("refreshing");
      const shown = new Promise((r) => setTimeout(r, MIN_SHOWN_MS));
      let failure: unknown = null;
      try {
        await qc.refetchQueries({ type: "active" }, { throwOnError: true });
      } catch (err) { if (!(err instanceof CancelledError)) failure = err; }
      await shown;
      refreshing = false;
      if (gone) return;
      place(0);
      if (failure) latest.current.toast(messageOf(failure), { tone: "error" });
      else if (latest.current.savedCopy) latest.current.toast(t.savedCopy);
      setPhase(failure || latest.current.savedCopy ? "idle" : "done");
    };

    const onStart = (e: TouchEvent) => {
      if (refreshing) return;
      const touch = e.touches[0]!;
      if (e.touches.length > 1) { if (pull) rest(); return; }
      pull = e.target instanceof Element && canPull(e.target, main) ? startPull(touch.clientX, touch.clientY, e.timeStamp) : null;
    };
    const onMove = (e: TouchEvent) => {
      if (!pull) return;
      const touch = e.touches[0]!;
      const px = pull.move(touch.clientX, touch.clientY, e.timeStamp);
      if (px === null) return;
      // The browser already scrolls (or bounces) with this finger: leave it that.
      if (!e.cancelable) { rest(); return; }
      e.preventDefault();
      place(px);
      setPhase(px >= PULL_READY ? "ready" : "pulling");
    };
    const onEnd = () => {
      if (!pull) return;
      if (distance >= PULL_READY) void refresh(); else rest();
    };
    const onCancel = () => { if (pull) rest(); };

    main.addEventListener("touchstart", onStart, { passive: true });
    main.addEventListener("touchmove", onMove, { passive: false });
    main.addEventListener("touchend", onEnd);
    main.addEventListener("touchcancel", onCancel);
    return () => {
      gone = true;
      main.removeEventListener("touchstart", onStart);
      main.removeEventListener("touchmove", onMove);
      main.removeEventListener("touchend", onEnd);
      main.removeEventListener("touchcancel", onCancel);
    };
  }, [qc, target]);

  return (
    <div className="ptr" data-phase={phase}>
      <div className="ptr-clip" aria-hidden="true"><div className="ptr-mark" ref={mark}><Icon name="reload" /></div></div>
      <span className="sr" role="status">{phase === "refreshing" ? t.refreshing : phase === "done" ? t.done : ""}</span>
    </div>
  );
}
