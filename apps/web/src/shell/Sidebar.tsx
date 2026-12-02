import { app } from "@purss/translations/app";
import type { PlanUsage, CollectionDTO, SourceDTO } from "@purss/domain";
import { Avatar, Icon } from "@purss/ui";
import type { IconName } from "@purss/ui";
import { formatCount, plural } from "../lib/format.ts";
import { setHints, toggleGroup, useHints, useOpenGroups } from "../state/ui-store.ts";
import { useOverlays } from "../state/overlays.tsx";
import { usePopups } from "../state/popups.tsx";
import { usePurss } from "../state/purss.tsx";
import { useSession } from "../api/hooks.ts";
import { useNav } from "../nav.ts";
import type { Place } from "../nav.ts";
import { purssPages } from "../plugins.ts";
import { hasKeyboard } from "../lib/returning.ts";
import { FirstVisitQuestion } from "../dialogs/FirstVisitQuestion.tsx";
import { InterfaceUpdateQuestion } from "./InterfaceUpdates.tsx";
import { ActivityIndicator } from "./ActivityIndicator.tsx";
import { VisitTracker } from "./VisitTracker.tsx";
import { PlanUsageMeter, PlanUsagePanel, planUsageLine } from "./PlanUsage.tsx";
import { useCurrentPlace, usePathname } from "./place.ts";

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
const t = app.shell.sidebar;
export const SEARCH_KEY = isMac ? t.searchKeyMac : t.searchKey;
const SEARCH_SPOKEN = isMac ? t.searchSpokenMac : t.searchSpoken;
/** A phone or tablet has no keyboard to hint at. */
const KEYBOARD = typeof window === "undefined" || hasKeyboard((q) => window.matchMedia(q).matches);

/** Health marker with a text alternative; never colour alone. Nothing for a healthy source. */
export function HealthMark({ source }: { source: SourceDTO }) {
  const map: Partial<Record<SourceDTO["health"], { icon: IconName; label: string; cls?: string }>> = {
    login: { icon: "key", label: t.needsLogin, cls: "login" },
    quiet: { icon: "moon", label: source.healthText ?? t.quiet },
    paused: { icon: "pause", label: app.words.paused },
    error: { icon: "alert", label: source.healthText ?? t.cantBeChecked, cls: "login" },
    reconnect: { icon: "link", label: source.healthText ?? t.needsReconnecting, cls: "login" },
    pending: { icon: "clock", label: app.words.gettingTheFirstItems },
  };
  const m = map[source.health];
  if (!m) return null;
  return <span className={`hm ${m.cls ?? ""}`} role="img" aria-label={m.label} title={m.label}><Icon name={m.icon} /></span>;
}

/** A filter that is on: on a source for its own filter, on a collection for the one that covers all its sources. */
function FilterMark({ basic, smart }: { basic: boolean; smart: boolean }) {
  if (!basic && !smart) return null;
  const label = basic && smart ? t.bothFiltersOn : basic ? t.basicFilterOn : t.smartFilterOn;
  return <span className="hm" role="img" aria-label={label} title={label}><Icon name="filter" /></span>;
}

function SourceRow({ s, place }: { s: SourceDTO; place: Place | null }) {
  const nav = useNav();
  const here = place?.t === "s" && place.id === s.id;
  return (
    <li>
      <button type="button" data-source={s.id} className={`srow${here ? " sel" : ""}`} aria-current={here ? "page" : undefined} onClick={() => nav.go({ t: "s", id: s.id })}>
        <Avatar hue={s.hue} initials={s.initials} src={s.iconUrl} size={20} />
        <span className="nm" dir="auto">{s.title}</span>
        {s.curator ? <span className="published-by">{t.publishedBy(s.curator)}</span> : null}
        <span className="sp" />
        <FilterMark basic={s.basicFiltered} smart={s.aiFiltered} />
        <HealthMark source={s} />
        {s.newCount ? <span className="cnt" title={t.newCount(formatCount(s.newCount))}>{formatCount(s.newCount)}<span className="u">{app.words.newSpaced}</span></span> : null}
      </button>
    </li>
  );
}

