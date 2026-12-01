import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { app } from "@purss/translations/app";
import { AI_FILTER_PREVIEW_POSTS, BASIC_FILTER_CONDITIONS_MAX, BASIC_FILTER_VALUE_MAX, categoryName } from "@purss/domain";
import type { AiFilterScope, BasicFilterCondition, BasicFilterDTO, BasicFilterField, BasicFilterPreview, BasicFilterRule, BasicFilterValues, FilterValue } from "@purss/domain";
import { Button, Check, Dialog, Icon, SelectInput, TextInput } from "@purss/ui";
import { del, get, messageOf, post, put } from "../api/client.ts";
import { refreshPurss } from "../api/queries.ts";
import { findValues, sameCondition, withCondition, withoutCondition } from "../lib/basic-filter.ts";
import type { Side } from "../lib/basic-filter.ts";
import { isolate } from "../lib/bidi.ts";
import { plural } from "../lib/format.ts";
import { useOverlays } from "../state/overlays.tsx";
import { usePurss } from "../state/purss.tsx";
import { useToasts } from "../state/toasts.tsx";
import { FilterPreview } from "./FilterPreview.tsx";

/* Basic filters: keep or drop a source's or collection's new posts by words, author or category. No AI model is asked. */

const t = app.dialogs.basicFilter;

const filterKey = (scope: AiFilterScope) => ["basic-filter", "sourceId" in scope ? `s:${scope.sourceId}` : `c:${scope.collectionId}`] as const;
const base = (scope: AiFilterScope) => ("sourceId" in scope ? `/api/sources/${encodeURIComponent(scope.sourceId)}` : `/api/collections/${encodeURIComponent(scope.collectionId)}`) + "/basic-filter";

export function BasicFilterDialog({ scope }: { scope: AiFilterScope }) {
  const ov = useOverlays();
  const ws = usePurss();
  const qc = useQueryClient();
  const { toast } = useToasts();
  const name = "sourceId" in scope ? ws.sourceById.get(scope.sourceId)?.title : ws.collectionById.get(scope.collectionId)?.name;
  const current = useQuery({ queryKey: filterKey(scope), queryFn: () => get<{ filter: BasicFilterDTO | null }>(base(scope)), staleTime: 0, gcTime: 0 });
  const values = useQuery({ queryKey: [...filterKey(scope), "values"], queryFn: () => get<BasicFilterValues>(`${base(scope)}/values`), staleTime: 0 });
  const error = current.error ?? values.error;
  if (!name || !current.data || !values.data) {
    return <Dialog title={t.loadingTitle} size="md" onClose={ov.close}>{error ? <p className="state note" role="alert"><Icon name="info" /><span>{messageOf(error)}</span></p> : <p className="fine">{app.words.loading}</p>}</Dialog>;
  }
  return <FilterEditor scope={scope} name={name} filter={current.data.filter} values={values.data} onClose={ov.close}
    onDone={(text) => { void qc.invalidateQueries({ queryKey: filterKey(scope) }); refreshPurss(qc); ov.close(); toast(text); }} />;
}

/** What is being typed into one of the two lists. */
type Draft = { field: BasicFilterField; text: string; wholeWords: boolean; matchCase: boolean };
const NEW_DRAFT: Draft = { field: "text", text: "", wholeWords: true, matchCase: false };
const isPicked = (field: BasicFilterField) => field === "author" || field === "category";
const conditionOf = (d: Draft, value = d.text): BasicFilterCondition => {
  const typed = value.replace(/\s+/g, " ").trim();
  return { field: d.field, value: d.field === "category" ? categoryName(typed) : typed, wholeWords: isPicked(d.field) || d.wholeWords, matchCase: !isPicked(d.field) && d.matchCase };
};

