import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { app } from "@purss/translations/app";
import { Button, Dialog } from "@purss/ui";
import { messageOf } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { useToasts } from "../../state/toasts.tsx";
import { publicationForQuery } from "../shared/api.ts";
import { sendOffer, copyableLink } from "./send-model.ts";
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
 * Share: one small chooser for what can be done with a thing. Send is private (one person, by email); Publish is public (a basket or a
 * collection becomes a page anyone can read); Copy link is the address. Only the options that apply show.
 */
export function ShareDialog({ target }: { target: ShareTarget }) {
  const ov = useOverlays();
  const { toast } = useToasts();
  const id = useId();
  const online = !showsSavedCopy(useOfflineStatus());
  const isPage = target.kind === "basket" || target.kind === "collection";

  // A basket or collection is sent as its published page, so its page comes first.
  const pub = useQuery({ ...publicationForQuery(isPage ? target.kind as "basket" | "collection" : "basket", target.id), enabled: isPage && online });
  const publication = pub.data?.publication ?? null;
  const askKind = isPage ? "publication" : target.kind as "item" | "source";
  const askId = isPage ? publication?.id ?? "" : target.id;
  const asked = online && (!isPage || !!publication);
  const account = useSendAccount();
  const status = useQuery({ ...sendStatusQuery(account), enabled: online && !!account });
  const send = useQuery({ ...sendabilityQuery(account, askKind, askId), enabled: asked && !!account });

  const offer: SendOffer = sendOffer({
    online, status: status.data, failed: status.isError || send.isError || pub.isError,
    sendability: isPage && pub.isPending && online ? undefined : isPage && !publication ? null : send.data,
  });
  const live = !!publication && publication.status === "published" && !publication.problem && !publication.takenDown;
  const own = target.kind === "item" || target.kind === "source" ? target : null;
  const copyUrl = own ? copyableLink(own.copyUrl) : live ? copyableLink(publication?.publicUrl) : null;

  const sendTarget: SendTarget | null = isPage
    ? publication ? { kind: "publication", id: publication.id, name: publication.title, copyUrl, iconUrl: null } : null
    : own ? { kind: own.kind, id: own.id, name: own.name, copyUrl, iconUrl: own.iconUrl } : null;

  async function copy() {
    if (!copyUrl) return;
    try { await navigator.clipboard.writeText(copyUrl); toast(t.copied); } catch { toast(t.couldntCopy, { tone: "error" }); }
  }

  const sendReason = offer.state === "why" ? t.why[offer.why] : offer.state === "failed" ? messageOf(status.error ?? send.error ?? pub.error) : null;
  const manageable = isPage && !!publication && publication.status === "published";
  const publishReason = !isPage ? null : !online ? t.why.offline : pub.data && !publication ? pub.data.blocked : null;

  return (
    <Dialog title={t.title} size="md" onClose={ov.close} initialFocus="dialog">
      <ul className="sh-list" aria-label={t.title}>
        <Row id={`${id}-send`} title={t.sendTitle} label={t.sendButton} reason={sendReason} wait={offer.state === "loading" || !sendTarget}
          onPress={() => sendTarget && ov.open({ kind: "send", target: sendTarget })} />
        {isPage ? (
          <Row id={`${id}-pub`} title={t.publishTitle} label={manageable ? t.manageButton : t.publishButton} reason={publishReason} wait={pub.isPending}
            onPress={() => ov.open({ kind: "publish", target: target.kind as "basket" | "collection", targetId: target.id, name: target.name })} />
        ) : null}
        {copyUrl ? <Row id={`${id}-copy`} title={isPage ? t.copyTitle.published : t.copyTitle.original} label={t.copyButton} onPress={() => void copy()} /> : null}
      </ul>
    </Dialog>
  );
}