function Group({ id, label, sources, collection, place }: { id: string; label: string; sources: SourceDTO[]; collection?: CollectionDTO; place: Place | null }) {
  const nav = useNav();
  const hints = useHints();
  const open = useOpenGroups().includes(id);
  const here = !!collection && place?.t === "c" && place.id === collection.id;
  const fresh = collection ? collection.newCount : sources.reduce((n, s) => n + s.newCount, 0);
  const expandable = !collection || collection.mode === "sources";
  // A closed group holding the source you're on marks its name, so you can still see where you are.
  const within = !open && place?.t === "s" && sources.some((s) => s.id === place.id);
  const toggle = () => toggleGroup(id);
  // Long groups show their first few sources, plus the one you're on, until "Show all".
  const all = hints.showAll.includes(id);
  const toggleAll = () => setHints({ showAll: all ? hints.showAll.filter((x) => x !== id) : [...hints.showAll, id] });
  const shown = all ? sources : sources.filter((s, i) => i < GROUP_PREVIEW || (place?.t === "s" && place.id === s.id));
  return (
    <li className="group">
      <div className={`grow${here ? " sel" : ""}${within ? " within" : ""}`}>
        {expandable ? (
          <button type="button" className="chev" aria-expanded={open} aria-label={`${label}, ${plural(sources.length, "source")}`} onClick={toggle}><Icon name="chev" /></button>
        ) : <span className="chev-gap" />}
        {collection ? (
          <button type="button" data-collection={collection.id} className="glabel" aria-current={here ? "page" : undefined} onClick={() => nav.go({ t: "c", id: collection.id })}>
            {collection.emoji ? <span className="gem" aria-hidden="true">{collection.emoji}</span> : null}<bdi>{collection.name}</bdi>
          </button>
        ) : <span className="glabel loose">{label}</span>}
        {collection ? <FilterMark basic={collection.basicFiltered} smart={collection.aiFiltered} /> : null}
        {!open && fresh ? <span className="cnt" title={t.newCount(fresh)}>{fresh}<span className="u">{app.words.newSpaced}</span></span> : null}
      </div>
      {open && expandable ? (
        <ul className="srcs">
          {sources.length ? shown.map((s) => <SourceRow key={s.id} s={s} place={place} />) : <li><p className="fine side-empty">{t.noSources}</p></li>}
          {sources.length > GROUP_PREVIEW ? (
            <li><button type="button" className="more-srcs" aria-expanded={all} onClick={toggleAll}>{all ? t.showFewer : t.showAll(sources.length)}</button></li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

/** Sources shown per sidebar group before "Show all". */
const GROUP_PREVIEW = 6;

/**
 * onToggle: a docked sidebar carries its own collapse or expand button, as the page has no bar above it.
 * onClose: a drawer carries a Close button, as the page behind it can't be reached while it is open.
 */
export function Sidebar({ mode, onToggle, onClose }: { mode: "full" | "rail"; onToggle?: () => void; onClose?: () => void }) {
  const ws = usePurss();
  const nav = useNav();
  const place = useCurrentPlace();
  const pathname = usePathname();
  const overlays = useOverlays();
  const popups = usePopups();
  const session = useSession().data;
  // A copy saved offline by an earlier version has no planUsage; the meter waits for the next refresh.
  const planUsage = (ws.data as { planUsage?: PlanUsage }).planUsage ?? null;
  const paused = ws.data.paused ?? null;
  const hosted = session?.installation.mode === "hosted";
  const pages = purssPages.filter((p) => p.nav && (!p.adminOnly || session?.account?.isAdmin) && (!p.available || (!!session && p.available(session.installation))));
  // A single administrator page sits under More rather than under a heading with the same name.
  const adminOnly = pages.filter((p) => p.adminOnly);
  const morePages = pages.filter((p) => !p.adminOnly || adminOnly.length === 1);
  const adminPages = adminOnly.length > 1 ? adminOnly : [];
  const addTo = place?.t === "c" ? place.id : place?.t === "s" ? ws.sourceById.get(place.id)?.collectionIds[0] : undefined;
  const openAdd = () => overlays.open({ kind: "add-source", collectionId: addTo });
  const openPlanUsage = (anchor: HTMLElement, up: boolean) => { if (planUsage) popups.panel(anchor, hosted ? "Your plan" : "Your limits", () => <PlanUsagePanel planUsage={planUsage} paused={paused} onPlan={hosted ? () => overlays.open({ kind: "settings", tab: "plan" }) : undefined} />, { up }); };
  const planUsageLabel = planUsage ? `${planUsageLine(planUsage)}${paused ? ". New items are paused" : ""}. Show your ${hosted ? "plan" : "limits"}` : "";
  const homeHere = place?.t === "home";
  const readHere = place?.t === "r";

  if (mode === "rail") {
    return (
      <div className="rail">
        <FirstVisitQuestion /><InterfaceUpdateQuestion /><VisitTracker />
        <span className="mark" aria-hidden="true"><Icon name="mark" /></span>
        {onToggle ? <button type="button" className="rbtn" data-fk="tside" data-tip={t.expandSidebar} aria-label={t.expandSidebar} aria-expanded={false} onClick={onToggle}><Icon name="sidebar" /></button> : null}
        <button type="button" className="rail-add" data-tip={app.words.addSource} aria-label={app.words.addSource} data-fk="add" onClick={openAdd}><Icon name="plus" /></button>
        <button type="button" className={`rbtn${homeHere ? " sel" : ""}`} data-tip={app.words.home} aria-label={app.words.home} aria-current={homeHere ? "page" : undefined} onClick={() => nav.go({ t: "home" })}><Icon name="home" /></button>
        <button type="button" className={`rbtn${readHere ? " sel" : ""}`} data-tip={app.words.toRead} aria-label={app.words.toRead} aria-current={readHere ? "page" : undefined} onClick={() => nav.go({ t: "r", id: "toread" })}><Icon name="item" /></button>
        <button type="button" className="rbtn" data-tip={t.searchTip(SEARCH_SPOKEN)} aria-label={`Search, shortcut ${SEARCH_SPOKEN}`} onClick={() => overlays.open({ kind: "palette" })}><Icon name="search" /></button>
        <hr />
        <div className="rail-scroll">
          {ws.collections.map((c) => {
            const sel = (place?.t === "c" && place.id === c.id) || (place?.t === "s" && ws.sourceById.get(place.id)?.collectionIds.includes(c.id));
            return (
              <button key={c.id} type="button" className={`rbtn${sel ? " sel" : ""}`} data-tip={c.name} aria-current={place?.t === "c" && place.id === c.id ? "page" : undefined}
                aria-label={`${c.name}, ${plural(c.sourceIds.length, "source")}${c.newCount ? `, ${c.newCount} new` : ""}`} data-collection={c.id} onClick={() => nav.go({ t: "c", id: c.id })}>
                {/* The collection's own emoji, else its first source's icon, so collections are told apart in the rail. */}
                {/* The tile, then the collection's name under it, so a collection never reads as one of its sources. */}
                {c.emoji || !ws.sourcesOf(c)[0] ? <span className="rtile" aria-hidden="true">{c.emoji || c.name[0]?.toUpperCase()}</span>
                  : <span className="rtile src" aria-hidden="true"><Avatar hue={ws.sourcesOf(c)[0]!.hue} initials={ws.sourcesOf(c)[0]!.initials} src={ws.sourcesOf(c)[0]!.iconUrl} size={24} /></span>}
                <span className="rname" aria-hidden="true" dir="auto">{c.name}</span>{c.newCount ? <i className="dot" /> : null}
              </button>
            );
          })}
          <button type="button" className="rbtn" data-tip={app.words.newCollection} aria-label={app.words.newCollection} onClick={() => overlays.open({ kind: "new-collection" })}><Icon name="folder" /></button>
          <hr />
          {ws.data.baskets.map((b) => {
            const sel = place?.t === "b" && place.id === b.id;
            return (
              <button key={b.id} type="button" data-basket={b.id} className={`rbtn${sel ? " sel" : ""}`} data-tip={b.name} aria-current={sel ? "page" : undefined} aria-label={`${b.name}, ${plural(b.itemCount, "item")}`} onClick={() => nav.go({ t: "b", id: b.id })}>
                <Icon name="basket" /><span className="bn" aria-hidden="true">{b.itemCount}</span>
              </button>
            );
          })}
          {pages.map((p) => <button key={p.path} type="button" className={`rbtn${pathname === p.path ? " sel" : ""}`} data-tip={p.nav!.label} aria-label={p.nav!.label} onClick={() => nav.goPath(p.path)}><Icon name={p.nav!.icon} /></button>)}
        </div>
        <ActivityIndicator rail />
        {planUsage ? <button type="button" className="rbtn" data-tip={planUsageLine(planUsage)} aria-haspopup="dialog" aria-label={planUsageLabel} onClick={(e) => openPlanUsage(e.currentTarget, false)}><PlanUsageMeter planUsage={planUsage} /></button> : null}
        <button type="button" className="rbtn" data-tip={app.words.settings} aria-label={app.words.settings} onClick={() => overlays.open({ kind: "settings" })}><Icon name="gear" /></button>
      </div>
    );
  }

  return (
    <>
      <FirstVisitQuestion /><InterfaceUpdateQuestion /><VisitTracker />
      <div className="side-head">
        {/* A drawer opens under the top bar, which already names the app and who is signed in, so it starts with Add source. */}
        {onToggle ? <>
          <div className="brand"><span className="mark" aria-hidden="true"><Icon name="mark" /></span>{"PURSS"}
            <button type="button" className="ibtn side-collapse" data-fk="tside" aria-label="Collapse sidebar" aria-expanded={true} onClick={onToggle}><Icon name="sidebar" /></button></div>
          {session?.account?.displayName ? <p className="fine" style={{ margin: "-6px 4px 0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.account.displayName}</p> : null}
        </> : null}
        {onClose ? <div className="drawer-close"><button type="button" className="ibtn" aria-label="Close sidebar" onClick={onClose}><Icon name="x" /></button></div> : null}
        <button type="button" className="btn primary lg" data-fk="add" onClick={openAdd}><Icon name="plus" />{app.words.addSource}</button>
        <div className="side-nav">
          <button type="button" className={`nav-row${homeHere ? " sel" : ""}`} aria-current={homeHere ? "page" : undefined} onClick={() => nav.go({ t: "home" })}><Icon name="home" />{app.words.home}</button>
          <button type="button" className={`nav-row${readHere ? " sel" : ""}`} aria-current={readHere ? "page" : undefined} onClick={() => nav.go({ t: "r", id: "toread" })}><Icon name="item" />{app.words.toRead}</button>
          <button type="button" className="pill-search" aria-label={KEYBOARD ? `Search, shortcut ${SEARCH_SPOKEN}` : "Search"} onClick={() => overlays.open({ kind: "palette" })}><Icon name="search" />{app.words.search}{KEYBOARD ? <kbd aria-hidden="true">{SEARCH_KEY}</kbd> : null}</button>
        </div>
      </div>
      <nav className="side-scroll" aria-label="Collections and baskets">
        <div className="sec-head"><h2 id="h-col">{app.words.collections}</h2><button type="button" className="quiet" onClick={() => overlays.open({ kind: "new-collection" })}><Icon name="plus" size="sm" />{app.words.newCollection}</button></div>
        <ul aria-labelledby="h-col">
          {ws.collections.map((c) => <Group key={c.id} id={c.id} label={c.name} collection={c} sources={ws.sourcesOf(c)} place={place} />)}
          {ws.looseSources.length ? <Group id="loose" label={t.looseSources} sources={ws.looseSources} place={place} /> : null}
        </ul>
        {!ws.collections.length && !ws.looseSources.length ? <p className="fine side-empty">{t.collectionsEmpty}</p> : null}
        <div className="sec-head"><h2 id="h-bk">{app.words.baskets}</h2><button type="button" className="quiet" onClick={() => overlays.open({ kind: "basket-form" })}><Icon name="plus" size="sm" />{app.words.newBasket}</button></div>
        <ul aria-labelledby="h-bk">
          {ws.data.baskets.map((b) => {
            const sel = place?.t === "b" && place.id === b.id;
            return (
              <li key={b.id}>
                <button type="button" data-basket={b.id} className={`bk${sel ? " sel" : ""}`} aria-current={sel ? "page" : undefined} onClick={() => nav.go({ t: "b", id: b.id })}>
                  <Icon name="basket" /><span className="nm" dir="auto">{b.name}</span><span className="n">{plural(b.itemCount, app.words.item)}</span>
                </button>
              </li>
            );
          })}
        </ul>
        {!ws.data.baskets.length ? <p className="fine side-empty">{t.basketsEmpty}</p> : null}
        {morePages.length ? (
          <>
            <div className="sec-head"><h2 id="h-more">{app.words.more}</h2></div>
            <ul aria-labelledby="h-more">
              {morePages.map((p) => <li key={p.path}><button type="button" className={`bk${pathname === p.path ? " sel" : ""}`} aria-current={pathname === p.path ? "page" : undefined} onClick={() => nav.goPath(p.path)}><Icon name={p.nav!.icon} /><span className="nm">{p.nav!.label}</span></button></li>)}
            </ul>
          </>
        ) : null}
        {adminPages.length ? (
          <>
            <div className="sec-head"><h2 id="h-admin">{app.words.administration}</h2></div>
            <ul aria-labelledby="h-admin">
              {adminPages.map((p) => <li key={p.path}><button type="button" className={`bk${pathname === p.path ? " sel" : ""}`} aria-current={pathname === p.path ? "page" : undefined} onClick={() => nav.goPath(p.path)}><Icon name={p.nav!.icon} /><span className="nm">{p.nav!.label}</span></button></li>)}
            </ul>
          </>
        ) : null}
      </nav>
      <div className="side-act"><ActivityIndicator /></div>
      <div className="side-foot">
        {planUsage ? <button type="button" className="stor" aria-haspopup="dialog" aria-label={planUsageLabel} onClick={(e) => openPlanUsage(e.currentTarget, true)}><PlanUsageMeter planUsage={planUsage} /><span>{planUsageLine(planUsage)}</span>{paused ? <Icon name="alert" /> : null}</button> : <span className="stor" />}
        <button type="button" className="set" onClick={() => overlays.open({ kind: "settings" })}><Icon name="gear" />{app.words.settings}</button>
      </div>
    </>
  );
}
