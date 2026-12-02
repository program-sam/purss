import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { REPORT_REASON_LABELS, SEND_REPORT_REASONS } from "@purss/domain";
import type { BasketDTO, ManualKeepResult, ReceivedCardDTO, ReportReason } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Dialog, Field, Icon, SelectInput, TextInput } from "@purss/ui";
import { ApiError, messageOf, post, del } from "../../api/client.ts";
import { keys, refreshPurss } from "../../api/queries.ts";
import { keptMessage } from "../../dialogs/KeepPage.tsx";
import { useNav } from "../../nav.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { usePurss } from "../../state/purss.tsx";
import { useToasts } from "../../state/toasts.tsx";
import { Loading, LoadFailed } from "../shared/bits.tsx";
import { SendCard } from "./SendCard.tsx";
import { receivedCardQuery, skeys, useSendAccount } from "./send-api.ts";
import { cardAction, copyableLink } from "./send-model.ts";
import "./send.css";

const t = app.send.received;
const NEW = "__new";

type Step = "main" | "keep" | "block" | "report";

/** Who sent it: their name and the address it came from, both written by them or taken from their account, so both are isolated for their own direction. */
function From({ sender }: { sender: ReceivedCardDTO["sender"] }) {
  return (
    <p className="rc-from">
      <span className="lbl">{t.from}</span>
      <span><b dir="auto"><bdi>{sender.name}</bdi></b> <bdi dir="ltr" className="addr">{sender.address}</bdi></span>
    </p>
  );
}

