import { useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { app } from "@purss/translations/app";
import type { ItemDTO, ItemKind, KeptCopy } from "@purss/domain";
import { Icon, usePicture } from "@purss/ui";
import type { IconName } from "@purss/ui";
import { workflowLabel } from "../lib/constants.ts";
import { isTimeBased, isYouTube, itemExcerpt, itemPicture, lengthText, ownCover, manualSiteName, safeHref } from "../lib/items.ts";
import { usePendingMark } from "../outbox/hooks.ts";
import { useRowLookups } from "../state/purss.tsx";

const t = app.components.itemBits;

export type Face = { hue: number; initials: string; iconUrl: string | null; name: string; curator: string | null };

function hashHue(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}
function initialsOf(s: string): string {
  const words = s.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words.length > 1 ? words[1]![0]! : words[0]?.[1] ?? "")).toUpperCase();
}

/** A stable tinted tile for a name with no icon of its own. */
export function nameFace(name: string): { hue: number; initials: string } {
  return { hue: hashHue(name), initials: initialsOf(name) };
}

/** The avatar, name and curator of an item's source, with a stable fallback for saved links. */
export function useFace(item: ItemDTO): Face {
  const lookups = useRowLookups();
  const s = item.sourceId ? lookups.source(item.sourceId) : undefined;
  if (s) return { hue: s.hue, initials: s.initials, iconUrl: s.iconUrl, name: s.title, curator: s.curator };
  // A link kept by hand has no source of its own: it shows the site it is from, not "Saved links".
  const name = manualSiteName(item) ?? item.sourceTitle;
  return { ...nameFace(name), iconUrl: null, name, curator: null };
}

export function NewDot({ isNew }: { isNew: boolean }) {
  return isNew ? <><i className="dot" title={t.freshTitle} /><span className="sr">New. </span></> : null;
}

const COPY: Record<KeptCopy, { text: string; icon: IconName }> = {
  text: { text: t.copy.text, icon: "check" },
  partial: { text: t.copy.partial, icon: "info" },
  summary: { text: t.copy.summary, icon: "item" },
  pending: { text: t.copy.pending, icon: "clock" },
  failed: { text: t.copy.failed, icon: "alert" },
};

/** What was kept of an item in a basket, in words: the readable text, only part of it, the summary, or nothing of the page. Shown in basket lists. */
export function CopyTag({ item }: { item: ItemDTO }) {
  if (!item.kept) return null;
  const c = COPY[item.kept.copy];
  return <span className={`copy copy-${item.kept.copy}`}><Icon name={c.icon} size="sm" /><span className="sr">Kept copy: </span>{c.text}</span>;
}

/** The first line of the person's note on a kept item, under its excerpt. `id` lets the row's button describe itself with it. */
export function NoteLine({ item, id }: { item: ItemDTO; id?: string }) {
  const line = item.kept?.noteLine;
  return line ? <span className="note-line" id={id}><Icon name="pencil" size="sm" /><span className="sr">Your note: </span><span dir="auto">{line}</span></span> : null;
}

/**
 * What a screen reader says for an item's button: whether it is New, its title, source and date, then its state
 * and where it is kept. The excerpt is the button's description (`aria-describedby`), so skimming by ear stays short.
 */
export function useItemLabel(item: ItemDTO, o: { source: string; when: string; showKept: boolean; showCopy?: boolean }): string {
  const lookups = useRowLookups();
  const n = item.basketIds.length;
  const kept = o.showKept && n ? `Kept in ${n === 1 ? lookups.basketName(item.basketIds[0]!) ?? t.oneBasket : t.baskets(n)}` : null;
  return [item.isNew ? "New" : null, item.title, o.source, o.when, item.workflow !== "undecided" ? workflowLabel(item.workflow, item.kind) : null, kept, o.showCopy && item.kept ? COPY[item.kept.copy].text : null].filter(Boolean).join(", ");
}

export function WfTag({ workflow, kind }: { workflow: ItemDTO["workflow"]; kind?: ItemKind }) {
  return workflow !== "undecided" ? <span className="wf" data-wf={workflow}>{workflowLabel(workflow, kind)}</span> : null;
}

/**
 * Shown on an item whose change PURSS has not confirmed yet, once it has waited a moment: a change that is
 * confirmed at once never flashes it, and with no connection it shows straight away.
 */
export function PendingMark({ id }: { id: string }) {
  if (!usePendingMark(id)) return null;
  return <span className="pend" title={t.pendingTitle}><Icon name="clock" size="sm" /><span className="sr">Not sent yet. </span></span>;
}

