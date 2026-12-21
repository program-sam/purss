import { useCallback, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { notificationsQuery } from "../api/queries.ts";
import { platform } from "../platform/index.ts";
import { inQuietHours } from "@purss/domain";
import { useNav } from "../nav.ts";
import { useOverlays } from "../state/overlays.tsx";
import { alertText, isAlertable, notificationAction } from "./notification-target.ts";
import { usePurss } from "../state/purss.tsx";

/**
 * Shows operating-system notifications for new arrivals while the page is open, when the person
 * chose "Browser alerts" and the browser has granted permission (in the desktop app: its own system
 * notifications, also while its window is closed). Quiet hours hold alerts back (they
 * still appear in the bell), and a quiet notification (a failed readable copy) never gets one; titles come from the
 * server, which leaves item titles out unless previews are on. Permission is never requested here.
 */
export function useBrowserNotifications(): () => void {
  const qc = useQueryClient();
  const ws = usePurss();
  const nav = useNav();
  const started = useRef(Date.now());
  const shown = useRef(new Set<string>());
  const overlays = useOverlays();
  const latest = useRef({ ws, nav, overlays });
  latest.current = { ws, nav, overlays };

  return useCallback(() => {
    const { ws: w, nav: n, overlays: o } = latest.current;
    const prefs = w.prefs.notifications;
    if (prefs.mode !== "browser" || platform.notifier.permission() !== "granted") return;
    void qc.fetchQuery({ ...notificationsQuery, staleTime: 0 }).then((list) => {
      for (const note of [...list].reverse()) {
        if (!isAlertable(note, started.current) || shown.current.has(note.id)) continue;
        shown.current.add(note.id);
        if (inQuietHours(new Date(), prefs.quietStart, prefs.quietEnd, w.prefs.timezone)) continue;
        const words = alertText(note, prefs.previews);
        platform.notifier.show({ tag: note.id, title: words.title, ...(words.body === undefined ? {} : { body: words.body }) }, () => {
          // Read when it is clicked, not when it was shown: the sources and the card may have changed since.
          const action = notificationAction(note, (id) => latest.current.ws.sourceById.has(id));
          if (!action) return;
          if ("card" in action) o.open({ kind: "sent-card", id: action.card });
          else if ("path" in action) n.goPath(action.path);
          else n.go(action.place, action.search);
        });
      }
    }, () => undefined);
  }, [qc]);
}