/** Choose the basket to keep a card's link in. The link is kept the ordinary way, by this person's own request. */
function KeepStep({ card, onDone, onBack }: { card: ReceivedCardDTO; onDone: () => void; onBack: () => void }) {
  const ws = usePurss();
  const qc = useQueryClient();
  const nav = useNav();
  const { toast } = useToasts();
  const [choice, setChoice] = useState<string>(ws.data.baskets[0]?.id ?? NEW);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function keep() {
    setBusy(true); setError("");
    try {
      let basketId = choice;
      let basketName = ws.basketById.get(choice)?.name ?? "";
      if (choice === NEW) {
        if (!name.trim()) { setError(app.words.nameTheNewBasketFirst); setBusy(false); return; }
        const b = await post<BasketDTO>("/api/baskets", { name: name.trim(), captureMode: "metadata" });
        basketId = b.id; basketName = b.name;
      }
      const out = await post<ManualKeepResult>(`/api/sends/cards/${encodeURIComponent(card.id)}/keep`, { basketId });
      refreshPurss(qc);
      void qc.invalidateQueries({ queryKey: skeys.all });
      void qc.invalidateQueries({ queryKey: keys.notifications });
      onDone();
      toast(keptMessage(out, basketName), { actions: [{ label: app.words.open, onSelect: () => nav.go({ t: "b", id: basketId }, { item: out.itemId }) }] });
    } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  return (
    <div className="rc-step">
      <Field label={t.keepIn} htmlFor="rc-basket">
        <SelectInput id="rc-basket" value={choice} onChange={(e) => setChoice(e.target.value)} autoFocus>
          {ws.data.baskets.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          <option value={NEW}>{t.newBasket}</option>
        </SelectInput>
        {choice === NEW ? <TextInput aria-label={t.basketName} placeholder={app.words.nameYourBasket} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /> : null}
      </Field>
      <p className="fine">{t.keepHint}</p>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row"><Button variant="primary" disabled={busy} onClick={() => void keep()}>{app.words.keep}</Button><Button onClick={onBack}>{app.words.cancel}</Button></div>
    </div>
  );
}

function BlockStep({ card, busy, error, onConfirm, onBack }: { card: ReceivedCardDTO; busy: boolean; error: string; onConfirm: () => void; onBack: () => void }) {
  return (
    <div className="rc-step" role="group" aria-labelledby="rc-block-h">
      <h3 id="rc-block-h">{t.blockForm.title(card.sender.name)}</h3>
      <p className="fine">{t.blockForm.body}</p>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row"><Button variant="danger" disabled={busy} onClick={onConfirm}>{t.blockForm.confirm}</Button><Button onClick={onBack}>{app.words.cancel}</Button></div>
    </div>
  );
}

function ReportStep({ busy, error, onSubmit, onBack }: { busy: boolean; error: string; onSubmit: (reason: ReportReason, details: string) => void; onBack: () => void }) {
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [details, setDetails] = useState("");
  return (
    <div className="rc-step" role="group" aria-labelledby="rc-report-h">
      <h3 id="rc-report-h">{t.reportForm.title}</h3>
      <fieldset className="field"><legend className="lbl" style={{ marginBottom: 6 }}>{t.reportForm.reasons}</legend>
        <div className="radiolist rc-reasons">
          {SEND_REPORT_REASONS.map((r) => (
            <label key={r} className="rl"><input type="radio" name="rc-reason" checked={reason === r} onChange={() => setReason(r)} /><span className="radio" aria-hidden="true" />{REPORT_REASON_LABELS[r]}</label>
          ))}
        </div>
      </fieldset>
      <Field label={t.reportForm.details} htmlFor="rc-details">
        <textarea id="rc-details" className="in fx-textarea" rows={3} maxLength={1000} value={details} onChange={(e) => setDetails(e.target.value)} />
      </Field>
      <p className="fine">{t.reportForm.detailsHint}</p>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row"><Button variant="primary" disabled={busy || !reason} onClick={() => reason && onSubmit(reason, details.trim())}>{t.reportForm.submit}</Button><Button onClick={onBack}>{app.words.cancel}</Button></div>
    </div>
  );
}

/**
 * What someone sent to this person, opened from the bell (or a phone's notification, which carries only the card's id). It shows who sent it by
 * name and address, their note and the card; Keep (or Follow, for a source) and Open original are the two things to do with it, and
 * Remove, Block sender and Report are quieter. Nothing is done to anything until the person does it.
 */
export function SentCardDialog({ id }: { id: string }) {
  const ov = useOverlays();
  const qc = useQueryClient();
  const { toast } = useToasts();
  const account = useSendAccount();
  const q = useQuery({ ...receivedCardQuery(account, id), enabled: !!account });
  const [step, setStep] = useState<Step>("main");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const card = q.data;
  // The popup opens before the card has arrived; once it has, the main button takes focus.
  const arrived = !!card;
  useEffect(() => { if (arrived) document.getElementById("rc-first")?.focus(); }, [arrived]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: skeys.all });
    void qc.invalidateQueries({ queryKey: keys.notifications });
    void qc.invalidateQueries({ queryKey: keys.bootstrap });
  };
  /** Run a change to the card; when it is done the popup closes with a word about it. */
  async function run(change: () => Promise<unknown>, done: string) {
    setBusy(true); setError("");
    try { await change(); refresh(); ov.close(); toast(done); } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  const handled = () => { void post(`/api/sends/cards/${encodeURIComponent(id)}/handle`).then(refresh, () => undefined); };

  const gone = q.isError && q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 410);
  const url = card ? copyableLink(card.card.url) : null;
  const action = card ? cardAction(card.card) : null;
  const follow = () => card && ov.open({ kind: "add-source", url: card.card.followAddress ?? undefined, entry: "shared-link", lookup: true, cardId: id });
  const hasSourceToFollow = !!card && card.card.kind === "item" && !!card.card.followAddress;

  return (
    <Dialog title={t.title} size="md" onClose={ov.close} footer={<Button onClick={ov.close}>{app.words.close}</Button>} initialFocus="#rc-first">
      {q.isPending ? <Loading /> : null}
      {gone ? <p className="state note" role="status"><Icon name="info" /><span>{t.gone}</span></p> : null}
      {q.isError && !gone ? <LoadFailed error={q.error} what={t.loadFailed} onRetry={() => void q.refetch()} /> : null}
      {card ? (
        <div className="rc">
          <From sender={card.sender} />
          {card.note ? <blockquote className="rc-note"><span className="lbl">{t.theirNote}</span><span className="rc-note-t" dir="auto">{card.note}</span></blockquote> : null}
          <SendCard card={card.card} headingLevel={3} onSource={hasSourceToFollow ? follow : undefined} />
          {step === "main" ? (
            <>
              <div className="rc-acts">
                {action === "keep" ? <Button id="rc-first" variant="primary" onClick={() => setStep("keep")}>{app.words.keep}</Button> : null}
                {action === "follow" ? <Button id="rc-first" variant="primary" aria-haspopup="dialog" onClick={follow}>{app.words.follow}</Button> : null}
                {url ? <a id={action ? undefined : "rc-first"} className="btn" href={url} target="_blank" rel="noopener noreferrer" onClick={handled}>{app.words.openOriginal}<Icon name="ext" size="sm" /></a> : null}
              </div>
              <div className="rc-links" role="group" aria-label={t.tools}>
                <button type="button" className="link" disabled={busy} onClick={() => void run(() => del(`/api/sends/cards/${encodeURIComponent(id)}`), t.removed)}>{t.remove}</button>
                {card.canBlock ? <button type="button" className="link" onClick={() => { setError(""); setStep("block"); }}>{t.block}</button> : null}
                {card.canReport ? <button type="button" className="link" onClick={() => { setError(""); setStep("report"); }}>{t.report}</button> : null}
              </div>
              {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
            </>
          ) : null}
          {step === "keep" ? <KeepStep card={card} onDone={() => { refresh(); ov.close(); }} onBack={() => setStep("main")} /> : null}
          {step === "block" ? <BlockStep card={card} busy={busy} error={error} onBack={() => setStep("main")} onConfirm={() => void run(() => post(`/api/sends/cards/${encodeURIComponent(id)}/block`), t.blockForm.done(card.sender.name))} /> : null}
          {step === "report" ? <ReportStep busy={busy} error={error} onBack={() => setStep("main")} onSubmit={(reason, details) => void run(() => post(`/api/sends/cards/${encodeURIComponent(id)}/report`, { reason, details }), t.reportForm.done)} /> : null}
        </div>
      ) : null}
    </Dialog>
  );
}
