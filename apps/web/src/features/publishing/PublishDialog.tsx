import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CUSTOM_CSS_GUIDE_URL, MAX_CUSTOM_CSS } from "@purss/domain";
import type { PublicationDTO, PublicationLayout, PublicationPreview, PublicationTarget } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Check, Dialog, Field, Icon, Segmented, TextInput } from "@purss/ui";
import { del, get, messageOf, post, put } from "../../api/client.ts";
import { useSession } from "../../api/hooks.ts";
import { useToasts } from "../../state/toasts.tsx";
import { fkeys, publicationForQuery } from "../shared/api.ts";
import { Loading, LoadFailed } from "../shared/bits.tsx";
import { LinkRow } from "./LinkRow.tsx";
import { NotesDialog } from "./NotesDialog.tsx";
import { neutraliseLinks } from "./preview-html.ts";

const t = app.publishing.publishDialog;

const NEVER_SHOWN = t.neverShown;

/** The name shown, a description, search listing, the layout and custom CSS. A new publication starts private; nothing is public until it is reviewed and published. */
function Settings({ kind, id, publication, onSaved, onCancel }: { kind: PublicationTarget; id: string; publication: PublicationDTO | null; onSaved: (s: PublicationDTO) => void; onCancel: () => void }) {
  const qc = useQueryClient();
  const [curator, setCurator] = useState(publication?.curatorName ?? "");
  const [description, setDescription] = useState(publication?.description ?? "");
  const [listed, setListed] = useState(publication?.listed ?? false);
  const [listAck, setListAck] = useState(false);
  const [layout, setLayout] = useState<PublicationLayout>(publication?.layout ?? "list");
  const [css, setCss] = useState(publication?.customCss ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const listingNow = publication?.status === "published" && listed && !publication.listed;
  const ready = curator.trim().length > 0 && (!listingNow || listAck);
  async function save() {
    setBusy(true); setError("");
    try {
      const out = await put<PublicationDTO>(`/api/publications/for/${kind}/${encodeURIComponent(id)}`, { curatorName: curator.trim(), description: description.trim() || null, listed, layout, customCss: css.trim() || null, ...(listingNow ? { confirmListed: true } : {}) });
      void qc.invalidateQueries({ queryKey: fkeys.publications });
      onSaved(out);
    } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  return (
    <>
      <Field label={t.settings.authorLabel} htmlFor="pub-curator">
        <TextInput id="pub-curator" value={curator} onChange={(e) => setCurator(e.target.value)} maxLength={60} autoComplete="off" />
      </Field>
      <Field label={t.settings.descriptionLabel} htmlFor="pub-desc">
        <textarea id="pub-desc" className="in fx-textarea" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} rows={2} />
      </Field>
      <div className="field">
        <Check checked={listed} onChange={(v) => { setListed(v); setListAck(false); }}>{t.settings.listedLabel}</Check>
      </div>
      {listingNow ? (
        <div className="fx-confirm">
          <p><Icon name="alert" /><span>{t.settings.listedWarning}</span></p>
          <Check checked={listAck} onChange={setListAck}>{t.settings.listedAck}</Check>
        </div>
      ) : null}
      <div className="field">
        <span className="lbl" id="pub-layout">{t.settings.layoutLabel}</span>
        <Segmented<PublicationLayout> labelledBy="pub-layout" value={layout} onChange={setLayout} buttonStyle={{ height: 30, padding: "0 14px" }}
          options={[{ value: "list", label: t.settings.layoutList }, { value: "cards", label: t.settings.layoutCards }]} />
      </div>
      <details className="fx-details" open={!!publication?.customCss}><summary>{t.settings.advanced}</summary>
        <Field label={t.settings.customCssLabel} htmlFor="pub-css" hint={<a href={CUSTOM_CSS_GUIDE_URL} target="_blank" rel="noopener noreferrer">{t.settings.customCssReference}</a>}>
          <textarea id="pub-css" className="in fx-textarea fx-css" value={css} onChange={(e) => setCss(e.target.value)} maxLength={MAX_CUSTOM_CSS} rows={8} spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        </Field>
      </details>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row">
        <Button variant="primary" disabled={!ready || busy} onClick={() => void save()}>{publication ? app.words.save : t.settings.nextReview}</Button>
        <Button onClick={onCancel}>{app.words.cancel}</Button>
      </div>
    </>
  );
}

/** Exactly what visitors will see, what of the person's own becomes visible, and the confirmation to publish. */
function Review({ publication, onPublished, onBack }: { publication: PublicationDTO; onPublished: () => void; onBack: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["feature", "publication-preview", publication.id], queryFn: () => get<PublicationPreview>(`/api/publications/${encodeURIComponent(publication.id)}/preview`), gcTime: 0, staleTime: 0, retry: false });
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const p = q.data;
  async function publish() {
    if (!p?.confirmation) return;
    setBusy(true); setError("");
    try {
      await post(`/api/publications/${encodeURIComponent(publication.id)}/publish`, { confirmToken: p.confirmation.token });
      void qc.invalidateQueries({ queryKey: fkeys.publications });
      onPublished();
    } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  if (q.isPending) return <Loading />;
  if (q.isError) return <LoadFailed error={q.error} what={t.review.previewName} onRetry={() => void q.refetch()} />;
  if (!p) return null;
  return (
    <>
      <p className="hint">{t.review.hintBefore(p.itemCount === 1 ? t.review.oneItem : t.review.items(p.itemCount), p.itemCount >= 200 ? t.review.newest : "")}<b dir="auto">{publication.curatorName}</b>{t.review.hintAfter}</p>
      {p.blockers.length ? <div className="p-warn" role="alert"><Icon name="alert" /><ul className="fx-lines">{p.blockers.map((b) => <li key={b}>{b}</li>)}</ul></div> : null}
      <iframe className="fx-frame" title={t.review.frameTitle(publication.title)} sandbox="" srcDoc={neutraliseLinks(p.html)} />
      {p.warnings.length || p.confirmation ? (
        <div className="fx-confirm" role="note">
          {p.warnings.length ? <><p><Icon name="alert" /><span>{t.review.becomesPublic}</span></p><ul className="fx-lines">{p.warnings.map((w) => <li key={w}>{w}</li>)}</ul></> : null}
          {p.confirmation ? <><p>{p.confirmation.statement}</p><Check checked={ack} onChange={setAck}>{t.review.ack}</Check></> : null}
        </div>
      ) : null}
      <p className="fine">{NEVER_SHOWN}</p>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row">
        {p.confirmation ? <Button variant="primary" disabled={!ack || busy} onClick={() => void publish()}>{app.words.publish}</Button> : null}
        <Button onClick={onBack}>{app.words.back}</Button>
      </div>
    </>
  );
}

/** A published page's addresses and controls: pause, publish again, settings, public notes, stop publishing. */
function Live({ publication, onStep }: { publication: PublicationDTO; onStep: (s: "settings" | "review" | "notes") => void }) {
  const qc = useQueryClient();
  const hosted = useSession().data?.installation.mode === "hosted";
  const { toast } = useToasts();
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const live = publication.status === "published" && !publication.problem && !publication.takenDown;
  async function pause() {
    setBusy(true); setError("");
    try { await post(`/api/publications/${encodeURIComponent(publication.id)}/pause`); void qc.invalidateQueries({ queryKey: fkeys.publications }); toast(t.live.paused); }
    catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  async function stop() {
    setBusy(true); setError("");
    try { await del(`/api/publications/${encodeURIComponent(publication.id)}`); void qc.invalidateQueries({ queryKey: fkeys.publications }); toast(t.live.stopped(publication.title)); }
    catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  const state = publication.takenDown ? null
    : publication.problem === "plan" ? t.live.planOff
      : publication.problem === "rules" ? t.live.rulesOff
        : publication.status === "published" ? t.live.published(!!publication.listed)
          : publication.status === "paused" ? t.live.pausedState
            : t.live.notPublished;
  return (
    <>
      {publication.takenDown
        ? <p className="p-warn" role="note"><Icon name="alert" /><span>{hosted ? t.live.purssTookDown : t.live.adminTookDown}: <span dir="auto">{publication.takenDown.reason}</span>{t.live.stillChange}{hosted ? t.live.purssRestores : t.live.adminRestores}.</span></p>
        : <p className="hint">{state}</p>}
      <p className="fine">{t.live.shownAs}<b dir="auto">{publication.curatorName}</b>{publication.noteCount ? t.live.publicNote(publication.noteCount) : ""}</p>
      {live ? (
        <div className="fx-links">
          <LinkRow label={app.words.page} url={publication.publicUrl} />
          <LinkRow label={app.words.feedCapital} url={publication.feedUrl} />
          <LinkRow label={app.words.followLink} url={publication.followUrl} />
        </div>
      ) : null}
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      {stopping ? (
        <div className="fx-confirm">
          <p><Icon name="alert" /><span>{t.live.stopNote}</span></p>
          <div className="fx-acts-row"><Button variant="danger" disabled={busy} onClick={() => void stop()}>{t.live.stopPublishing}</Button><Button onClick={() => setStopping(false)}>{app.words.cancel}</Button></div>
        </div>
      ) : (
        <div className="fx-acts-row">
          {publication.status !== "published" && !publication.takenDown ? <Button variant="primary" onClick={() => onStep("review")}>{t.live.reviewAndPublish}</Button> : <Button onClick={() => onStep("review")}>{t.live.preview}</Button>}
          <Button onClick={() => onStep("notes")}>{t.live.publicNotes}</Button>
          <Button onClick={() => onStep("settings")}>{t.live.settings}</Button>
          {publication.status === "published" && !publication.takenDown ? <Button disabled={busy} onClick={() => void pause()}>{app.words.pause}</Button> : null}
          {!publication.takenDown ? <Button onClick={() => setStopping(true)}>{t.live.stopPublishingButton}</Button> : null}
        </div>
      )}
    </>
  );
}

/** Publish a basket or a collection as a public page and feed, or manage how it is published. */
export function PublishDialog({ kind, id, name, onClose }: { kind: PublicationTarget; id: string; name: string; onClose: () => void }) {
  const q = useQuery(publicationForQuery(kind, id));
  const [step, setStep] = useState<"main" | "settings" | "review" | "notes">("main");
  const publication = q.data?.publication ?? null;
  const blocked = q.data?.blocked ?? null;
  const back = () => { void q.refetch(); setStep("main"); };
  if (step === "notes" && publication) return <NotesDialog publication={publication} onClose={back} />;
  return (
    <Dialog title={t.title(name)} size={step === "review" ? "lg" : "md"} onClose={onClose} footer={<Button onClick={onClose}>{app.words.close}</Button>}>
      {q.isPending ? <Loading /> : null}
      {q.isError ? <LoadFailed error={q.error} what={t.publishingName} onRetry={() => void q.refetch()} /> : null}
      {q.data && !publication && blocked ? <p className="state note"><Icon name="lock" /><span>{blocked}</span></p> : null}
      {q.data && !publication && !blocked && step === "main" ? (
        <>
          <p className="hint">{t.intro(kind)}</p>
          <Settings kind={kind} id={id} publication={null} onSaved={() => { void q.refetch().then(() => setStep("review")); }} onCancel={onClose} />
        </>
      ) : null}
      {publication && step === "main" ? <Live publication={publication} onStep={setStep} /> : null}
      {publication && step === "settings" ? <Settings kind={kind} id={id} publication={publication} onSaved={back} onCancel={back} /> : null}
      {publication && step === "review" ? <Review publication={publication} onPublished={back} onBack={back} /> : null}
    </Dialog>
  );
}
