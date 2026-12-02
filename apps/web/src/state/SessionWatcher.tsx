import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { forgetSentToken } from "../features/send/sent-capture.ts";
import { sessionSync } from "../lib/session-sync.ts";
import { useOverlays } from "./overlays.tsx";
import { dropAccountData, refreshSession } from "./session-change.ts";

/**
 * Renders nothing. When another tab of this browser signs out or in as someone else, this tab drops what belongs to the account it was
 * showing: every cached answer (removed, so none is rendered while it is asked for again or if that fails; the bell with a card's title is one),
 * every open popup, and the whole signed-in frame with its own dialogs and drafts (the administration's report dialogs live in it). Then it asks
 * who is signed in, so the page goes to the sign-in page or shows the new account; until that answer comes the old one is not trusted for anything
 * (`sessionConfirmed`). The token of the page a link in an email opens, and the card it
 * loaded (outside that frame), go as well.
 */
export function SessionWatcher({ router }: { router: AnyRouter }) {
  const qc = useQueryClient();
  const overlays = useOverlays();
  useEffect(() => sessionSync.onChange(() => {
    overlays.close();
    // The page a link in an email opens lives outside the frame that is started afresh: its token, and the card it loaded, go too.
    forgetSentToken();
    dropAccountData(qc);
    void refreshSession(qc).then(() => router.invalidate());
  }), [qc, overlays, router]);
  return null;
}
