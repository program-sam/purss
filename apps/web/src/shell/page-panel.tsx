import { createContext, useContext, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, IconButton } from "@purss/ui";

/** What a page has open in the shell's side panel: its name and how to close it. */
export type PagePanelState = { label: string; onClose: () => void };
type Slot = { el: HTMLElement | null; shown: boolean; set: (s: PagePanelState | null) => void };

export const PagePanelSlot = createContext<Slot | null>(null);

/**
 * Details a page shows in the shell's side panel, where the item reader docks: the page narrows beside it on a wide
 * screen and it lies over the page on a narrow one. The open item comes first; this shows again once it closes.
 */
export function PagePanel({ title, label, onClose, children }: { title: ReactNode; label: string; onClose: () => void; children: ReactNode }) {
  const slot = useContext(PagePanelSlot);
  const set = slot?.set;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!set) return;
    set({ label, onClose: () => closeRef.current() });
    return () => set(null);
  }, [set, label]);
  // Focus moves into the panel when it opens or shows another record, so it is announced and Tab continues there.
  const headRef = useRef<HTMLHeadingElement>(null);
  const shown = !!slot?.shown;
  useEffect(() => { if (shown) headRef.current?.focus({ preventScroll: true }); }, [label, shown]);
  if (!slot?.el) return null;
  return createPortal(
    <>
      <div className="panel-bar">
        <h2 ref={headRef} className="pp-title" tabIndex={-1}>{title}</h2>
        <IconButton label="Close details" data-fk="close" onClick={() => closeRef.current()}><Icon name="x" /></IconButton>
      </div>
      <div className="panel-body pp-body">{children}</div>
    </>,
    slot.el,
  );
}
