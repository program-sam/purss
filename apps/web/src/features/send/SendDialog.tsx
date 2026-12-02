import { useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SEND_NOTE_MAX } from "@purss/domain";
import type { SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Dialog, Field, Icon } from "@purss/ui";
import { del, messageOf, post } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { useToasts } from "../../state/toasts.tsx";
import { AddressBox } from "./AddressBox.tsx";
import { SendCard } from "./SendCard.tsx";
import { Why } from "./ShareDialog.tsx";
import { sendPeopleQuery, sendStatusQuery, sendabilityQuery, skeys, useSendAccount } from "./send-api.ts";
import { charactersLeft, copyableLink, looksLikeAddress, requestIdFor, sendFingerprint, sendOffer } from "./send-model.ts";
import type { SendTarget } from "./send-model.ts";
import "./send.css";

const t = app.send.dialog;

/**
 * Send: one thing, to one address, by email, with a note if the person likes. The card shows exactly what goes. It needs a connection and is
 * never kept to send later. One press of Send is one send: a double tap, or trying again after a failure, carries the same request id.
 */
export function SendDialog({ target }: { target: SendTarget }) {
  const ov = useOverlays();
  const qc = useQueryClient();
  const { toast } = useToasts();
  const id = useId();
  const online = !showsSavedCopy(useOfflineStatus());
  const account = useSendAccount();
  const status = useQuery({ ...sendStatusQuery(account), enabled: online && !!account });
  const thing = useQuery({ ...sendabilityQuery(account, target.kind, target.id), enabled: online && !!account });
  const people = useQuery({ ...sendPeopleQuery(account), enabled: online && !!account });
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ id: string; fingerprint: string } | null>(null);
  /** Set the moment Send is pressed, so a second tap in the same instant never starts a second request. */
  const pressed = useRef(false);

  const offer = sendOffer({ online, status: status.data, sendability: thing.data, failed: status.isError || thing.isError });
  const ready = offer.state === "ready" && looksLikeAddress(address) && !busy;
  const copyUrl = copyableLink(thing.data?.card?.url ?? target.copyUrl);
  const left = charactersLeft(note.length, SEND_NOTE_MAX);

  async function submit() {
    if (!ready || pressed.current) return;
    pressed.current = true;
    setBusy(true); setError("");
    request.current = requestIdFor(request.current, sendFingerprint({ kind: target.kind, targetId: target.id, address, note }));
    try {
      await post("/api/sends", { requestId: request.current.id, kind: target.kind, targetId: target.id, address: address.trim(), note: note.trim() || null });
      void qc.invalidateQueries({ queryKey: skeys.people(account) });
      ov.close();
      toast(t.sent);
    } catch (err) { setError(messageOf(err)); setBusy(false); pressed.current = false; }
  }
  async function copy() {
    if (!copyUrl) return;
    try { await navigator.clipboard.writeText(copyUrl); toast(app.send.share.copied); } catch { toast(app.send.share.couldntCopy, { tone: "error" }); }
  }
  /**
   * Forget one address. It resolves, or fails, when the server's answer to the DELETE comes: that is what the address box announces. The list
   * is asked for again afterwards, and only this account's list of remembered addresses; a failure is the address box's to say.
   */
  async function forget(p: SendPersonDTO) {
    try { await del(`/api/sends/people/${encodeURIComponent(p.id)}`); } finally { void qc.invalidateQueries({ queryKey: skeys.people(account) }); }
  }

  const footer = (
    <>
      <Button disabled={!copyUrl} onClick={() => void copy()}><Icon name="copy" size="sm" />{t.copyLink}</Button>
      <Button variant="primary" disabled={!ready} aria-busy={busy || undefined} onClick={() => void submit()}>{busy ? app.words.sending : t.send}</Button>
    </>
  );
  return (
    <Dialog title={t.title} size="md" onClose={ov.close} footer={footer} initialFocus={`[id="${id}-to"]`}>
      <div className="sd">
        {thing.data?.card && offer.state !== "why" ? <SendCard card={thing.data.card} iconUrl={target.iconUrl} />
          : offer.state === "loading" ? <p className="state" role="status"><span className="spin" aria-hidden="true" />{app.words.loading}</p>
            : offer.state === "failed" ? <p className="state note" role="alert"><Icon name="info" /><span>{messageOf(status.error ?? thing.error)}</span><Button onClick={() => { void status.refetch(); void thing.refetch(); }}>{app.words.tryAgain}</Button></p>
              : offer.state === "why" ? <p className="state note"><Why why={offer.why} confirm={() => ov.open({ kind: "settings", tab: "security" })} /></p> : null}
        <Field label={t.to} htmlFor={`${id}-to`} hint={t.toHint}>
          <AddressBox id={`${id}-to`} value={address} onChange={setAddress} people={people.data?.people ?? []} onForget={forget} disabled={busy} />
        </Field>
        <Field label={app.words.noteOptional} htmlFor={`${id}-note`} hint={t.noteHint}>
          <textarea id={`${id}-note`} className="in sd-note" rows={3} maxLength={SEND_NOTE_MAX} value={note} disabled={busy} autoComplete="off" onChange={(e) => setNote(e.target.value)} aria-describedby={left !== null ? `${id}-left` : undefined} />
          {left !== null ? <p className="sd-left" id={`${id}-left`} role="status">{t.charactersLeft(left)}</p> : null}
        </Field>
        {status.data?.replyTo ? <p className="sd-forward"><Icon name="info" size="sm" /><span>{t.disclosure.before}<bdi>{status.data.replyTo}</bdi>{t.disclosure.after}</span></p> : null}
        {!online ? <p className="state note" role="status"><Icon name="info" /><span>{t.offline}</span></p> : null}
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </div>
    </Dialog>
  );
}
