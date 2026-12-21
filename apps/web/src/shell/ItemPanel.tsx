import { app } from "@purss/translations/app";
import { useItemActions } from "../state/actions.ts";
import { Fragment, type MouseEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ItemDetail } from "@purss/domain";
import { Avatar, Button, Icon, IconButton, usePicture } from "@purss/ui";
import { messageOf, post } from "../api/client.ts";
import { itemDetailQuery, keys } from "../api/queries.ts";
import { LoadingBlocks } from "../components/Loading.tsx";
import { Art, NewTab, Progress, useFace, videoLink } from "../components/item-bits.tsx";
import { VideoEmbed } from "../components/VideoEmbed.tsx";
import { PictureSlideshow } from "../components/PictureSlideshow.tsx";
import { embedFor, readOn } from "../lib/embeds.ts";
import { RenameTitle } from "./RenameTitle.tsx";
import { ACTIVE_STATES, KIND_LABELS, workflowLabel } from "../lib/constants.ts";
import { statusButton } from "../lib/status-label.ts";
import { prepareArticleHtml, showStoredPictures } from "../lib/article-html.ts";
import { dateTime, dayTime, shortDate } from "../lib/format.ts";
import { bannerCovers, displayAuthors, isTimeBased, itemDate, itemExcerpt, lengthText, offeredLink, originalLink, publishedApart, safeHref, shownPicture } from "../lib/items.ts";
import { splitLinks } from "../lib/links.ts";
import { useNav } from "../nav.ts";
import { usePending, usePendingMark } from "../outbox/hooks.ts";
import { openHold } from "../state/open-hold.ts";
import { seenNotices, useSeenNotice } from "../state/seen-notice.ts";
import { useToasts } from "../state/toasts.tsx";
import { useItemMenus } from "../state/item-menus.tsx";
import { useCurrentPlace } from "./place.ts";
import { usePopups } from "../state/popups.tsx";
import type { MenuEntry } from "@purss/ui";
import { usePurss } from "../state/purss.tsx";
import { useCachedItem } from "../api/use-item.ts";
import { MediaSection } from "../player/MediaSection.tsx";
import { clock } from "../player/logic.ts";
import { DownloadSection } from "../downloads/DownloadSection.tsx";
import { useDeviceArticle } from "../downloads/hooks.ts";
import { NotesSection, ReaderHighlights, useHighlightedHtml } from "../annotations/Annotations.tsx";
import { useAnnotations } from "../annotations/use-annotations.ts";
import type { ViewAnnotation } from "../annotations/outbox.ts";
import { PageNav } from "../components/PageNav.tsx";
import { ItemReminder } from "../components/ItemReminder.tsx";
import { DownloadedTag } from "../downloads/DownloadedTag.tsx";
import { useDisplayMode } from "../lib/display.ts";
import { useReadingProgress } from "../lib/reading-progress.ts";
import { frameCheckQuery } from "../lib/originals.ts";
import { platform } from "../platform/index.ts";
import { WebPane } from "./WebPane.tsx";

const t = app.shell.itemPanel;

/** The reader: sanitised content, honest capture status, state and basket controls. */
export function ItemPanel({ itemId }: { itemId: string }) {
  const nav = useNav();
  const actions = useItemActions();
  // While a readable copy is being made the panel looks again now and then, so the result appears without a reload.
  const detail = useQuery({ ...itemDetailQuery(itemId), refetchInterval: (q) => (q.state.data?.captures.some((c) => c.level === "pending") ? 4000 : false) });
  const cached = useCachedItem(itemId);
  const item = cached ?? detail.data;
  const opened = useRef<string | null>(null);

  useEffect(() => {
    if (item && opened.current !== item.id) { opened.current = item.id; openHold.open(item); void actions.markOpened(item.id); }
  }, [item, actions]);
  // The "Marked as seen" line belongs to the item while it is open here: closing the panel or opening another takes it away. (Leaving is decided a moment after the cleanup, so a replayed effect in development does not end the opening that is under way.)
  useEffect(() => { seenNotices.hold(); return () => seenNotices.release(); }, []);
  // Lists keep this item where it was, still New, until the panel closes or another item opens.
  useEffect(() => { openHold.stay(); return () => openHold.release(); }, []);

  if (!item) {
    return (
      <>
        <div className="panel-bar">
          <button type="button" className="ibtn back" aria-label="Back to list" onClick={() => nav.openItem(undefined)}><Icon name="back" /><span className="bl" aria-hidden="true">{app.words.back}</span></button>
          <span className="src" />
          <IconButton label="Close details" data-fk="close" onClick={() => nav.openItem(undefined)}><Icon name="x" /></IconButton>
        </div>
        <div className="panel-body" id="panel-body">
          {detail.isError ? (
            <div className="empty"><h2>{t.unavailable}</h2><p>{messageOf(detail.error)}</p><Button onClick={() => nav.openItem(undefined)}>{app.words.close}</Button></div>
          ) : <LoadingBlocks label={t.loadingItem}><div className="skel" style={{ height: 24, width: "70%" }} /><div className="skel" style={{ height: 14, marginTop: 14 }} /><div className="skel" style={{ height: 14, width: "85%", marginTop: 14 }} /></LoadingBlocks>}
        </div>
      </>
    );
  }
  return <PanelBody itemId={itemId} detail={detail.data} loading={detail.isPending} />;
}