function FilterEditor({ scope, name, filter, values, onDone, onClose }: { scope: AiFilterScope; name: string; filter: BasicFilterDTO | null; values: BasicFilterValues; onDone: (toast: string) => void; onClose: () => void }) {
  const [saved, setSaved] = useState<BasicFilterRule>({ keep: filter?.keep ?? [], drop: filter?.drop ?? [] });
  const [drafts, setDrafts] = useState<Record<Side, Draft>>({ keep: NEW_DRAFT, drop: NEW_DRAFT });
  const [enabled, setEnabled] = useState(filter?.enabled ?? true);
  const [tried, setTried] = useState<{ rule: string; result: BasicFilterPreview } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"" | "preview" | "save" | "remove">("");
  // Words still in the box count, so nothing typed is lost by not pressing Add.
  const rule = (["keep", "drop"] as const).reduce((r, side) => (isPicked(drafts[side].field) || !drafts[side].text.trim() ? r : withCondition(r, side, conditionOf(drafts[side]))), saved);
  const ready = rule.keep.length + rule.drop.length > 0 && Math.max(rule.keep.length, rule.drop.length) <= BASIC_FILTER_CONDITIONS_MAX;

  // A preview of other conditions than the ones shown would mislead: it shows only for the rule it was made of.
  const key = JSON.stringify(rule);
  const preview = tried?.rule === key ? tried.result : null;

  async function act(what: typeof busy, f: () => Promise<void>) {
    setBusy(what); setError("");
    try { await f(); } catch (err) { setError(messageOf(err)); }
    setBusy("");
  }
  const tryIt = () => act("preview", async () => setTried({ rule: key, result: await post<BasicFilterPreview>(`${base(scope)}/preview`, rule) }));
  const save = () => act("save", async () => {
    await put(base(scope), { ...rule, enabled });
    onDone(enabled ? t.turnedOn(isolate(name)) : t.savedOff(isolate(name)));
  });
  const remove = () => act("remove", async () => { await del(base(scope)); onDone(t.removed(isolate(name))); });

  return (
    <Dialog title={t.forTitle(isolate(name))} size="md" onClose={onClose} initialFocus="#bf-keep"
      footer={<>
        {filter ? <Button variant="danger" disabled={!!busy} onClick={remove} style={{ marginRight: "auto" }}>{t.removeFilter}</Button> : null}
        <Button onClick={onClose}>{app.words.cancel}</Button>
        <Button variant="primary" disabled={!!busy || !ready} onClick={save}>{filter || !enabled ? app.words.save : app.words.turnOn}</Button>
      </>}>
      <div className="bf">
        <p className="hint">{t.hint}</p>
        {(["keep", "drop"] as const).map((side) => (
          <ConditionList key={side} side={side} rule={saved} values={values} draft={drafts[side]}
            onDraft={(d) => setDrafts((x) => ({ ...x, [side]: d }))} onRule={setSaved} />
        ))}
        <div className="field" style={{ gap: 6 }}>
          <div><Button onClick={tryIt} disabled={!!busy || !ready}>{busy === "preview" ? app.words.trying : app.words.tryOnLatest(AI_FILTER_PREVIEW_POSTS)}</Button></div>
          {preview ? <>
            <p className="fine" role="status">{t.previewSummary(plural(preview.posts.filter((p) => !p.dropped).length, app.words.post), plural(preview.posts.filter((p) => p.dropped).length, app.words.post))}</p>
            <FilterPreview posts={preview.posts} withSource={"collectionId" in scope} />
          </> : null}
        </div>
        <Check checked={enabled} onChange={setEnabled}>{app.words.filterNewPosts}</Check>
        {filter?.droppedCount ? <p className="fine">{t.soFar(plural(filter.droppedCount, app.words.post))}</p> : null}
      </div>
      {error ? <p className="state note" role="alert"><Icon name="info" /><span>{error}</span></p> : null}
    </Dialog>
  );
}

