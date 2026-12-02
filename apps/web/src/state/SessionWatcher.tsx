import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { keys } from "../api/queries.ts";
import { sessionSync } from "../lib/session-sync.ts";
import { useOverlays } from "./overlays.tsx";
import { dropAccountData } from "./session-change.ts";

/**
 * Renders nothing. When another tab of this browser signs out or in as someone else, this tab drops what belongs to the account it was
 * showing: every cached answer (removed, so none is rendered while it is asked for again or if that fails; the bell with a card's title is one),
 * every open popup, and the whole signed-in frame with its own dialogs and drafts (the administration's report dialogs live in it). Then it asks
 * who is signed in, so the page goes to the sign-in page or shows the new account.
 */
export function SessionWatcher({ router }: { router: AnyRouter }) {
  const qc = useQueryClient();
  const overlays = useOverlays();
  useEffect(() => sessionSync.onChange(() => {
    overlays.close();
    dropAccountData(qc);
    void qc.invalidateQueries({ queryKey: keys.session }).then(() => router.invalidate());
  }), [qc, overlays, router]);
  return null;
}
