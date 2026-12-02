import { app } from "@purss/translations/app";
import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MenuEntry } from "@purss/ui";
import { messageOf, patch } from "../api/client.ts";
import { findItem, refreshPurss } from "../api/queries.ts";
import { workflowLabel } from "../lib/constants.ts";
import { canRetrySource } from "../lib/sources.ts";
import { retrySource } from "../state/source-actions.ts";
import { appPathname, placeOf, useNav } from "../nav.ts";
import { useItemMenus } from "../state/item-menus.tsx";
import { useItemActions } from "../state/actions.ts";
import { useOverlays } from "../state/overlays.tsx";
import { usePopups } from "../state/popups.tsx";
import { useToasts } from "../state/toasts.tsx";
import { usePurss } from "../state/purss.tsx";
import { platform } from "../platform/index.ts";

const cm = app.shell.contextMenu;

/**
 * Right-click menus for items, sources, collections, baskets and empty space, built from the
 * same actions as the ⋯ menus. The browser's own menu stays for text fields, selected text and
 * links inside an article, and whenever Shift is held.
 */
export function ContextMenus() {
  const ws = usePurss();
  const qc = useQueryClient();
  const nav = useNav();
  const popups = usePopups();
  const overlays = useOverlays();
  const actions = useItemActions();
  const { itemEntries } = useItemMenus();
  const { toast } = useToasts();
  const anchorRef = useRef<HTMLElement | null>(null);

  // Everything the handler needs, current at the time of the click.
  const latest = useRef({ ws, qc, nav, popups, overlays, actions, itemEntries, toast });
  latest.current = { ws, qc, nav, popups, overlays, actions, itemEntries, toast };

  useEffect(() => {
    // One invisible element at the pointer; menus position themselves against it.
    const anchor = document.createElement("span");
    anchor.setAttribute("aria-hidden", "true");
    anchor.style.cssText = "position:fixed;width:1px;height:1px;pointer-events:none;";
    document.body.appendChild(anchor);
    anchorRef.current = anchor;

    function onContextMenu(e: MouseEvent) {
      const t = e.target as HTMLElement | null;
      if (!t || e.shiftKey) return;
      if (t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], .prose a, .prose img")) return;
      if (String(window.getSelection() ?? "").trim()) return;
      if (t.closest(".dlg, .pop, [role='menu']")) return;
      const entries = entriesFor(t);
      if (!entries) return;
      e.preventDefault();
      anchor.style.left = `${e.clientX}px`;
      anchor.style.top = `${e.clientY}px`;
      latest.current.popups.menu(anchor, entries.items, entries.label);
    }

    function entriesFor(t: HTMLElement): { items: MenuEntry[]; label: string } | null {
      const { ws, qc, nav, overlays, actions, itemEntries, toast } = latest.current;
      const itemEl = t.closest<HTMLElement>("[data-item]");
      if (itemEl) {
        const item = findItem(qc, itemEl.dataset.item!);
        if (!item) return null;
        const place = placeOf(appPathname());
        const basketId = place && place.t === "b" ? place.id : null;
        const states = (["undecided", "toread", "inprogress", "finished"] as const).map<MenuEntry>((k) => ({
          type: "radio", label: workflowLabel(k, item.kind), on: item.workflow === k,
          onSelect: () => void actions.setWorkflow([item.id], k),
        }));
        const rest = itemEntries(item, anchor, basketId).filter((x) => !("label" in x) || ![app.lib.constants.workflow.toread, app.words.toWatch, app.words.toListen, app.state.itemMenus.mark(app.lib.constants.workflow.finished)].includes(String(x.label)));
        return {
          label: `Actions for ${item.title}`,
          items: [{ label: app.words.open, onSelect: () => nav.openItem(item.id) }, { type: "separator" }, { type: "heading", label: app.words.state }, ...states, ...rest],
        };
      }
      const sourceEl = t.closest<HTMLElement>("[data-source]");
      if (sourceEl) {
        const s = ws.sourceById.get(sourceEl.dataset.source!);
        if (!s) return null;
        const set = async (body: Record<string, unknown>, done: string) => {
          try { await patch(`/api/sources/${encodeURIComponent(s.id)}`, body); refreshPurss(qc, { items: false }); toast(done); } catch (err) { toast(messageOf(err), { tone: "error" }); }
        };
        return {
          label: `Actions for ${s.title}`,
          items: [
            { label: app.words.open, onSelect: () => nav.go({ t: "s", id: s.id }) },
            { type: "separator" },
            { label: app.words.rename, onSelect: () => overlays.open({ kind: "rename-source", id: s.id }) },
            { label: app.words.changeCollections, onSelect: () => overlays.open({ kind: "move-source", id: s.id }) },
            { label: app.words.basicFilter, onSelect: () => overlays.open({ kind: "basic-filter", sourceId: s.id }) },
            { label: app.words.smartFilter, onSelect: () => overlays.open({ kind: "ai-filter", sourceId: s.id }) },
            ...(canRetrySource(s) ? [{ label: app.words.tryAgain, onSelect: () => void retrySource(qc, toast, s.id, s.title) } as MenuEntry] : []),
            s.paused ? { label: app.words.resumeThisSource, onSelect: () => void set({ paused: false }, cm.resumed(s.title)) } : { label: app.words.pauseThisSource, onSelect: () => void set({ paused: true }, cm.paused(s.title)) },
            s.notify === "muted" ? { label: cm.unmute, onSelect: () => void set({ notify: "default" }, cm.notificationsOn(s.title)) } : { label: cm.mute, onSelect: () => void set({ notify: "muted" }, cm.muted(s.title)) },
            ...(s.fullTextAvailable ? [s.fullText
              ? { label: cm.stopFullArticles, onSelect: () => void set({ fullText: false }, cm.stoppedFullArticles(s.title)) }
              : { label: app.words.saveFullArticles, onSelect: () => void set({ fullText: true }, cm.savingFullArticles(s.title)) } as MenuEntry] : []),
            ...(s.siteUrl ? [{ label: cm.openWebsite, icon: "ext" as const, onSelect: () => platform.openExternal(s.siteUrl!) } as MenuEntry] : []),
            { label: app.send.share.menu, icon: "share", onSelect: () => overlays.open({ kind: "share", target: { kind: "source", id: s.id, name: s.title, copyUrl: s.kind === "private" ? null : s.siteUrl, iconUrl: s.iconUrl } }) },
            { type: "separator" },
            { label: app.words.unfollow, icon: "trash", onSelect: () => overlays.open({ kind: "unfollow", id: s.id }) },
          ],
        };
      }
      const colEl = t.closest<HTMLElement>("[data-collection]");
      if (colEl) {
        const c = ws.collectionById.get(colEl.dataset.collection!);
        if (!c) return null;
        return {
          label: `Actions for ${c.name}`,
          items: [
            { label: app.words.open, onSelect: () => nav.go({ t: "c", id: c.id }) },
            ...(c.mode === "sources" ? [{ label: cm.addSourceHere, icon: "plus" as const, onSelect: () => overlays.open({ kind: "add-source", collectionId: c.id }) } as MenuEntry] : []),
            { type: "separator" },
            { label: app.words.collectionSettings, onSelect: () => overlays.open({ kind: "collection-settings", id: c.id }) },
            ...(c.mode === "sources" ? [{ label: app.words.basicFilter, onSelect: () => overlays.open({ kind: "basic-filter", collectionId: c.id }) } as MenuEntry, { label: app.words.smartFilter, onSelect: () => overlays.open({ kind: "ai-filter", collectionId: c.id }) } as MenuEntry] : []),
            { label: c.showOnHome ? app.words.hideFromHome : app.words.showOnHome, onSelect: () => void patch(`/api/collections/${encodeURIComponent(c.id)}`, { showOnHome: !c.showOnHome }).then(() => refreshPurss(qc, { items: false }), (err) => toast(messageOf(err), { tone: "error" })) },
            { label: app.words.markAllAsSeen, onSelect: () => void actions.clearNew(`collection:${c.id}`) },
          ],
        };
      }
      const basketEl = t.closest<HTMLElement>("[data-basket]");
      if (basketEl) {
        const b = ws.data.baskets.find((x) => x.id === basketEl.dataset.basket);
        if (!b) return null;
        return {
          label: `Actions for ${b.name}`,
          items: [
            { label: app.words.open, onSelect: () => nav.go({ t: "b", id: b.id }) },
            { type: "separator" },
            { label: app.words.basketSettings, onSelect: () => overlays.open({ kind: "basket-form", id: b.id }) },
            { label: app.words.deleteBasket, icon: "trash", onSelect: () => overlays.open({ kind: "basket-delete", id: b.id }) },
          ],
        };
      }
      // Empty space inside PURSS: the common "undecided" actions.
      if (!t.closest(".app")) return null;
      return {
        label: "PURSS",
        items: [
          { label: cm.addSource, icon: "plus", onSelect: () => overlays.open({ kind: "add-source" }) },
          { label: app.words.newCollectionMenu, onSelect: () => overlays.open({ kind: "new-collection" }) },
          { label: app.words.newBasketMenu, onSelect: () => overlays.open({ kind: "basket-form" }) },
          { type: "separator" },
          { label: cm.search, icon: "search", onSelect: () => overlays.open({ kind: "palette" }) },
        ],
      };
    }

    document.addEventListener("contextmenu", onContextMenu);
    return () => { document.removeEventListener("contextmenu", onContextMenu); anchor.remove(); };
  }, []);

  return null;
}
