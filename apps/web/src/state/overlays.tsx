import type { PublicationTarget } from "@purss/domain";
import type { ReactNode } from "react";
import type { SendTarget, ShareTarget } from "../features/send/send-model.ts";
import { createContext, useCallback, useContext, useMemo, useState } from "react";

/** Every popup the app can show. Only one is open at a time; opening another replaces it. */
export type Overlay =
  /** `url` prefills the link; nothing is looked up until the person presses Find. `entry` says where that link came from (the Discovery page, a shared or opened link). */
  | { kind: "add-source"; collectionId?: string; url?: string; entry?: "suggestion" | "shared-link"; lookup?: boolean; cardId?: string }
  /** A link shared into the apps from another app. */
  | { kind: "shared"; url: string; title: string }
  /** An OPML file opened with the desktop app: its feeds, to choose which to follow. */
  | { kind: "opml-file"; name: string; text: string }
  | { kind: "new-collection" }
  | { kind: "collection-settings"; id: string }
  | { kind: "customise-home" }
  | { kind: "basket-form"; id?: string; keepItemIds?: string[] }
  | { kind: "basket-delete"; id: string }
  | { kind: "settings"; tab?: "general" | "notifications" | "security" | "apps" | "assistants" | "device" | "plan" | "account" }
  | { kind: "shortcuts" }
  | { kind: "palette"; query?: string }
  | { kind: "keep-page"; url: string; title?: string }
  | { kind: "move-source"; id: string }
  | { kind: "rename-source"; id: string }
  | { kind: "unfollow"; id: string }
  | { kind: "basic-filter"; sourceId?: string; collectionId?: string }
  | { kind: "ai-filter"; sourceId?: string; collectionId?: string }
  | { kind: "keep-in"; itemIds: string[] }
  | { kind: "delete-items"; itemIds: string[] }
  | { kind: "publish"; target: PublicationTarget; targetId: string; name: string }
  /** Share: the chooser for Send, Publish and Copy link. */
  | { kind: "share"; target: ShareTarget }
  /** Send one thing to one address. */
  | { kind: "send"; target: SendTarget }
  /** A card someone sent to the person, opened from the bell or a phone's notification. */
  | { kind: "sent-card"; id: string };

type Ctx = { overlay: Overlay | null; open: (o: Overlay) => void; close: () => void };
const OverlayCtx = createContext<Ctx | null>(null);

export function OverlayProvider({ children }: { children: ReactNode }) {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const open = useCallback((o: Overlay) => setOverlay(o), []);
  const close = useCallback(() => setOverlay(null), []);
  const value = useMemo(() => ({ overlay, open, close }), [overlay, open, close]);
  return <OverlayCtx.Provider value={value}>{children}</OverlayCtx.Provider>;
}

export function useOverlays(): Ctx {
  const v = useContext(OverlayCtx);
  if (!v) throw new Error("OverlayProvider is missing");
  return v;
}
