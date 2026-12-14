import { app } from "@purss/translations/app";
import { useSearch } from "@tanstack/react-router";
import { useBreakpoint } from "@purss/ui";
import { statsPlaceOf, useNav } from "../nav.ts";
import type { ListSearch } from "../nav.ts";
import { queueTitle, typesIn } from "../lib/list-filters.ts";
import { usePurss } from "../state/purss.tsx";
import { pageFor } from "../plugins.ts";
import { useCurrentPlace, usePathname } from "./place.ts";


export type Crumb = { label: string; to?: () => void };

/** Where the current page sits: its ancestors, then the page itself. */
export function useCrumbs(): Crumb[] {
  const ws = usePurss();
  const nav = useNav();
  const place = useCurrentPlace();
  const pathname = usePathname();
  const search = useSearch({ strict: false }) as ListSearch;
  const goHome = () => nav.go({ t: "home" });
  const crumbs: Crumb[] = [];
  if (place?.t === "home") crumbs.push({ label: app.words.home });
  else if (place?.t === "c") crumbs.push({ label: app.words.collections, to: goHome }, { label: ws.collectionById.get(place.id)?.name ?? app.words.collection });
  else if (place?.t === "s") {
    const s = ws.sourceById.get(place.id);
    const c = s ? ws.collectionById.get(s.collectionIds[0] ?? "") : undefined;
    crumbs.push({ label: app.words.collections, to: goHome });
    if (c) crumbs.push({ label: c.name, to: () => nav.go({ t: "c", id: c.id }) });
    crumbs.push({ label: s?.title ?? app.words.source });
  } else if (place?.t === "b") crumbs.push({ label: app.words.baskets }, { label: ws.basketById.get(place.id)?.name ?? app.words.basket });
  else if (place?.t === "r") crumbs.push({ label: queueTitle(typesIn(search.type)) });
  else if (statsPlaceOf(pathname)) {
    const sp = statsPlaceOf(pathname)!;
    crumbs.push({ label: app.words.collections, to: goHome });
    if (sp.t === "c") crumbs.push({ label: ws.collectionById.get(sp.id)?.name ?? app.words.collection, to: () => nav.go(sp) });
    else {
      const s = ws.sourceById.get(sp.id);
      const c = s ? ws.collectionById.get(s.collectionIds[0] ?? "") : undefined;
      if (c) crumbs.push({ label: c.name, to: () => nav.go({ t: "c", id: c.id }) });
      crumbs.push({ label: s?.title ?? app.words.source, to: () => nav.go(sp) });
    }
    crumbs.push({ label: app.words.statistics });
  } else {
    const page = pageFor(pathname);
    if (page?.parent) crumbs.push({ label: page.parent.label, to: () => nav.goPath(page.parent!.to) });
    crumbs.push({ label: page?.title ?? app.words.home });
  }
  return crumbs;
}

/** The way back up, as a small line above the page's heading. Without a bar the page names itself in its heading,
 *  so only the ancestors you can go to are shown, and not the Collections root: Home is always one click away.
 *  Phones and tablets show the trail in their bar instead. */
export function Trail() {
  const crumbs = useCrumbs();
  const bp = useBreakpoint();
  if (bp === "sm" || bp === "xs") return null;
  const up = crumbs.slice(0, -1).filter((c, i) => c.to && !(i === 0 && c.label === app.words.collections));
  if (!up.length) return null;
  return (
    <nav className="trail" aria-label="Breadcrumb">
      <ol>{up.map((c, i) => <li key={i}><button type="button" onClick={c.to}><bdi>{c.label}</bdi></button></li>)}</ol>
    </nav>
  );
}
