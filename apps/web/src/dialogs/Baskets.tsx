import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { app } from "@purss/translations/app";
import type { BasketDTO } from "@purss/domain";
import { Button, Dialog, Icon, TextInput } from "@purss/ui";
import { messageOf, patch, post, put } from "../api/client.ts";
import type { BasketDeletePreview, KeepResult } from "../api/types.ts";
import { keys, putBasket, putItem, refreshPurss } from "../api/queries.ts";
import { isolate } from "../lib/bidi.ts";
import { plural } from "../lib/format.ts";
import { useAlertFocus } from "../lib/use-focus.ts";
import { useNav } from "../nav.ts";
import { useItemActions } from "../state/actions.ts";
import { useSelection } from "../state/selection.tsx";
import { useOverlays } from "../state/overlays.tsx";
import { useToasts } from "../state/toasts.tsx";
import { usePurss } from "../state/purss.tsx";

const t = app.dialogs.baskets;

const MODES: { value: BasketDTO["captureMode"]; label: string; blurb: string }[] = [
  { value: "metadata", label: t.modes.metadata.label, blurb: t.modes.metadata.blurb },
  { value: "text", label: t.modes.text.label, blurb: t.modes.text.blurb },
];

/** Create a basket, or change its name and what it saves. Opened from the keep controls of one or several items, the new basket keeps them. */
export function BasketFormDialog({ id, keepItemIds }: { id?: string; keepItemIds?: string[] }) {
  const ov = useOverlays();
  const actions = useItemActions();
  const sel = useSelection();
  const ws = usePurss();
  const qc = useQueryClient();
  const nav = useNav();
  const { toast } = useToasts();
  const existing = id ? ws.basketById.get(id) : undefined;
  const [name, setName] = useState(existing?.name ?? "");
  const [mode, setMode] = useState<BasketDTO["captureMode"]>(existing?.captureMode ?? "metadata");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alertRef = useAlertFocus<HTMLParagraphElement>(error);

  async function submit() {
    setBusy(true); setError("");
    try {
      if (existing) {
        await patch(`/api/baskets/${encodeURIComponent(existing.id)}`, { name: name.trim(), captureMode: mode });
        refreshPurss(qc);
        ov.close();
        toast(t.form.savedSettings, { undo: async () => { await patch(`/api/baskets/${encodeURIComponent(existing.id)}`, { name: existing.name, captureMode: existing.captureMode }); refreshPurss(qc); } });
      } else {
        const b = await post<BasketDTO>("/api/baskets", { name: name.trim(), captureMode: mode });
        putBasket(qc, b);
        ov.close();
        const open = { actions: [{ label: app.words.open, onSelect: () => nav.go({ t: "b", id: b.id }) }] };
        if (!keepItemIds?.length) {
          refreshPurss(qc, { items: false });
          toast(t.form.created(isolate(b.name)), open);
          return;
        }
        if (keepItemIds.length > 1) {
          await actions.keepMany(keepItemIds, [b.id]);
          sel.clear();
          refreshPurss(qc);
          return;
        }
        const keepItemId = keepItemIds[0]!;
        try {
          const out = await put<KeepResult>(`/api/items/${encodeURIComponent(keepItemId)}/baskets/${encodeURIComponent(b.id)}`);
          // The item shows as kept straight away, without waiting for the lists to be fetched again.
          putItem(qc, out.item);
          void qc.invalidateQueries({ queryKey: keys.item(keepItemId) });
          toast(t.form.createdAndKept(isolate(b.name), out.captureNote), open);
        } catch (err) {
          toast(t.form.createdNotKept(isolate(b.name), messageOf(err)), { tone: "error", ...open });
        } finally { refreshPurss(qc); }
      }
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }

  return (
    <Dialog title={existing ? t.form.titleEdit : app.words.newBasket} size="sm" onClose={ov.close} initialFocus="#bk-name"
      footer={<><Button onClick={ov.close}>{app.words.cancel}</Button><Button variant="primary" disabled={!name.trim() || busy} onClick={submit}>{existing ? app.words.saveChanges : t.form.create}</Button></>}>
      {existing ? null : <p className="fine">{t.form.intro}</p>}
      <div className="field"><label htmlFor="bk-name">{app.words.name}</label>
        <TextInput id="bk-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="off" placeholder={t.form.placeholder}
          onKeyDown={(e) => { if (e.key === "Enter" && name.trim() && !busy) void submit(); }} /></div>
      <fieldset className="field"><legend className="lbl" style={{ marginBottom: 6 }}>{t.form.saves}</legend>
        <div className="radiolist">
          {MODES.map((m) => (
            <label key={m.value} className="rl" style={{ alignItems: "flex-start", padding: "10px" }}>
              <input type="radio" name="bk-mode" checked={mode === m.value} onChange={() => setMode(m.value)} />
              <span className="radio" aria-hidden="true" style={{ marginTop: 2 }} />
              <span style={{ display: "grid", gap: 2 }}><span>{m.label}</span><span className="fine">{m.blurb}</span></span>
            </label>
          ))}
        </div>
        {keepItemIds?.length && !existing ? <p className="fine">{t.form.itemKept(keepItemIds.length)}</p> : null}
        <p className="fine">{t.form.originalPage}{existing ? t.form.changesApply : ""}</p>
      </fieldset>
      {error ? <p ref={alertRef} tabIndex={-1} className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
    </Dialog>
  );
}

/** Deleting a basket shows what it holds first, and what is kept nowhere else. */
export function BasketDeleteDialog({ id }: { id: string }) {
  const ov = useOverlays();
  const ws = usePurss();
  const qc = useQueryClient();
  const nav = useNav();
  const { toast } = useToasts();
  const basket = ws.basketById.get(id);
  const preview = useQuery({ queryKey: ["basket-delete-preview", id], queryFn: () => post<BasketDeletePreview>(`/api/baskets/${encodeURIComponent(id)}/delete-preview`), gcTime: 0, staleTime: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!basket) return null;

  async function confirm() {
    if (!preview.data) return;
    setBusy(true); setError("");
    try {
      await post(`/api/baskets/${encodeURIComponent(id)}/delete`, { confirmToken: preview.data.confirmToken });
      refreshPurss(qc);
      ov.close();
      nav.go({ t: "home" });
      toast(t.delete.deleted(isolate(basket!.name)));
    } catch (err) { setError(messageOf(err)); setBusy(false); }
  }
  const p = preview.data;
  return (
    <Dialog title={t.delete.title(basket.name)} size="sm" onClose={ov.close}
      footer={<><Button onClick={ov.close}>{t.delete.keepBasket}</Button><Button variant="danger" disabled={!p || busy} onClick={confirm}>{t.delete.deleteBasket}</Button></>}>
      {preview.isPending ? <p className="state"><span className="spin" aria-hidden="true" />{t.delete.checking}</p> : null}
      {preview.isError ? <p className="state note" role="alert"><Icon name="info" /><span>{messageOf(preview.error)}</span></p> : null}
      {p ? (
        <div style={{ display: "grid", gap: 10 }}>
          <p className="hint">{t.delete.removes(plural(p.items, app.words.item), p.items === 1 ? t.delete.itStays : t.delete.theyStay)}</p>
          <p className="hint">{p.onlyHere > 0
            ? <>{t.delete.onlyHere(plural(p.onlyHere, app.words.item), p.onlyHere === 1 ? app.words.is : app.words.are, p.onlyHere === 1 ? t.delete.itStops : t.delete.theyStop)}</>
            : t.delete.allElsewhere}</p>
        </div>
      ) : null}
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
    </Dialog>
  );
}
