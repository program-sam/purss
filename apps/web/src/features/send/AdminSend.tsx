import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { REPORT_REASON_LABELS } from "@purss/domain";
import type { AdminSendOverview, SendHoldCleared, SendReportDTO, SendSenderCountsDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Check, Dialog, Field, Icon } from "@purss/ui";
import { messageOf, post } from "../../api/client.ts";
import { dateTime, formatCount, timeAgo } from "../../lib/format.ts";
import { useToasts } from "../../state/toasts.tsx";
import { Facts, Loading, LoadFailed, Section } from "../shared/bits.tsx";
import { useStepUp } from "../shared/step-up.tsx";
import { SendCard } from "./SendCard.tsx";
import { adminSendQuery, skeys, useSendAccount } from "./send-api.ts";
import "./send.css";

const t = app.send.admin;

/** Pause one sender, with the reason kept beside the pause. Asks for a recent sign-in, like the other changes an administrator makes. */
export function PauseDialog({ accountId, name, onClose, onDone }: { accountId: string; name: string; onClose: () => void; onDone?: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function pause() {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => post<{ ok: true }>(`/api/admin/sends/senders/${encodeURIComponent(accountId)}/pause`, { reason: reason.trim() }));
      if (out) {
        void qc.invalidateQueries({ queryKey: ["feature", "admin"] });
        onDone?.();
        onClose();
        toast(t.pause.done(name));
      }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <>
      <Dialog title={t.pause.title(name)} size="sm" onClose={onClose} initialFocus="#sp-reason"
        footer={<><Button onClick={onClose}>{app.words.cancel}</Button><Button variant="danger" disabled={busy || reason.trim().length < 3} onClick={() => void pause()}>{t.pause.confirm}</Button></>}>
        <Field label={t.pause.reason} htmlFor="sp-reason" hint={t.pause.reasonHint}>
          <textarea id="sp-reason" className="in fx-textarea" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

/** What an administrator reads of a report about something sent: the card as it was reported, their note, who sent it and what the reporter wrote. */
export function SendReportDialog({ report, onClose }: { report: SendReportDTO; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const [pausing, setPausing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const r = t.reports;
  async function dismiss() {
    setBusy(true); setError("");
    try {
      await post(`/api/admin/send-reports/${encodeURIComponent(report.id)}/dismiss`);
      void qc.invalidateQueries({ queryKey: ["feature", "admin"] });
      toast(r.dismissed);
      onClose();
    } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  const canPause = !!report.sender.accountId && !report.sender.paused;
  return (
    <>
      <Dialog title={r.dialogTitle} size="lg" onClose={onClose}
        footer={
          <>
            <Button onClick={onClose}>{app.words.close}</Button>
            {!report.resolvedAt ? <Button disabled={busy} onClick={() => void dismiss()}>{app.words.dismiss}</Button> : null}
            {canPause ? <Button variant="danger" onClick={() => setPausing(true)}>{r.pauseSender}</Button> : null}
          </>
        }>
        <div className="as-rep" style={{ display: "grid", gap: 14 }}>
          <SendCard card={report.card} headingLevel={3} />
          <dl>
            <div><dt>{r.reasonLabel}</dt><dd>{REPORT_REASON_LABELS[report.reason]}</dd></div>
            {report.details ? <div><dt>{r.details}</dt><dd dir="auto">{report.details}</dd></div> : null}
            <div><dt>{r.reportedBy}</dt><dd>{report.via === "card" ? r.byCard : r.byEmail}</dd></div>
            <div><dt>{r.sentBy}</dt><dd><b dir="auto"><bdi>{report.sender.name}</bdi></b> <bdi dir="ltr">{report.sender.address}</bdi></dd></div>
            {report.note ? <div><dt>{r.note}</dt><dd dir="auto">{report.note}</dd></div> : null}
          </dl>
          <p className="fine">{report.sender.accountId ? (report.sender.paused ? r.senderPaused : r.openReports(report.sender.openReports)) : r.senderGone}</p>
          {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
        </div>
      </Dialog>
      {pausing && report.sender.accountId ? <PauseDialog accountId={report.sender.accountId} name={report.sender.name} onClose={() => setPausing(false)} onDone={onClose} /> : null}
    </>
  );
}

/** A report about something sent, as a row of the reports list. */
export function SendReportRow({ report, onOpen, onDismiss, busy }: { report: SendReportDTO; onOpen: () => void; onDismiss: () => void; busy: boolean }) {
  const r = t.reports;
  const outcome = report.resolution === "paused" ? r.paused : report.resolution === "dismissed" ? app.words.dismissed : app.words.open;
  return (
    <li className="fx-row wrap">
      <div className="fx-grow">
        <span><b dir="auto">{report.card.title}</b> <span className="tag as-kind">{r.kind}</span></span>
        <span className="fine">{r.summary(REPORT_REASON_LABELS[report.reason], timeAgo(report.createdAt) || app.words.justNow, report.sender.name)}</span>
        {report.details ? <span className="fx-pub-note" dir="auto">{report.details}</span> : null}
      </div>
      <div className="fx-end">
        <span className={`tag fx-status ${report.resolution ? "draft" : "failed"}`}>{outcome}</span>
        <Button onClick={onOpen} aria-label={r.viewOne(report.card.title)}>{r.view}</Button>
        {!report.resolution ? <Button disabled={busy} onClick={onDismiss} aria-label={r.dismissOne(report.card.title)}>{app.words.dismiss}</Button> : null}
      </div>
    </li>
  );
}

function Hold({ hold }: { hold: NonNullable<AdminSendOverview["hold"]> }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function clear() {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => post<SendHoldCleared>("/api/admin/sends/hold/clear"));
      if (out) {
        void qc.invalidateQueries({ queryKey: skeys.admin });
        const { messages, suppressions } = out.dropped;
        toast(messages || suppressions ? t.hold.clearedDropped(messages, suppressions) : t.hold.cleared);
      }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return (
    <div className="as-warn" role="group" aria-labelledby="as-hold-h">
      <p><Icon name="alert" /><span><b id="as-hold-h">{t.hold.title}</b>. {t.hold.reasons[hold.reason]} {t.hold.since(dateTime(hold.since))}</span></p>
      <p><span>{t.hold.warning}</span></p>
      {hold.reason === "key_changed" || hold.reason === "key_missing" ? <p><span>{t.hold.keyChanged}</span></p> : <p><span>{t.hold.restored}</span></p>}
      <Check checked={ack} onChange={setAck}>{t.hold.ack}</Check>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row"><Button variant="primary" disabled={!ack || busy} onClick={() => void clear()}>{t.hold.clear}</Button></div>
      {stepUp.dialog}
    </div>
  );
}

function Senders({ senders }: { senders: SendSenderCountsDTO[] }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const [pausing, setPausing] = useState<SendSenderCountsDTO | null>(null);
  const [error, setError] = useState("");
  const s = t.senders;
  async function resume(x: SendSenderCountsDTO) {
    setError("");
    try {
      const out = await stepUp.run(() => post<{ ok: true }>(`/api/admin/sends/senders/${encodeURIComponent(x.accountId)}/resume`));
      if (out) { void qc.invalidateQueries({ queryKey: skeys.admin }); toast(s.resumed(x.name ?? x.email ?? s.unknown)); }
    } catch (err) { setError(messageOf(err)); }
  }
  if (!senders.length) return <p className="state">{s.none}</p>;
  return (
    <>
      <div className="fx-scroll">
        <table className="fx-tbl" aria-label={s.title}>
          <thead>
            <tr>
              <th scope="col">{s.sender}</th><th scope="col" className="num">{s.last24}</th><th scope="col" className="num">{s.total}</th><th scope="col" className="num">{s.newAddresses}</th>
              <th scope="col" className="num">{s.reports}</th><th scope="col" className="num">{s.refusals}</th><th scope="col" className="num">{s.optOuts}</th><th scope="col">{s.state}</th>
            </tr>
          </thead>
          <tbody>
            {senders.map((x) => {
              const who = x.name ?? x.email ?? s.unknown;
              return (
                <tr key={x.accountId}>
                  <th scope="row"><bdi dir="auto">{who}</bdi>{x.name && x.email ? <><br /><span className="fine" dir="ltr">{x.email}</span></> : null}</th>
                  <td className="num">{formatCount(x.sends24h)}</td><td className="num">{formatCount(x.sendsTotal)}</td><td className="num">{formatCount(x.newAddresses)}</td>
                  <td className="num">{formatCount(x.reports)}</td><td className="num">{formatCount(x.refusals)}</td><td className="num">{formatCount(x.optOuts)}</td>
                  <td className="wrap">
                    {x.paused ? <span className="tag warn" title={x.paused.reason}>{s.paused(x.paused.reason)}</span> : <span className="tag fx-status ok">{s.active}</span>}{" "}
                    {x.paused ? <Button onClick={() => void resume(x)} aria-label={s.resumeOne(who)}>{s.resume}</Button> : <Button onClick={() => setPausing(x)} aria-label={s.pauseOne(who)}>{s.pause}</Button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      {pausing ? <PauseDialog accountId={pausing.accountId} name={pausing.name ?? pausing.email ?? s.unknown} onClose={() => setPausing(null)} /> : null}
      {stepUp.dialog}
    </>
  );
}

/** Administration → Send: whether Send is on, the hold with its warning, the queue and its health, and each sender's counts with Pause and Resume. Never what was sent. */
export function AdminSendPanel() {
  const account = useSendAccount();
  const q = useQuery({ ...adminSendQuery(account), enabled: !!account });
  if (q.isPending) return <Loading />;
  if (q.isError) return <LoadFailed error={q.error} what={t.loadFailed} onRetry={() => void q.refetch()} />;
  const o = q.data;
  const health = o.health.status === "ok" ? t.status.healthOk : o.health.status === "failing" ? t.status.healthFailing : t.status.healthUnchecked;
  return (
    <div className="fx-stack">
      <Section title={t.status.title} hint={t.status.hint}>
        {o.hold ? <Hold hold={o.hold} /> : null}
        {!o.enabled ? <p className="state note"><Icon name="info" /><span>{t.status.offNote}</span></p> : null}
        {o.enabled && !o.mailConfigured ? <p className="state note"><Icon name="info" /><span>{t.status.noMail}</span></p> : null}
        <Facts items={[
          { label: t.status.title, value: o.enabled && !o.hold ? t.status.on : t.status.off },
          { label: t.status.health, value: health },
          { label: t.status.queue, value: t.status.waiting(o.queue.waiting) },
        ]} />
        {o.health.status === "failing" && o.health.lastError ? <p className="fx-err">{t.status.lastError(o.health.lastError)}</p> : null}
        {o.queue.oldest ? <p className="fine">{t.status.oldest(timeAgo(o.queue.oldest) || app.words.justNow)}</p> : null}
      </Section>
      <Section title={t.senders.title} hint={t.senders.hint}><Senders senders={o.senders} /></Section>
    </div>
  );
}
