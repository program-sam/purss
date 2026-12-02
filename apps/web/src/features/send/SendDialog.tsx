import { useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SEND_NOTE_MAX } from "@purss/domain";
import type { SendPeopleDTO, SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Dialog, Field, Icon } from "@purss/ui";
import { del, messageOf, post } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { sameSession } from "../../state/session-change.ts";
import { useToasts } from "../../state/toasts.tsx";
import { AddressBox } from "./AddressBox.tsx";
import { SendCard } from "./SendCard.tsx";
import { sendPeopleQuery, sendStatusQuery, sendabilityQuery, skeys, useSendAccount } from "./send-api.ts";
import { charactersLeft, copyableLink, looksLikeAddress, requestIdFor, sendFingerprint, sendOffer, withoutPerson } from "./send-model.ts";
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
    const here = sameSession();
    setBusy(true); setError("");
    request.current = requestIdFor(request.current, sendFingerprint({ kind: target.kind, targetId: target.id, address, note }));
    try {
      await post("/api/sends", { requestId: request.current.id, kind: target.kind, targetId: target.id, address: address.trim(), note: note.trim() || null });
      void qc.invalidateQueries({ queryKey: skeys.people(account) });
      // The account may have changed while the request was out: the popup is gone and what is open now is someone else's.
      if (!here()) return;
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
    try {
      await del(`/api/sends/people/${encodeURIComponent(p.id)}`);
      // It is gone now: the rows show that at once, whether or not asking for the list again works.
      qc.setQueryData(skeys.people(account), (data: SendPeopleDTO | undefined) => withoutPerson(data, p.id));
    } finally { void qc.invalidateQueries({ queryKey: skeys.people(account) }); }
  }

  const reason = offer.state === "why" ? app.send.share.why[offer.why] : offer.state === "failed" ? messageOf(status.error ?? thing.error) : null;
  const footer = (
    <>
      <Button disabled={!copyUrl} onClick={() => void copy()}>{t.copyLink}</Button>
      <Button variant="primary" disabled={!ready && !reason} aria-disabled={!ready && reason ? true : undefined} title={reason ?? undefined} aria-description={reason ?? undefined}
        aria-busy={busy || undefined} onClick={() => { if (ready) void submit(); }}>{t.send}</Button>
    </>
  );
  return (
    <Dialog title={t.title} size="md" onClose={ov.close} footer={footer} initialFocus={`[id="${id}-to"]`}>
      <div className="sd">
        {thing.data?.card && offer.state !== "why" ? <SendCard card={thing.data.card} iconUrl={target.iconUrl} /> : null}
        <Field label={t.to} htmlFor={`${id}-to`}>
          <AddressBox id={`${id}-to`} value={address} onChange={setAddress} people={people.data?.people ?? []} onForget={forget} disabled={busy} />
        </Field>
        <Field label={t.note} htmlFor={`${id}-note`}>
          <textarea id={`${id}-note`} className="in sd-note" rows={3} maxLength={SEND_NOTE_MAX} placeholder={t.notePlaceholder} value={note} disabled={busy} autoComplete="off" onChange={(e) => setNote(e.target.value)} aria-describedby={left !== null ? `${id}-left` : undefined} />
          {left !== null ? <p className="sd-left" id={`${id}-left`} role="status">{left}</p> : null}
        </Field>
        <p className="sd-seen">{t.seen}</p>
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </div>
    </Dialog>
  );
}
