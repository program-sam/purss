import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { sessionQuery } from "../api/queries.ts";
import { forgetSentToken } from "../features/send/sent-capture.ts";
import { sessionSync } from "../lib/session-sync.ts";
import { useOverlays } from "./overlays.tsx";
import { accountChanged } from "./session-change.ts";

/**
 * Renders nothing. When the account changes under this tab (another tab signed out or in as someone else, or this tab's own session answer shows
 * it), this tab drops what belongs to the account it was showing (see `accountChanged`). Only for a change another tab announced does it also ask
 * who is signed in again and let the router check, so the page goes to the sign-in page or shows the new account.
 */
export function SessionWatcher({ router }: { router: AnyRouter }) {
  const qc = useQueryClient();
  const overlays = useOverlays();
  useEffect(() => sessionSync.onChange((_account, origin) => {
    accountChanged(qc, origin, {
      closeDialogs: overlays.close, forgetLink: forgetSentToken, askSession: () => qc.fetchQuery({ ...sessionQuery, staleTime: 0 }), revalidateRouter: () => router.invalidate(),
    });
  }), [qc, overlays, router]);
  return null;
}