function ConditionList({ side, rule, values, draft, onDraft, onRule }: { side: Side; rule: BasicFilterRule; values: BasicFilterValues; draft: Draft; onDraft: (d: Draft) => void; onRule: (r: BasicFilterRule) => void }) {
  const picked = isPicked(draft.field);
  const label = side === "keep" ? t.keepLabel : t.dropLabel;
  const given = draft.field === "category" ? values.categories : values.authors;
  const add = (value?: string) => {
    if (!(value ?? draft.text).trim()) return;
    onRule(withCondition(rule, side, conditionOf(draft, value)));
    onDraft({ ...draft, text: "" });
  };
  // A field none of the posts here has is not offered.
  const fields: BasicFilterField[] = ["text", "title", ...(values.authors.length ? ["author" as const] : []), ...(values.categories.length ? ["category" as const] : [])];
  return (
    <fieldset className="field bf-list"><legend className="lbl">{label}</legend>
      {rule[side].length ? <ul className="bf-chips">{rule[side].map((c) => (
        <li key={`${c.field}:${c.value}:${c.wholeWords}:${c.matchCase}`} className={`bf-chip bf-${side}`}>
          <small>{t.fields[c.field]}</small><span dir="auto">{c.wholeWords ? c.value : t.anywhere(c.value)}</span>{c.matchCase ? <small title={t.matchCase}>{t.matchCaseMark}</small> : null}
          <button type="button" aria-label={t.removeCondition(c.value)} onClick={() => onRule(withoutCondition(rule, c))}><Icon name="x" /></button>
        </li>))}</ul> : null}
      <div className="bf-row">
        <SelectInput aria-label={t.field} value={draft.field} onChange={(e) => onDraft({ ...draft, field: e.target.value as BasicFilterField, text: "" })}>
          {fields.map((f) => <option key={f} value={f}>{t.fields[f]}</option>)}
        </SelectInput>
        <TextInput id={`bf-${side}`} aria-label={`${label}: ${t.fields[draft.field]}`} value={draft.text} maxLength={BASIC_FILTER_VALUE_MAX} autoComplete="off" dir="auto"
          placeholder={picked ? t.findOrAdd : t.wordOrPhrase} onChange={(e) => onDraft({ ...draft, text: e.target.value })}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); add(); } }} />
        <Button disabled={!draft.text.trim()} onClick={() => add()}>{app.words.add}</Button>
      </div>
      {picked
        ? <ValueList key={draft.field} label={t.fields[draft.field]} values={given} typed={draft.text} stateOf={(v) => (["keep", "drop"] as const).find((s) => rule[s].some((c) => sameCondition(c, conditionOf(draft, v)))) ?? null} side={side}
            onPick={(v, on) => (on ? onRule(withoutCondition(rule, conditionOf(draft, v))) : add(v))} />
        : <div className="bf-ticks">
            <Check checked={draft.wholeWords} onChange={(wholeWords) => onDraft({ ...draft, wholeWords })}>{t.wholeWords}</Check>
            <Check checked={draft.matchCase} onChange={(matchCase) => onDraft({ ...draft, matchCase })}>{t.matchCase}</Check>
          </div>}
    </fieldset>
  );
}

/** Rows drawn at first and added each time the list is scrolled to its end: every value is there, however many there are. */
const ROWS = 200;

function ValueList({ label, values, typed, side, stateOf, onPick }: { label: string; values: readonly FilterValue[]; typed: string; side: Side; stateOf: (name: string) => Side | null; onPick: (name: string, on: boolean) => void }) {
  const [rows, setRows] = useState(ROWS);
  const { found, exact } = findValues(values, typed);
  return (
    <ul className="bf-values" aria-label={label} onScroll={(e) => { const el = e.currentTarget; if (rows < found.length && el.scrollTop + el.clientHeight > el.scrollHeight - 400) setRows(rows + ROWS); }}>
      {typed.trim() && !exact ? <li><button type="button" onClick={() => onPick(typed, false)}><span dir="auto">{t.addValue(typed.trim())}</span></button></li> : null}
      {found.slice(0, rows).map((v) => {
        const on = stateOf(v.name);
        return <li key={v.name}><button type="button" aria-pressed={on === side} onClick={() => onPick(v.name, on === side)}>
          <span dir="auto">{v.name}</span>{on ? <em>{on === "keep" ? app.words.keep : app.words.drop}</em> : null}<small>{v.count}</small>
        </button></li>;
      })}
    </ul>
  );
}
