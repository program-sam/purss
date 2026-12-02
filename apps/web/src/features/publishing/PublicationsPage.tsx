import { useQuery } from "@tanstack/react-query";
import type { PublicationDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Icon } from "@purss/ui";
import { shortDate } from "../../lib/format.ts";
import { useSession } from "../../api/hooks.ts";
import { useNav } from "../../nav.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { usePurss } from "../../state/purss.tsx";
import { publicationsQuery } from "../shared/api.ts";
import { Loading, LoadFailed, Page } from "../shared/bits.tsx";
import { LinkRow } from "./LinkRow.tsx";

const t = app.publishing.publicationsPage;

function status(s: PublicationDTO, hosted: boolean): { label: string; tone: string; text: string } {
  if (s.takenDown) return { label: app.words.takenDown, tone: "failed", text: t.status.takenDownText(hosted ? t.status.purssTookItDown : t.status.adminTookItDown, s.takenDown.reason) };
  if (s.problem === "gone") return { label: t.status.notShowing, tone: "draft", text: t.status.gone };
  if (s.problem === "plan") return { label: t.status.notShowing, tone: "draft", text: t.status.plan };
  if (s.problem === "rules") return { label: t.status.notShowing, tone: "draft", text: t.status.rules };
  if (s.status === "published") return { label: t.status.public, tone: "published", text: t.status.publicText(!!s.listed) };
  if (s.status === "paused") return { label: app.words.paused, tone: "paused", text: t.status.pausedText };
  return { label: t.status.notPublishedYet, tone: "draft", text: t.status.preparedText };
}

function Card({ publication }: { publication: PublicationDTO }) {
  const ws = usePurss();
  const hosted = useSession().data?.installation.mode === "hosted";
  const nav = useNav();
  const overlays = useOverlays();
  const st = status(publication, hosted);
  const live = publication.status === "published" && !publication.problem && !publication.takenDown;
  const path = `/${publication.targetKind === "basket" ? "b" : "c"}/${publication.targetId}`;
  return (
    <article className="fx-pub" aria-labelledby={`pub-${publication.id}`}>
      <header>
        <div className="fx-grow">
          <h2 id={`pub-${publication.id}`} dir="auto">{publication.title || t.removed}</h2>
          <p className="fine">{publication.targetKind === "basket" ? app.words.basket : app.words.collection}{t.shownAs}<span dir="auto">{publication.curatorName}</span>{publication.noteCount ? t.publicNote(publication.noteCount) : ""}{publication.publishedAt ? t.firstPublished(shortDate(publication.publishedAt, Date.now(), ws.prefs.timezone)) : ""}</p>
        </div>
        <span className={`tag fx-status ${st.tone}`}>{st.label}</span>
      </header>
      <p className="fine" dir="auto">{st.text}</p>
      {live ? <div className="fx-links"><LinkRow label={app.words.page} url={publication.publicUrl} /><LinkRow label={app.words.feedCapital} url={publication.feedUrl} /></div> : null}
      {publication.problem !== "gone" ? (
        <div className="fx-acts-row">
          <Button onClick={() => overlays.open({ kind: "publish", target: publication.targetKind, targetId: publication.targetId, name: publication.title })}>{t.manage}</Button>
          <Button onClick={() => nav.goPath(path)}>{t.open(publication.targetKind)}</Button>
        </div>
      ) : null}
    </article>
  );
}

/** Everything this PURSS shows the world: each published basket and collection, and what state it is in. */
export function PublicationsPage() {
  const q = useQuery(publicationsQuery);
  const hosted = useSession().data?.installation.mode === "hosted";
  const list = q.data ?? [];
  return (
    <Page title={app.words.publishedPages} lead={t.lead}>
      {q.isPending ? <Loading /> : null}
      {q.isError ? <LoadFailed error={q.error} what={t.publicationsName} onRetry={() => void q.refetch()} /> : null}
      {q.data && !list.length ? (
        <div className="empty card-like">
          <h2>{t.nothingPublished}</h2>
          <p>{t.nothingPublishedBefore}<b>{app.words.publish}</b>{t.nothingPublishedAfter}</p>
        </div>
      ) : null}
      <div className="fx-stack">{list.map((s) => <Card key={s.id} publication={s} />)}</div>
      {list.length ? (
        <p className="fine"><Icon name="info" size="sm" />{t.visitorsSee(hosted ? t.purssCanTakeDown : t.adminsCanTakeDown)}</p>
      ) : null}
    </Page>
  );
}
