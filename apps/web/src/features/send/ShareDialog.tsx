import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { app } from "@purss/translations/app";
import { Button, Dialog } from "@purss/ui";
import { messageOf } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { useToasts } from "../../state/toasts.tsx";
import { publicationForQuery } from "../shared/api.ts";
import { copyRow, sendOffer } from "./send-model.ts";
import type { SendOffer, SendTarget, ShareTarget } from "./send-model.ts";
import { sendStatusQuery, sendabilityQuery, useSendAccount } from "./send-api.ts";
import "./send.css";

const t = app.send.share;

/**
 * One row of the chooser: its title, and one button. A button that can't be used now stays, unavailable, and says why as its tooltip and its
 * description; nothing about it is written in the row.
 */
function Row({ id, title, label, reason, wait, onPress }: { id: string; title: string; label: string; reason?: string | null; wait?: boolean; onPress: () => void }) {
  const blocked = !!reason;
  return (
    <li className="sh-row" aria-labelledby={`${id}-t`}>
      <b id={`${id}-t`}>{title}</b>
      <Button aria-describedby={blocked ? undefined : `${id}-t`} aria-description={reason ?? undefined} title={reason ?? undefined}
        aria-disabled={blocked || undefined} disabled={wait && !blocked} aria-busy={wait || undefined} onClick={() => { if (!blocked) onPress(); }}>{label}</Button>
    </li>
  );
}

/**
 * Share: one small chooser for what can be done with a thing. An item or a source can be sent (private: one person, by email) or its original
 * link copied. A basket or a collection can be published (public: a page anyone can read) and, once published, its page's link copied; it is
 * never sent. Only the options that apply show.
 */
export function ShareDialog({ target }: { target: ShareTarget }) {
  const ov = useOverlays();
  const { toast } = useToasts();
  const id = useId();
  const online = !showsSavedCopy(useOfflineStatus());
  // An item can be sent and its original link copied; a source's website can be copied; a basket or collection is published, and its page's link copied.
  const own = target.kind === "item" || target.kind === "source" ? target : null;
  const item = target.kind === "item" ? target : null;

  const pub = useQuery({ ...publicationForQuery(target.kind === "collection" ? "collection" : "basket", target.id), enabled: !own && online });
  const publication = pub.data?.publication ?? null;
  const account = useSendAccount();
  const status = useQuery({ ...sendStatusQuery(account), enabled: !!item && online && !!account });
  const send = useQuery({ ...sendabilityQuery(account, "item", target.id), enabled: !!item && online && !!account });

  const offer: SendOffer = sendOffer({ online, status: status.data, failed: status.isError || send.isError, sendability: send.data });
  const live = !!publication && publication.status === "published" && !publication.problem && !publication.takenDown;
  const copyOffer = copyRow({ own: !!own, ownUrl: own?.copyUrl, pageUrl: publication?.publicUrl, live });
  const copyUrl = copyOffer?.url ?? null;
  const sendTarget: SendTarget | null = item ? { kind: "item", id: item.id, name: item.name, copyUrl, iconUrl: item.iconUrl } : null;

  async function copy() {
    if (!copyUrl) return;
    try { await navigator.clipboard.writeText(copyUrl); toast(t.copied); } catch { toast(t.couldntCopy, { tone: "error" }); }
  }

  const sendReason = offer.state === "why" ? t.why[offer.why] : offer.state === "failed" ? messageOf(status.error ?? send.error) : null;
  const manageable = !!publication && publication.status === "published";
  const publishReason = !online ? t.why.offline : pub.data && !publication ? pub.data.blocked : null;

  return (
    <Dialog title={t.title} size="md" onClose={ov.close} initialFocus="dialog">
      <ul className="sh-list" aria-label={t.title}>
        {item ? (
          <Row id={`${id}-send`} title={t.sendTitle} label={t.sendButton} reason={sendReason} wait={offer.state === "loading"}
            onPress={() => sendTarget && ov.open({ kind: "send", target: sendTarget })} />
        ) : null}
        {!own ? (
          <Row id={`${id}-pub`} title={t.publishTitle} label={manageable ? t.manageButton : t.publishButton} reason={publishReason} wait={pub.isPending}
            onPress={() => ov.open({ kind: "publish", target: target.kind as "basket" | "collection", targetId: target.id, name: target.name })} />
        ) : null}
        {copyOffer ? <Row id={`${id}-copy`} title={t.copyTitle[copyOffer.kind]} label={t.copyButton} reason={copyUrl ? null : t.why.noLink} onPress={() => void copy()} /> : null}
      </ul>
    </Dialog>
  );
}
