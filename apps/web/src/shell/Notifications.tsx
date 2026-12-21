import { app } from "@purss/translations/app";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NotificationDTO } from "@purss/domain";
import { Button, Icon } from "@purss/ui";
import { messageOf, post } from "../api/client.ts";
import { keys, notificationsQuery } from "../api/queries.ts";
import { timeAgo } from "../lib/format.ts";
import { useNav } from "../nav.ts";
import { pinnedFirst } from "../features/send/send-model.ts";
import { useOverlays } from "../state/overlays.tsx";
import { useToasts } from "../state/toasts.tsx";
import { usePurss } from "../state/purss.tsx";
import { notificationAction, notificationPlace } from "./notification-target.ts";
import { PhoneNotificationsOffer } from "./PhoneNotifications.tsx";

const t = app.shell.notifications;

function Entry({ n, tz, onOpen }: { n: NotificationDTO; tz: string; onOpen: (n: NotificationDTO) => void }) {
  return (
    <li>
      <button type="button" className="notif-i" onClick={() => onOpen(n)}>
        <span className="notif-dot" aria-hidden="true">{n.read ? null : <i className="dot" />}</span>
        <span className="tx">
          <span className="t">{n.read ? null : <span className="sr">{t.unseen}</span>}{n.pinned ? <span className="sr">{t.sentPinned}</span> : null}<bdi>{n.title}</bdi></span>
          {n.body ? <span className="b"><bdi>{n.body}</bdi></span> : null}
          <span className="when">{timeAgo(n.createdAt, Date.now(), tz)}</span>
        </span>
      </button>
    </li>
  );
}

/** The quiet bell's list. Real notifications only; nothing is invented to create urgency. */
export function NotificationsPanel({ onClose }: { onClose: () => void }) {
  const ws = usePurss();
  const qc = useQueryClient();
  const nav = useNav();
  const overlays = useOverlays();
  const { toast } = useToasts();
  const q = useQuery(notificationsQuery);
  const noDigest = ws.prefs.notifications.frequency === "off";
  const list = q.data ?? [];
  // Cards that wait for a look stay on top, seen or not, until they are dealt with.
  const { pinned, rest } = pinnedFirst(list);
  const unseen = list.filter((n) => !n.read).length;

  async function markSeen(ids: string[] | "all") {
    try {
      await post("/api/notifications/seen", { ids });
      void qc.invalidateQueries({ queryKey: keys.notifications });
      void qc.invalidateQueries({ queryKey: keys.bootstrap });
    } catch (err) { toast(messageOf(err), { tone: "error" }); }
  }

  function open(n: NotificationDTO) {
    if (!n.read) void markSeen([n.id]);
    onClose();
    // Something sent to the person opens its card, which asks nothing of anyone until they act on it; several sources that stopped working open Home.
    const action = notificationAction(n, () => false);
    if (action && "card" in action) { overlays.open({ kind: "sent-card", id: action.card }); return; }
    if (action && "path" in action) { nav.goPath(action.path); return; }
    if (action) { nav.go(action.place, action.search); return; }
    const src = n.sourceId && ws.sourceById.get(n.sourceId) ? n.sourceId : null;
    if (src && n.listFilter === "capture-failed") nav.go({ t: "s", id: src }, { capture: "failed" });
    else if (n.basketId && ws.basketById.has(n.basketId) && n.listFilter === "capture-failed") nav.go({ t: "b", id: n.basketId }, { capture: "failed" });
    else {
      const to = notificationPlace(n, (id) => ws.sourceById.has(id));
      if (to) nav.go(to.place, to.search);
    }
  }

  return (
    <div className="notif">
      <div className="notif-h">
        <strong>{app.words.notifications}</strong>
        {unseen ? <button type="button" className="link" onClick={() => void markSeen("all")}>{t.markAllSeen}</button> : null}
      </div>
      {noDigest ? <p className="fine" style={{ padding: "8px 12px 4px" }}>{t.digestOff}</p> : null}
      <PhoneNotificationsOffer />
      {q.isPending ? <p className="fine" style={{ padding: 12 }}>{app.words.loading}</p> : null}
      {q.isError ? <p className="fine" style={{ padding: 12 }}>{messageOf(q.error)} <Button onClick={() => void q.refetch()}>{app.words.tryAgain}</Button></p> : null}
      {q.data && !list.length ? <p className="fine" style={{ padding: "10px 12px 14px" }}>{t.nothingYet}{noDigest ? t.nothingDigestOff : t.nothingDigestOn}</p> : null}
      {pinned.length ? <ul className="notif-list pinned" aria-label={t.sentWaiting}>{pinned.map((n) => <Entry key={n.id} n={n} tz={ws.prefs.timezone} onOpen={open} />)}</ul> : null}
      <ul className="notif-list">
        {rest.map((n) => <Entry key={n.id} n={n} tz={ws.prefs.timezone} onOpen={open} />)}
      </ul>
      <div className="notif-f">
        <button type="button" className="link" onClick={() => { onClose(); overlays.open({ kind: "settings", tab: "notifications" }); }}><Icon name="gear" size="sm" />{t.settings}</button>
      </div>
    </div>
  );
}