/** Which baskets keep the item, in words: "Fieldwork", or "2 baskets". Nothing when it isn't kept. */
export function KeptTag({ item }: { item: ItemDTO }) {
  const lookups = useRowLookups();
  const n = item.basketIds.length;
  if (!n) return null;
  const name = n === 1 ? lookups.basketName(item.basketIds[0]!) ?? t.oneBasket : t.baskets(n);
  return <span className="kept"><Icon name="bookmark" size="sm" /><span className="sr">Kept in </span><span dir="auto">{name}</span></span>;
}

/**
 * One resize observer for every text card. Its callback gets all the cards that changed at once, so every card
 * measures before any of them re-renders; one observer per card made each measurement force a isNew layout.
 */
const artWatchers = new Map<Element, () => void>();
let artObserver: ResizeObserver | null = null;
function watchArt(box: Element, measure: () => void): () => void {
  artObserver ??= new ResizeObserver((entries) => { for (const e of entries) artWatchers.get(e.target)?.(); });
  artWatchers.set(box, measure);
  artObserver.observe(box);
  return () => { artWatchers.delete(box); artObserver?.unobserve(box); };
}

/** A picture-less card's slot: the title, then as many whole lines of excerpt as its row's height
 *  leaves room for, so it ends level with the picture cards beside it. */
function TextArt({ title, excerpt }: { title: string; excerpt: string | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState<{ lines: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    const measure = () => {
      const lh = parseFloat(getComputedStyle(el).lineHeight);
      if (!(lh > 0)) return;
      const room = box.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
      const lines = Math.max(4, Math.floor((room + 1) / lh));
      setFit((f) => (f && f.lines === lines ? f : { lines, height: lines * lh }));
    };
    measure();
    return watchArt(box, measure);
  }, []);
  return (
    <span className="art art-text" aria-hidden="true">
      <span><b dir="auto">{title}</b>{excerpt ? <span dir="auto" ref={ref} className="ax" style={fit ? { WebkitLineClamp: fit.lines, maxHeight: fit.height } : undefined}>{excerpt}</span> : null}</span>
    </span>
  );
}

/** The card's picture slot. A video or podcast without a picture keeps its dark tile; anything
 *  else without one leads with its title and excerpt. The play mark is only drawn where something answers it. */
export function Art({ item, face, playable = false }: { item: ItemDTO; face: Face; playable?: boolean }) {
  const [broken, setBroken] = useState(false);
  // A cover is square and the slot is wide: it is shown whole, on a blurred copy of itself.
  const cover = ownCover(item);
  const src = usePicture(ownCover(item, "large") ?? itemPicture(item, face.iconUrl));
  const backdrop = usePicture(cover);
  const vid = isTimeBased(item.kind);
  const badge = lengthText(item);
  if ((!src || broken) && !vid) return <TextArt title={item.title} excerpt={itemExcerpt(item)} />;
  return (
    <span className={`art${vid ? " vid" : ""}${cover ? " own-cover" : ""}`} style={{ "--ah": face.hue } as CSSProperties} aria-hidden="true">
      {backdrop && src && !broken ? <img className="blur" src={backdrop} alt="" loading="lazy" decoding="async" /> : null}
      {src && !broken ? <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} /> : null}
      {vid && playable ? <span className="play"><Icon name="play" /></span> : null}
      {badge ? <span className="badge">{badge}</span> : null}
    </span>
  );
}

/** A video's own page (YouTube, Vimeo, ...), opened in a new tab; the reader may play it in the platform's player instead (VideoEmbed). */
export function videoLink(item: ItemDTO): { href: string; label: string } | null {
  if (item.kind !== "video") return null;
  const href = safeHref(item.url);
  return href ? { href, label: isYouTube(href) ? t.playOnYouTube : t.openVideo } : null;
}

/** Said after the name of a link that opens another tab, for screen readers. */
export function NewTab() {
  return <span className="sr"> (opens in a new tab)</span>;
}

export function PublishedBy({ curator }: { curator: string | null }) {
  return curator ? <span className="published-by">{t.publishedBy}<span dir="auto">{curator}</span></span> : null;
}

/** Reading progress, shown only when there is some. Never colour alone: the number is always there. */
export function Progress({ value, label = t.readingProgress }: { value: number; label?: string }) {
  if (!(value > 0)) return null;
  const pct = Math.round(value * 100);
  return (
    <div className="prog">
      <span>{t.progress(label, pct)}</span>
      <div className="track" aria-hidden="true"><i style={{ width: `${pct}%` }} /></div>
    </div>
  );
}
