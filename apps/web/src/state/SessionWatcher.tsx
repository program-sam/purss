import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { keys } from "../api/queries.ts";
import { sessionSync } from "../lib/session-sync.ts";
import { useOverlays } from "./overlays.tsx";

/**
 * Renders nothing. When another tab of this browser signs out or in as someone else, this tab drops what belongs to the account it was
 * showing: every open popup (a Send dialog, a card, a half-written note), everything Send fetched and the administration's data, and then asks
 * again for the rest, starting with who is signed in, so the page goes to the sign-in page or shows the new account.
 */
export function SessionWatcher({ router }: { router: AnyRouter }) {
  const qc = useQueryClient();
  const overlays = useOverlays();
  useEffect(() => sessionSync.onChange(() => {
    overlays.close();
    qc.removeQueries({ queryKey: ["send"] });
    qc.removeQueries({ queryKey: ["feature", "admin"] });
    void qc.invalidateQueries().then(() => router.invalidate());
  }), [qc, overlays, router]);
  return null;
}
