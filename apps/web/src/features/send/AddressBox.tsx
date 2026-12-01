import { useEffect, useId, useState } from "react";
import type { KeyboardEvent } from "react";
import type { SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { stepActive, suggestionsFor } from "./send-model.ts";
import "./send.css";

const t = app.send.combo;

/**
 * The address box: a text field with a list of the addresses the person has sent to, narrowed as they type (an ARIA combobox: focus stays in the
 * field, the arrow keys move through the list, Enter chooses, Esc closes it). Each suggestion can be forgotten: with Shift and Delete from the
 * keyboard (what a browser's own suggestions use), or the Forget beside it with a pointer. Enter never sends: a send can't be undone.
 */
export function AddressBox({ id, value, onChange, people, onForget, describedBy, disabled, invalid }: {
  id: string; value: string; onChange: (v: string) => void; people: readonly SendPersonDTO[]; onForget: (p: SendPersonDTO) => void;
  describedBy?: string; disabled?: boolean; invalid?: boolean;
}) {
  const uid = useId();
  const listId = `${uid}-list`, helpId = `${uid}-help`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [said, setSaid] = useState("");
  const list = suggestionsFor(people, value);
  const showing = open && list.length > 0;
  const opt = (i: number) => `${uid}-o${i}`;

  // Say how many suggestions there are when the list appears or changes; nothing while it is closed.
  const count = showing ? list.length : 0;
  useEffect(() => { if (count) setSaid(t.count(count)); }, [count]);

  // Esc closes the list first, and only then the dialog around it. The dialog listens at the document, so this listens before it, at the window.
  useEffect(() => {
    if (!showing) return;
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); setActive(-1); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [showing]);

  const pick = (p: SendPersonDTO) => { onChange(p.address); setOpen(false); setActive(-1); };
  const forget = (p: SendPersonDTO) => { setSaid(t.forgot(p.address)); setActive(-1); onForget(p); };

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!list.length) return;
      e.preventDefault();
      if (!showing) { setOpen(true); setActive(e.key === "ArrowDown" ? 0 : list.length - 1); return; }
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive(stepActive(active, list.length, step));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const p = showing ? list[active] : undefined;
      if (p) pick(p);
    } else if (e.key === "Delete" && e.shiftKey && showing && list[active]) {
      e.preventDefault();
      forget(list[active]!);
    }
  }

  return (
    <div className="cb-wrap">
      <input id={id} className="in" type="text" role="combobox" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false}
        placeholder={app.send.dialog.toPlaceholder} value={value} disabled={disabled} aria-invalid={invalid || undefined}
        aria-expanded={showing} aria-controls={showing ? listId : undefined} aria-autocomplete="list" aria-activedescendant={showing && active >= 0 ? opt(active) : undefined}
        aria-describedby={[helpId, describedBy].filter(Boolean).join(" ")}
        onChange={(e) => { onChange(e.target.value); setOpen(true); setActive(-1); }} onKeyDown={onKeyDown} onBlur={() => { setOpen(false); setActive(-1); }} />
      <p id={helpId} className="sr">{t.help}</p>
      {showing ? (
        <ul id={listId} role="listbox" aria-label={t.listLabel} className="cb-list">
          {list.map((p, i) => (
            <li key={p.id} role="presentation" className="cb-row">
              <div id={opt(i)} role="option" aria-selected={i === active} className="cb-opt" dir="auto" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(p)}>{p.address}</div>
              <span className="cb-forget" aria-hidden="true" onMouseDown={(e) => e.preventDefault()} onClick={() => forget(p)}>{t.forget}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="sr" role="status" aria-live="polite">{said}</div>
    </div>
  );
}
