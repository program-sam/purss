import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { REPORT_REASON_LABELS } from "@purss/domain";
import type { PublicationReportDTO, SendReportDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Dialog, Field, Icon, Segmented } from "@purss/ui";
import { get, messageOf, post } from "../../api/client.ts";
import { timeAgo } from "../../lib/format.ts";
import { useToasts } from "../../state/toasts.tsx";
import { adminReportsQuery } from "../shared/api.ts";
import { SendReportDialog, SendReportRow } from "../send/AdminSend.tsx";
import { adminSendReportsQuery, useSendAccount } from "../send/send-api.ts";
import type { ReportFilter } from "../shared/api.ts";
import { Loading, LoadFailed } from "../shared/bits.tsx";
import { useStepUp } from "../shared/step-up.tsx";
import { neutraliseLinks } from "../publishing/preview-html.ts";

const t = app.admin.adminReports;

type Pub = PublicationReportDTO["publication"];

/** The reported page as visitors saw it, in a sandboxed frame; take it down with a reason its owner will see, or restore it. */
function PageDialog({ pub, onClose }: { pub: Pub; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const stepUp = useStepUp();
  const q = useQuery({ queryKey: ["feature", "admin", "reported-page", pub.id], queryFn: () => get<{ html: string }>(`/api/admin/publications/${encodeURIComponent(pub.id)}/page`), gcTime: 0, staleTime: 0 });
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function act(action: "takedown" | "restore") {
    setBusy(true); setError("");
    try {
      const out = await stepUp.run(() => post<{ ok: true }>(`/api/admin/publications/${encodeURIComponent(pub.id)}/${action}`, action === "takedown" ? { reason: reason.trim() } : {}));
      if (out) {
        void qc.invalidateQueries({ queryKey: ["feature", "admin", "reports"] });
        toast(action === "takedown" ? t.tookDown(pub.title) : t.restored(pub.title));
        onClose();
      }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  const canTakeDown = !pub.takenDown && reason.trim().length >= 5;
  return (
    <>
      <Dialog title={t.dialogTitle(pub.title)} size="lg" onClose={onClose}
        footer={
          <>
            <Button onClick={onClose}>{app.words.close}</Button>
            {pub.takenDown
              ? <Button variant="primary" disabled={busy} onClick={() => void act("restore")}>{app.words.restore}</Button>
              : <Button variant="danger" disabled={busy || !canTakeDown} onClick={() => void act("takedown")}>{t.takeDown}</Button>}
          </>
        }>
        <p className="hint">{t.collectedBy}<b dir="auto">{pub.curatorName}</b>{t.pageAsVisitors(pub.takenDown || pub.status !== "published" ? t.sawIt : t.seeItNow)}</p>
        {q.isPending ? <Loading /> : null}
        {q.isError ? <LoadFailed error={q.error} what={t.pageName} onRetry={() => void q.refetch()} /> : null}
        {q.data ? <iframe className="fx-frame" title={t.frameTitle(pub.title)} sandbox="" srcDoc={neutraliseLinks(q.data.html)} /> : null}
        {pub.takenDown
          ? <p className="fine">{t.takenDownAt(timeAgo(pub.takenDown.at) || app.words.justNow)}<span dir="auto">{pub.takenDown.reason}</span>{t.restoringNote}</p>
          : (
            <Field label={t.reasonLabel} htmlFor="td-reason" hint={t.reasonHint}>
              <textarea id="td-reason" className="in fx-textarea" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          )}
        {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      </Dialog>
      {stepUp.dialog}
    </>
  );
}

function Row({ report, busy, onDismiss, onOpen }: { report: PublicationReportDTO; busy: boolean; onDismiss: () => void; onOpen: () => void }) {
  const pub = report.publication;
  const outcome = report.resolution === "taken_down" ? app.words.takenDown : report.resolution === "dismissed" ? app.words.dismissed : app.words.open;
  return (
    <li className="fx-row wrap">
      <div className="fx-grow">
        <span><b dir="auto">{pub.title}</b> <span className="tag as-kind">{app.send.admin.reports.pageKind}</span></span>
        <span className="fine">{t.summary(REPORT_REASON_LABELS[report.reason], timeAgo(report.createdAt) || app.words.justNow, pub.openReports)}</span>
        <span className="fx-pub-note" dir="auto">{report.details}</span>
        {report.contact ? <span className="fine">{t.reporter}<span dir="auto">{report.contact}</span></span> : null}
      </div>
      <div className="fx-end">
        <span className={`tag fx-status ${report.resolution ? "draft" : "failed"}`}>{outcome}</span>
        <Button onClick={onOpen}>{t.viewPage}</Button>
        {!report.resolution ? <Button disabled={busy} onClick={onDismiss} aria-label={`Dismiss the report about ${pub.title}`}>{app.words.dismiss}</Button> : null}
      </div>
    </li>
  );
}

/** Reports visitors sent about published pages, and reports about what people sent. Only what was reported is shown, never anything private. */
export function AdminReportsPanel() {
  const qc = useQueryClient();
  const { toast } = useToasts();
  const [filter, setFilter] = useState<ReportFilter>("open");
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<Pub | null>(null);
  const [openSend, setOpenSend] = useState<SendReportDTO | null>(null);
  const q = useQuery(adminReportsQuery(filter));
  const account = useSendAccount();
  const sends = useQuery({ ...adminSendReportsQuery(account, filter === "open" ? "open" : "all"), enabled: !!account });
  const sendRows = (sends.data ?? []).filter((r) => filter !== "taken_down" || r.resolution === "paused");
  // One list, newest first, with each report marked by what it is about.
  const rows = [
    ...(q.data ?? []).map((r) => ({ at: r.createdAt, page: r, send: null as SendReportDTO | null })),
    ...sendRows.map((r) => ({ at: r.createdAt, page: null as PublicationReportDTO | null, send: r })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  async function dismiss(r: PublicationReportDTO) {
    setBusy(r.id);
    try {
      await post(`/api/admin/reports/${encodeURIComponent(r.id)}/dismiss`);
      void qc.invalidateQueries({ queryKey: ["feature", "admin", "reports"] });
      toast(t.dismissed);
    } catch (err) { toast(messageOf(err), { tone: "error" }); } finally { setBusy(null); }
  }
  async function dismissSend(r: SendReportDTO) {
    setBusy(r.id);
    try {
      await post(`/api/admin/send-reports/${encodeURIComponent(r.id)}/dismiss`);
      void qc.invalidateQueries({ queryKey: ["feature", "admin"] });
      toast(app.send.admin.reports.dismissed);
    } catch (err) { toast(messageOf(err), { tone: "error" }); } finally { setBusy(null); }
  }
  return (
    <div className="fx-stack">
      <Segmented<ReportFilter> label="Show reports" value={filter} onChange={setFilter} buttonStyle={{ height: 30, padding: "0 14px" }}
        options={[{ value: "open", label: app.words.open }, { value: "taken_down", label: app.words.takenDown }, { value: "all", label: app.words.recent }]} />
      <p className="fine">{t.intro}</p>
      <p className="fine">{app.send.admin.reports.intro}</p>
      {q.isPending || sends.isPending ? <Loading /> : null}
      {q.isError ? <LoadFailed error={q.error} what={t.reportsName} onRetry={() => void q.refetch()} /> : null}
      {sends.isError ? <LoadFailed error={sends.error} what={app.send.admin.loadFailed} onRetry={() => void sends.refetch()} /> : null}
      {q.data && sends.data && !rows.length ? <p className="state">{filter === "open" ? t.noOpen : filter === "taken_down" ? t.noTakenDown : t.none}</p> : null}
      {rows.length ? (
        <ul className="fx-rows">
          {rows.map((x) => x.page
            ? <Row key={x.page.id} report={x.page} busy={busy === x.page.id} onDismiss={() => void dismiss(x.page!)} onOpen={() => setOpen(x.page!.publication)} />
            : <SendReportRow key={x.send!.id} report={x.send!} busy={busy === x.send!.id} onDismiss={() => void dismissSend(x.send!)} onOpen={() => setOpenSend(x.send!)} />)}
        </ul>
      ) : null}
      {open ? <PageDialog pub={open} onClose={() => setOpen(null)} /> : null}
      {openSend ? <SendReportDialog report={openSend} onClose={() => setOpenSend(null)} /> : null}
    </div>
  );
}
