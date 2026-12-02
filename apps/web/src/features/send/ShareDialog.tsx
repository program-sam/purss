import { useId } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { app } from "@purss/translations/app";
import { Button, Dialog, Icon } from "@purss/ui";
import { messageOf } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { useToasts } from "../../state/toasts.tsx";
import { publicationForQuery } from "../shared/api.ts";
import { sendOffer, copyableLink } from "./send-model.ts";
import type { SendOffer, SendTarget, ShareTarget, WhyKey } from "./send-model.ts";
import { sendStatusQuery, sendabilityQuery, useSendAccount } from "./send-api.ts";
import "./send.css";

const t = app.send.share;

/** What a row says when its option applies but can't be used now. `confirm` opens Settings where the address is confirmed. */
export function Why({ why, confirm }: { why: WhyKey; confirm?: () => void }) {
  return (
    <span className="sh-why"><Icon name="info" size="sm" /><span>{t.why[why]}</span>{why === "unconfirmed" && confirm ? <> <button type="button" className="link" onClick={confirm}>{t.confirmAddress}</button></> : null}</span>
  );
}

function Row({ title, blurb, children, id }: { title: string; blurb: ReactNode; children?: ReactNode; id: string }) {
  return (
    <li className="sh-row" aria-labelledby={`${id}-t`}>
      <div className="sh-grow"><b id={`${id}-t`}>{title}</b><span className="fine" id={`${id}-d`}>{blurb}</span></div>
      {children ? <div className="sh-end">{children}</div> : null}
    </li>
  );
}

/**
 * Share…: one small chooser for what can be done with a thing. Send is private (one person, by email); Publish is public (a basket or a
 * collection becomes a page anyone can read); Copy link is the address. Only the options that apply show, and one that applies but
 * can't be used says why in a sentence.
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
  const name = isPage ? publication?.title ?? target.name : target.name;

  const sendTarget: SendTarget | null = isPage
    ? publication ? { kind: "publication", id: publication.id, name: publication.title, copyUrl, iconUrl: null } : null
    : own ? { kind: own.kind, id: own.id, name: own.name, copyUrl, iconUrl: own.iconUrl } : null;

  async function copy() {
    if (!copyUrl) return;
    try { await navigator.clipboard.writeText(copyUrl); toast(t.copied); } catch { toast(t.couldntCopy, { tone: "error" }); }
  }
  const retry = () => { void status.refetch(); if (isPage) void pub.refetch(); if (asked) void send.refetch(); };

  const blurbOfSend = offer.state === "why" ? <Why why={offer.why} confirm={() => ov.open({ kind: "settings", tab: "security" })} />
    : offer.state === "failed" ? <span className="sh-why"><Icon name="info" size="sm" /><span>{messageOf(status.error ?? send.error ?? pub.error)}</span></span>
      : offer.state === "loading" ? t.checking : t.sendBlurb;
  const manageable = isPage && !!publication && publication.status === "published";
  const publishBlocked = isPage && pub.data && !publication ? pub.data.blocked : null;

  return (
    <Dialog title={t.title} size="md" onClose={ov.close} footer={<Button onClick={ov.close}>{app.words.close}</Button>}>
      <p className="hint">{t.about} <span className="sh-name" dir="auto">{name}</span></p>
      <ul className="sh-list" aria-label={t.title}>
        <Row id={`${id}-send`} title={t.sendTitle} blurb={blurbOfSend}>
          {offer.state === "failed" ? <Button onClick={retry}>{app.words.tryAgain}</Button> : null}
          <Button disabled={offer.state !== "ready" || !sendTarget} aria-describedby={`${id}-send-d`} onClick={() => sendTarget && ov.open({ kind: "send", target: sendTarget })}>{t.sendButton}</Button>
        </Row>
        {isPage ? (
          <Row id={`${id}-pub`} title={t.publishTitle}
            blurb={publishBlocked ? <span className="sh-why"><Icon name="lock" size="sm" /><span>{publishBlocked}</span></span> : pub.isPending && online ? t.checking : manageable ? t.publishedBlurb : t.publishBlurb}>
            <Button disabled={!!publishBlocked || (pub.isPending && online) || !online} aria-describedby={`${id}-pub-d`}
              onClick={() => ov.open({ kind: "publish", target: target.kind as "basket" | "collection", targetId: target.id, name: target.name })}>{manageable ? t.manageButton : t.publishButton}</Button>
          </Row>
        ) : null}
        {copyUrl ? (
          <Row id={`${id}-copy`} title={t.copyTitle} blurb={isPage ? t.copyBlurb.page : t.copyBlurb[target.kind as "item" | "source"]}>
            <Button aria-describedby={`${id}-copy-d`} onClick={() => void copy()}><Icon name="copy" size="sm" />{t.copyButton}</Button>
          </Row>
        ) : null}
      </ul>
    </Dialog>
  );
}
