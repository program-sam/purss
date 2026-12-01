import { app } from "@purss/translations/app";
import type { ItemDTO } from "@purss/domain";
import type { MenuEntry } from "@purss/ui";
import { originalLink } from "./items.ts";

/**
 * The address Share's Copy link copies for an item: the original page's address (the one to send to someone), only when the item has one.
 * An episode whose link is only its audio file has no page to copy, and nor does an item whose link the server says is its file.
 */
export function copyableOriginal(item: Pick<ItemDTO, "url" | "media" | "linkIsMedia">): string | null {
  return originalLink(item)?.href ?? null;
}

/**
 * An item's two ways to hand it on, as menu entries: "Share…" (the chooser: Send by email, Copy link) and "Copy your private link to this
 * item", which opens the item here, for the person who is signed in.
 */
export function copyLinkEntries(o: { purssLink: string; copy: (text: string, message: string) => void; share: () => void }): MenuEntry[] {
  const t = app.lib.copyLink;
  return [
    { label: app.send.share.menu, icon: "share", onSelect: o.share },
    { label: t.private, icon: "copy" as const, onSelect: () => o.copy(o.purssLink, t.privateCopied) },
  ];
}