const NO_ANNOTATIONS: readonly ViewAnnotation[] = [];

function PanelBody({ itemId, detail, loading }: { itemId: string; detail: ItemDetail | undefined; loading: boolean }) {
  const ws = usePurss();
  const nav = useNav();
  const actions = useItemActions();
  const menus = useItemMenus();
  // Opened from a basket, the item was saved on purpose: the state menu offers no Ignored.
  const inBasket = useCurrentPlace()?.t === "b";
  const popups = usePopups();
  const qc = useQueryClient();
  const { toast } = useToasts();
  const item = useCachedItem(itemId) ?? detail!;
  const face = useFace(item);
  const source = item.sourceId ? ws.sourceById.get(item.sourceId) : undefined;
  const video = item.kind === "video";
  const media = isTimeBased(item.kind);
  // A video page plays here in its platform's own player; a publisher's file plays in PURSS's player instead (MediaSection).
  const embed = item.media ? null : embedFor(item.url);
  const site = embed || item.media ? null : readOn(item.url);
  // An episode's cover stands above it, on a blurred copy of itself: its own, or the show's art when it has none or it fails to load.
  const [coversBroken, setCoversBroken] = useState<readonly string[]>([]);
  const cover = bannerCovers(item, source?.iconUrl).find((c) => !coversBroken.includes(c.src));
  const coverSrc = usePicture(cover?.src);
  const coverSmall = usePicture(cover?.small);
  const bannered = !!cover && !!coverSrc;
  const postPicture = shownPicture(item.imageUrl);
  const gallery = detail?.gallery ?? [];
  // The item's page; for a podcast's episode, or when the link is only the audio or video file, the show's website or nothing.
  const offered = offeredLink(item, source, detail?.enclosures);
  const href = offered?.href ?? null;
  const play = offered?.of === "item" ? videoLink(item) : null;
  const pending = usePending(item.id);
  const seen = useSeenNotice(item.id);
  const markPending = usePendingMark(item.id);
  const [showLatest, setShowLatest] = useState(false);
  const [showPartial, setShowPartial] = useState(false);
  const [renaming, setRenaming] = useState(false);
  useEffect(() => { setShowLatest(false); setShowPartial(false); setRenaming(false); }, [itemId]);
  // A page from another site shown over the article: the original, or a link in the article.
  const [web, setWeb] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [barBottom, setBarBottom] = useState(48);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => setBarBottom(bar.offsetTop + bar.offsetHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  // In a browser the server says beforehand whether the original allows a frame, so pressing the button can decide at once.
  const originalCheck = useQuery({ ...frameCheckQuery(href ?? ""), enabled: platform.frames && !!href && !embed });
  const originalHere = !!platform.webView || (platform.frames && originalCheck.data?.frame === true);
  const latest = showLatest && !!detail?.latestHtml;
  // A capture that is only part of the page is not the article: the feed's own text comes first and the capture waits behind a toggle (it is shown when the feed sent no text).
  const partial = latest ? null : detail?.partialCopy ?? null;
  const partialShown = !!partial && (showPartial || !detail?.contentHtml);
  // PURSS has only the feed's summary, and a download on this device read the article from the publisher's page: that is shown.
  const deviceArticle = useDeviceArticle(itemId);
  const fromDevice = !!deviceArticle && !latest && !partialShown && !!(detail?.summaryOnly || detail?.contentOmitted);
  const shown = fromDevice ? deviceArticle.html : partialShown ? partial!.html : latest ? detail?.latestHtml : detail?.contentHtml;
  const html = useMemo(() => (shown ? prepareArticleHtml(shown, { dropCitation: !!item.doi, video: video ? { pictureUrl: item.imageUrl } : undefined, cover: bannered && cover.own ? item.imageUrl : null }) : null), [shown, item.doi, video, bannered, cover?.own, item.imageUrl]);
  const ann = useAnnotations(itemId, item.annotatedAt);
  // Highlights belong to PURSS's text, never to an article kept on this device only.
  const highlighted = useHighlightedHtml(html, fromDevice ? NO_ANNOTATIONS : ann.annotations);
  const proseRef = useRef<HTMLDivElement>(null);
  const proseHtml = highlighted.html ?? html;
  // Pictures kept with the copy, put in each time the article's markup is replaced.
  useLayoutEffect(() => { if (proseRef.current && proseHtml) showStoredPictures(proseRef.current, platform.transport.picture); }, [proseHtml, loading]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const display = useDisplayMode();
  useEffect(() => { bodyRef.current?.scrollTo({ top: 0 }); }, [itemId]);
  // Opening an item moves focus to its heading, so it is announced and the next Tab starts inside it; Escape gives focus back to the row.
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { titleRef.current?.focus({ preventScroll: true }); }, [itemId]);
  // Once the title scrolls away, the bar names the item beside its source.
  const [titleGone, setTitleGone] = useState(false);
  // Scrolled past, or under a page from another site: the bar names the item and keeps State and Keep within reach.
  const titled = titleGone || !!web;
  useEffect(() => {
    const h = titleRef.current;
    if (!h || !bodyRef.current) return;
    const io = new IntersectionObserver(([e]) => setTitleGone(!e!.isIntersecting), { root: bodyRef.current });
    io.observe(h);
    return () => io.disconnect();
  }, [itemId, renaming]);
  // Reading progress follows how far the person scrolled the article, and reopening goes back to where it was left (lib/reading-progress.ts).
  useReadingProgress(bodyRef, { itemId, ready: !!html && !media, contentKey: html, saved: item.progress, save: (id, progress) => void actions.saveProgress(id, progress) });
  const collections = detail?.collections ?? [];
  const tz = ws.prefs.timezone;
  // An episode whose feed gave no length shows the one its player found, once it has played.
  const heard = media ? detail?.playback?.durationSeconds : null;
  const lenTxt = lengthText(item) || (heard ? clock(heard) : "");
  const published = publishedApart(item);
  const kept = item.basketIds.length > 0;
  const keptName = item.basketIds.length === 1 ? ws.basketById.get(item.basketIds[0]!)?.name ?? "" : t.baskets(item.basketIds.length);
  const status = statusButton(item.workflow, item.kind);
  const stateEntries = () => [...ACTIVE_STATES, ...(inBasket ? [] : ["ignored" as const])].map<MenuEntry>((k) => ({
    type: "radio", label: workflowLabel(k, item.kind), on: item.workflow === k, onSelect: () => void actions.setWorkflow([item.id], k),
  }));
  // On the reading path one click moves the item a step on, and the chevron beside it opens every state; at the end it opens the menu.
  const openStates = (e: MouseEvent<HTMLButtonElement>) => popups.menu(e.currentTarget, stateEntries(), "State");
  const stateControl = (keyed: boolean) => status.next ? (
    <span className={`st-split st st-${item.workflow}`}>
      <button type="button" className="mbtn st-go" aria-label={status.aria} onClick={() => void actions.setWorkflow([item.id], status.next!)}>{status.text}</button>
      <button type="button" className="mbtn st-more" aria-haspopup="menu" aria-label={status.menuAria} title={status.menuAria.split(".")[0]} onClick={openStates}><Icon name="chev" size="sm" /></button>
    </span>
  ) : (
    <button type="button" className={`mbtn st st-${item.workflow}`} aria-haspopup="menu" aria-label={status.aria} onClick={openStates}>
      {keyed && status.keyed ? <span className="k">{app.words.state}</span> : null}{status.text}<Icon name="chev" size="sm" />
    </button>
  );
  // Only PURSS's own answer says a copy was kept; until then the panel says so, and never prints a date it does not have.
  const keptLine = pending ? t.keeping
    : t.keptIn(keptName);
  const summaryOnly = !!detail?.summaryOnly && !media;
  const excerpt = itemExcerpt(item);
  /** The address to frame for `url`, when the server said its page allows it (a browser only); the link's own fragment stays. */
  const frameAddress = (url: string): string | null => {
    const c = qc.getQueryData(frameCheckQuery(url).queryKey);
    if (!c?.frame) return null;
    const framed = new URL(c.url);
    if (!framed.hash) framed.hash = new URL(url).hash;
    return framed.href;
  };
  /** A link to another site in the reader's own places for them (`data-inapp`): the original button, the article, the excerpt. */
  const outsideLink = (target: EventTarget): string | null => {
    const a = (target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
    const url = a?.closest("[data-inapp]") ? safeHref(a.href) : null;
    return url && new URL(url).origin !== location.origin ? url : null;
  };
  /** Such a link opens over the article where this app can show it; otherwise outside PURSS, as before. */
  function openLink(e: MouseEvent<HTMLElement>) {
    const url = e.defaultPrevented ? null : outsideLink(e.target);
    if (!url) return;
    const plain = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
    const here = !plain ? null : platform.webView ? url : platform.frames ? frameAddress(url) : null;
    if (here) { e.preventDefault(); setWeb(here); return; }
    // In a browser the link opens a new tab by itself; the apps open it outside PURSS.
    if (!platform.frames) { e.preventDefault(); platform.openExternal(url); }
  }
  /** In a browser, a link about to be pressed is checked first, so the press can decide at once. */
  function checkLink(e: SyntheticEvent<HTMLElement>) {
    const url = platform.frames ? outsideLink(e.target) : null;
    if (url) void qc.prefetchQuery(frameCheckQuery(url)).catch(() => undefined);
  }

  async function retryCapture() {
    try {
      await post(`/api/items/${encodeURIComponent(item.id)}/capture/retry`);
      await qc.invalidateQueries({ queryKey: keys.item(item.id) });
      toast(t.retrying);
    } catch (err) { toast(messageOf(err), { tone: "error" }); }
  }

  return (
    <>
      <div ref={barRef} className={`panel-bar${titled ? " titled" : ""}`}>
        <button type="button" className="ibtn back" aria-label="Back to list" onClick={() => nav.openItem(undefined)}><Icon name="back" /><span className="bl" aria-hidden="true">{app.words.back}</span></button>
        {source ? (
          <button type="button" className="src" aria-label={`Open source ${source.title}`} onClick={() => nav.go({ t: "s", id: source.id })}>
            <Avatar hue={face.hue} initials={face.initials} src={face.iconUrl} size={26} /><span className="nm"><bdi>{source.title}</bdi></span>
          </button>
        ) : <span className="src"><Avatar hue={face.hue} initials={face.initials} src={face.iconUrl} size={26} /><span className="nm"><bdi>{face.name}</bdi></span></span>}
        {titled ? <span className="pt" aria-hidden="true" dir="auto">{item.title}</span> : null}
        {titled ? (
          // Scrolled past the actions: State and Keep stay within reach in the bar.
          <span className="pb-acts">
            {stateControl(false)}
            <button type="button" className={`mbtn${kept ? " kept-on" : ""}`} aria-haspopup="menu" aria-label={kept ? `Kept in ${keptName}. Change baskets` : "Keep in a basket"} onClick={(e) => menus.openKeep(item, e.currentTarget)}>
              <Icon name="bookmark" /><span className="pb-kl">{kept ? app.words.kept : app.words.keep}</span></button>
          </span>
        ) : null}
        <button type="button" className="ibtn" aria-haspopup="menu" aria-label="More for this item" onClick={(e) => popups.menu(e.currentTarget, [
            ...menus.linkEntries(item),
            ...(detail?.renamable ? [{ label: app.words.rename, icon: "pencil" as const, onSelect: () => setRenaming(true) }] : []),
          ], "More for this item")}><Icon name="more" /><span className="ml" aria-hidden="true">{app.words.more}</span></button>
        <IconButton label="Close details" data-fk="close" onClick={() => nav.openItem(undefined)}><Icon name="x" /></IconButton>
      </div>
      {/* Under a page from another site the article keeps its place, hidden. */}
      <div className="panel-body" id="panel-body" ref={bodyRef} tabIndex={-1} onClick={openLink} onPointerOver={checkLink} onFocus={checkLink}
        style={web ? { visibility: "hidden" } : undefined}>
        {/* A kept Instagram post shows its kept pictures, the platform's own post only on request (a reel's video plays there). */}
        {gallery.length ? <PictureSlideshow key={item.id} pictures={gallery} label={`Pictures of the post: ${item.title}`} /> : null}
        {video || embed ? <div>{embed ? <VideoEmbed key={item.id} item={item} face={face} embed={embed} autoload={!!embed.post && !gallery.length} /> : play ? <a className="art-link" href={play.href} target="_blank" rel="noopener noreferrer" aria-label={`${play.label}: ${item.title} (opens in a new tab)`}><Art item={item} face={face} playable /></a> : <Art item={item} face={face} />}</div> : null}
        {/* A post's picture comes from the post (Bluesky's feed carries none), so it is not in the text: shown above it, once. */}
        {item.kind === "post" && !gallery.length && postPicture && !(html ?? "").includes(postPicture) ? <img className="p-pic" src={postPicture} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" /> : null}
        {/* One element with and without a cover, so a cover that arrives while the item is open moves neither focus nor scroll. */}
        <div className={bannered ? "p-head has-cover" : "p-head"}>
          {bannered ? <span className="cover-bg" aria-hidden="true">{coverSmall ? <img src={coverSmall} alt="" /> : null}</span> : null}
          {bannered ? <img className="cover" src={coverSrc} alt="" decoding="async" onError={() => { const broken = cover!.src; setCoversBroken((b) => [...b, broken]); }} /> : null}
          <div className="p-heading">
            {renaming ? <RenameTitle itemId={item.id} title={item.title} onDone={() => setRenaming(false)} /> : <h2 className="p-title" ref={titleRef} tabIndex={-1} dir="auto">{item.title}</h2>}
            {item.author ? <p className="p-by" dir="auto">{displayAuthors(item.author)}</p> : null}
            <p className="p-meta dotted">
              <span>{KIND_LABELS[item.kind]}</span>
              {lenTxt && !summaryOnly ? <span>{lenTxt}{media ? "" : t.readSuffix}</span> : null}
              {published ? <>
                <span>{t.published}<time dateTime={published} title={dateTime(published, tz)}>{dayTime(published, { timeZone: tz })}</time></span>
                <span>{t.arrived}<time dateTime={itemDate(item)} title={dateTime(itemDate(item), tz)}>{dayTime(itemDate(item), { timeZone: tz, sameDayAs: published })}</time></span>
              </> : <time dateTime={itemDate(item)} title={dateTime(itemDate(item), tz)}>{shortDate(itemDate(item), Date.now(), tz)}</time>}
              {collections.map((c) => <span key={c.id}><bdi>{c.name}</bdi></span>)}
              {item.doi ? <span className="nowrap">{t.doi(item.doi)}</span> : null}
              <DownloadedTag itemId={item.id} />
            </p>
            {seen ? <p className="fine p-seen">{t.markedSeen}<button type="button" className="link" onClick={() => void actions.undoSeenMarker(seen)}>{t.undo}</button></p> : null}
          </div>
          {/* Listen or Watch leads: it is what an episode is for, and the file it plays is never the "original". */}
          {detail?.media ? <MediaSection item={{ ...detail, media: detail.media }} /> : null}
        </div>
        <div className="p-acts" role="group" aria-label="Item actions">
          {stateControl(true)}
          <button type="button" className={`mbtn${kept ? " kept-on" : ""}`} aria-haspopup="menu" onClick={(e) => menus.openKeep(item, e.currentTarget)}>
            <Icon name="bookmark" />{kept ? <><span className="kin">{t.keptInLabel}</span><span className="k" dir="auto">{keptName}</span></> : app.words.keep}<Icon name="chev" size="sm" />
          </button>
          {href ? <a className={`mbtn${item.media || detail?.captures.some((c) => c.level === "fulltext" || c.level === "browser") || html && html.length > 1500 ? "" : " go"}`} href={href} target="_blank" rel="noopener noreferrer" data-inapp="">{embed ? t.openOn(embed.platform) : site ? t.openOn(site) : offered?.of === "show" ? app.words.openTheShowSWebsite : video && play ? play.label : app.words.openOriginal}{originalHere ? null : <NewTab />}<Icon name="ext" size="sm" /></a> : null}
        </div>
        {kept ? <ItemReminder itemId={item.id} /> : null}
        {markPending ? <p className="fine p-pend" role="status"><Icon name="clock" size="sm" />{t.notSent}</p> : null}
        {!html && !loading && excerpt ? <p className="p-ex" dir="auto" data-inapp="">{splitLinks(excerpt).map((p, i) => (p.href ? <a key={i} href={p.href} target="_blank" rel="noopener noreferrer nofollow">{p.text}</a> : <Fragment key={i}>{p.text}</Fragment>))}</p> : null}
        {!loading && !fromDevice && (detail?.contentOmitted || summaryOnly) ? (
          <p className="p-warn p-sum" role="note"><Icon name="info" /><span>{t.summaryOnly}</span></p>
        ) : null}
        {item.curatorNote ? <p className="p-quote"><b>{t.from(face.curator ?? t.curatorFallback)}</b>{item.curatorNote}</p> : null}
        {source?.health === "login" ? <p className="p-warn"><Icon name="key" /><span>{app.words.fullTextNeedsALoginTitles}</span></p> : null}
        {media ? null : <Progress value={item.progress} />}
        {detail ? <DownloadSection item={detail} /> : null}
        {loading ? <><hr /><LoadingBlocks label={t.loadingText}><div className="skel" style={{ height: 14 }} /><div className="skel" style={{ height: 14, width: "90%", marginTop: 10 }} /><div className="skel" style={{ height: 14, width: "75%", marginTop: 10 }} /></LoadingBlocks></>
          : html ? <><hr />
            {detail?.changedSinceKept ? (
              <p className="fine kept-note">{showLatest ? t.showingLatest : t.originalChanged}{" "}
                <button type="button" className="link" onClick={() => setShowLatest((v) => !v)}>{showLatest ? t.showKept : t.showLatest}</button></p>
            ) : null}
            {fromDevice ? (
              <p className="fine kept-note" role="note">{t.fromDevice(dateTime(deviceArticle.savedAt, tz))}</p>
            ) : null}
            {partial ? (
              <p className="fine kept-note" role="note">{partial.note}{" "}
                {detail?.contentHtml ? <button type="button" className="link" onClick={() => setShowPartial((v) => !v)}>{partialShown ? t.showFeedText : t.showSaved}</button> : null}</p>
            ) : null}
            <div className="prose" dir="auto" data-inapp="" ref={proseRef} dangerouslySetInnerHTML={{ __html: highlighted.html ?? html }} />
            {fromDevice ? null : <ReaderHighlights proseRef={proseRef} ann={ann} textRef={(partialShown ? partial!.ref : latest ? detail?.latestRef : detail?.contentRef) ?? null} />}</> : null}
        <hr />
        <NotesSection ann={ann} detached={highlighted.detached} hasText={!!html && !fromDevice} proseRef={proseRef} tz={tz} />
        <section className="p-copy" aria-label="About your copy">
          {detail?.captures.length ? (
            <ul className="caps" aria-label="What was kept">
              {detail.captures.map((c) => (
                <li key={c.id} className="cap"><Icon name={c.level === "failed" ? "alert" : c.level === "pending" ? "clock" : "check"} size="sm" /><span>{c.label}{c.level === "browser" ? t.capturedOn(shortDate(c.createdAt, Date.now(), tz)) : ""}{c.note ? `. ${c.note}` : ""}<small> · <time dateTime={c.createdAt}>{dateTime(c.createdAt, tz)}</time></small>
                  {(c.level === "failed" || c.level === "partial") && originalLink(item, source, detail.enclosures) ? <>{" "}<button type="button" className="link" onClick={() => void retryCapture()}>{app.words.tryAgain}</button></> : null}</span></li>
              ))}
            </ul>
          ) : null}
          {item.basketIds.length ? <p className="fine">{t.keptNote(keptLine)}</p>
            : <p className="fine">{t.notKept}</p>}
        </section>
      </div>
      {web ? <WebPane url={web} top={barBottom} onClose={() => { setWeb(null); bodyRef.current?.focus({ preventScroll: true }); }} /> : null}
      {display === "eink" && !web ? <PageNav target={bodyRef} what="article" /> : null}
    </>
  );
}
