import { useEffect, useId, useState } from "react";
import type { KeyboardEvent } from "react";
import type { SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Icon } from "@purss/ui";
import { messageOf } from "../../api/client.ts";
import { highlightedRow, moveHighlight, suggestionsFor } from "./send-model.ts";
import type { Highlight } from "./send-model.ts";
import "./send.css";

const t = app.send.combo;

/**
 * The address box: a text field that, as the person types, shows the addresses they have sent to that fit, as rows right under it. It is an ARIA
 * combobox with a grid popup: focus stays in the field; each row is its address and a real Remove button, both reached with the keys (Up and
 * Down between rows, Right to Remove, Left back, Enter on the one the highlight is on) or by pointer, and Shift and Delete removes the
 * highlighted row from the field. Nothing shows until something is typed. What is said afterwards is what happened once the server answered:
 * that the address was removed, or the reason it wasn't. Enter never sends: a send can't be undone.
 */
export function AddressBox({ id, value, onChange, people, onForget, describedBy, disabled, invalid }: {
  id: string; value: string; onChange: (v: string) => void; people: readonly SendPersonDTO[]; onForget: (p: SendPersonDTO) => Promise<void>;
  describedBy?: string; disabled?: boolean; invalid?: boolean;
}) {
  const uid = useId();
  const listId = `${uid}-list`, helpId = `${uid}-help`;
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<Highlight>(null);
  const [said, setSaid] = useState("");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const list = suggestionsFor(people, value);
  const showing = open && list.length > 0;
  const addr = (i: number) => `${uid}-a${i}`, x = (i: number) => `${uid}-x${i}`;
  // The highlight follows the address it is on, not its place in the list: a list asked for again may drop a row above it. If its address is gone, there is none.
  const at = showing ? highlightedRow(list, cursor) : -1;
  const here = cursor && at >= 0 ? { row: at, cell: cursor.cell } : null;

  // Say how many suggestions there are when the list appears or changes; nothing while it is closed.
  const count = showing ? list.length : 0;
  useEffect(() => { if (count) setSaid(t.count(count)); }, [count]);

  // Esc closes the list first, and only then the dialog around it. The dialog listens at the document, so this listens before it, at the window.
  useEffect(() => {
    if (!showing) return;
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); setCursor(null); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [showing]);

  const pick = (p: SendPersonDTO) => { onChange(p.address); setOpen(false); setCursor(null); };
  /** Remove one address and say how it went, once the server has answered. */
  async function remove(p: SendPersonDTO) {
    if (removing.has(p.id)) return;
    setRemoving((s) => new Set(s).add(p.id));
    setError(""); setCursor(null);
    try { await onForget(p); setSaid(t.removed(p.address)); }
    catch (err) { setSaid(""); setError(messageOf(err)); }
    finally { setRemoving((s) => { const next = new Set(s); next.delete(p.id); return next; }); }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!list.length) return;
      e.preventDefault();
      setOpen(true);
      setCursor(moveHighlight(list, showing ? cursor : null, e.key));
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && here) {
      e.preventDefault();
      setCursor(moveHighlight(list, cursor, e.key));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const p = here ? list[here.row] : undefined;
      if (p) { if (here!.cell === 1) void remove(p); else pick(p); }
    } else if (e.key === "Delete" && e.shiftKey && here) {
      e.preventDefault();
      void remove(list[here.row]!);
    }
  }

  return (
    <div className="cb-wrap">
      <input id={id} className="in" type="text" role="combobox" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false}
        placeholder={app.send.dialog.toPlaceholder} value={value} disabled={disabled} aria-invalid={invalid || undefined}
        aria-haspopup="grid" aria-expanded={showing} aria-controls={showing ? listId : undefined} aria-autocomplete="list"
        aria-activedescendant={here ? (here.cell === 0 ? addr(here.row) : x(here.row)) : undefined}
        aria-describedby={[helpId, describedBy].filter(Boolean).join(" ")}
        onChange={(e) => { onChange(e.target.value); setOpen(true); setCursor(null); }} onKeyDown={onKeyDown} onBlur={() => { setOpen(false); setCursor(null); }} />
      <p id={helpId} className="sr">{t.help}</p>
      {showing ? (
        <div id={listId} role="grid" aria-label={t.listLabel} className="ar-list" onMouseDown={(e) => e.preventDefault()}>
          {list.map((p, i) => (
            <div key={p.id} role="row" className={`ar-row${here?.row === i ? " on" : ""}`}>
              <div role="gridcell" id={addr(i)} className="ar-addr pick" dir="auto" onClick={() => pick(p)}>{p.address}</div>
              <div role="gridcell" className="ar-cell">
                <button type="button" tabIndex={-1} id={x(i)} className={`ar-x${here?.row === i && here.cell === 1 ? " on" : ""}`} aria-label={t.removeOne(p.address)}
                  aria-disabled={removing.has(p.id) || undefined} onClick={() => void remove(p)}>{t.remove}</button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="sr" role="status" aria-live="polite">{said}</div>
    </div>
  );
}
