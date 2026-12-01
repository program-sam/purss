import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PublicationDTO, PublicationItemDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Dialog, Icon } from "@purss/ui";
import { get, messageOf, put } from "../../api/client.ts";
import { shortDate } from "../../lib/format.ts";
import { usePurss } from "../../state/purss.tsx";
import { fkeys } from "../shared/api.ts";

const t = app.publishing.notesDialog;

/** What a public note exposes, said where it is written. */
function noteWarning(publication: PublicationDTO): string {
  return publication.status === "published" && !publication.takenDown
    ? t.warningPublic(publication.curatorName)
    : t.warningNotYet(publication.curatorName);
}

function NoteEditor({ publication, item, onDone, onNotice }: { publication: PublicationDTO; item: PublicationItemDTO; onDone: () => void; onNotice: (n: string) => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState(item.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true); setError("");
    try {
      const out = await put<{ notice: string | null }>(`/api/publications/${encodeURIComponent(publication.id)}/items/${encodeURIComponent(item.itemId)}/note`, { note: text.trim() || null });
      if (out.notice) onNotice(out.notice);
      await qc.invalidateQueries({ queryKey: fkeys.publications });
      onDone();
    } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  const id = `note-${item.itemId}`;
  return (
    <div className="fx-note-edit">
      <label className="lbl" htmlFor={id}>{t.publicNote}</label>
      <p className="p-warn" role="note"><Icon name="alert" /><span>{noteWarning(publication)}{t.privateStay}</span></p>
      <textarea id={id} className="in fx-textarea" rows={2} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} autoFocus dir="auto" placeholder={t.placeholder} />
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="fx-acts-row"><Button variant="primary" disabled={busy} onClick={() => void save()}>{t.save}</Button><Button onClick={onDone}>{app.words.cancel}</Button></div>
    </div>
  );
}

/** The items a published page shows now, each with an optional public note. */
export function NotesDialog({ publication, onClose }: { publication: PublicationDTO; onClose: () => void }) {
  const ws = usePurss();
  const q = useQuery({ queryKey: [...fkeys.publications, "items", publication.id], queryFn: () => get<PublicationItemDTO[]>(`/api/publications/${encodeURIComponent(publication.id)}/items`), staleTime: 0 });
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const items = q.data ?? [];
  return (
    <Dialog title={t.title(publication.title)} size="lg" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>{app.words.done}</Button>}>
      <p className="hint">{t.addNote}{noteWarning(publication)}</p>
      {notice ? <p className="state note" role="status"><Icon name="info" /><span>{notice}</span></p> : null}
      {q.isPending ? <p className="state"><span className="spin" aria-hidden="true" />{app.words.loading}</p> : null}
      {q.isError ? <p className="state note" role="alert"><Icon name="info" /><span>{messageOf(q.error)}</span></p> : null}
      {q.data && !items.length ? <p className="state">{t.nothing}</p> : null}
      {items.length ? (
        <ul className="fx-rows fx-scroll">
          {items.map((it) => (
            <li key={it.itemId} className="fx-row wrap">
              <div className="fx-grow">
                <b dir="auto">{it.title}</b>
                <span className="fine" dir="auto">{[it.ownLink ? t.savedByYou : it.sourceTitle, it.publishedAt ? shortDate(it.publishedAt, Date.now(), ws.prefs.timezone) : null].filter(Boolean).join(" · ")}</span>
                {it.note && editing !== it.itemId ? <span className="fx-pub-note" dir="auto">{it.note}</span> : null}
              </div>
              <div className="fx-end">
                {editing !== it.itemId ? <Button aria-label={`${it.note ? "Edit the public note on" : "Add a public note to"} ${it.title}`} onClick={() => setEditing(it.itemId)}>{it.note ? t.editNote : t.addNoteButton}</Button> : null}
              </div>
              {editing === it.itemId ? <NoteEditor publication={publication} item={it} onDone={() => { setEditing(null); void q.refetch(); }} onNotice={setNotice} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </Dialog>
  );
}
