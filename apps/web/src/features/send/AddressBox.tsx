import { useEffect, useId, useState } from "react";
import type { KeyboardEvent } from "react";
import type { SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Icon } from "@purss/ui";
import { messageOf } from "../../api/client.ts";
import { stepActive, suggestionsFor } from "./send-model.ts";
import "./send.css";

const t = app.send.combo;

/**
 * The address box: a text field with a list of the addresses the person has sent to, narrowed as they type (an ARIA combobox: focus stays in the
 * field, the arrow keys move through the list, Enter chooses, Esc closes it). The suggestions only choose. Forgetting an address is a button of
 * its own for each one, in a list of remembered addresses under the box, outside the listbox (a button can't be part of an option); Shift and
 * Delete on the highlighted suggestion does the same from the field, as a browser's own suggestions do. What is said afterwards is what happened
 * once the server answered: that the address was forgotten, or the reason it wasn't. Enter never sends: a send can't be undone.
 */
export function AddressBox({ id, value, onChange, people, onForget, describedBy, disabled, invalid }: {
  id: string; value: string; onChange: (v: string) => void; people: readonly SendPersonDTO[]; onForget: (p: SendPersonDTO) => Promise<void>;
  describedBy?: string; disabled?: boolean; invalid?: boolean;
}) {
  const uid = useId();
  const listId = `${uid}-list`, helpId = `${uid}-help`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [said, setSaid] = useState("");
  const [error, setError] = useState("");
  const [forgetting, setForgetting] = useState<ReadonlySet<string>>(new Set());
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
  /** Forget one address and say how it went, once the server has answered. */
  async function forget(p: SendPersonDTO) {
    if (forgetting.has(p.id)) return;
    setForgetting((s) => new Set(s).add(p.id));
    setError(""); setActive(-1);
    try { await onForget(p); setSaid(t.forgot(p.address)); }
    catch (err) { setSaid(""); setError(messageOf(err)); }
    finally { setForgetting((s) => { const next = new Set(s); next.delete(p.id); return next; }); }
  }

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
      void forget(list[active]!);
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
            <li key={p.id} id={opt(i)} role="option" aria-selected={i === active} className="cb-opt" dir="auto" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(p)}>{p.address}</li>
          ))}
        </ul>
      ) : null}
      {people.length ? (
        <details className="cb-manage">
          <summary>{t.manage}</summary>
          <ul className="ss-list" aria-label={t.manage}>
            {people.map((p) => (
              <li key={p.id} className="ss-row">
                <span className="fx-grow"><span className="addr" dir="ltr">{p.address}</span></span>
                <Button aria-label={t.forgetOne(p.address)} disabled={forgetting.has(p.id)} onClick={() => void forget(p)}>{t.forget}</Button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
      <div className="sr" role="status" aria-live="polite">{said}</div>
    </div>
  );
}
