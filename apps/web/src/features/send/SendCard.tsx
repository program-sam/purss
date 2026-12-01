import type { SendCardContent } from "@purss/domain";
import { initialsFor } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Avatar, Icon } from "@purss/ui";
import type { ItemKind } from "@purss/domain";
import { KIND_LABELS } from "../../lib/constants.ts";
import "./send.css";

const t = app.send.card;

/** The word for what the card is: an item's kind, a source, or a published page. */
export function cardKindLabel(card: Pick<SendCardContent, "kind" | "itemKind">): string {
  if (card.kind === "source") return app.send.kinds.source;
  if (card.kind === "publication") return app.send.kinds.publication;
  return (card.itemKind && (KIND_LABELS as Record<string, string | undefined>)[card.itemKind as ItemKind]) || KIND_LABELS.link;
}

/**
 * What a send shows of the thing sent: a tile (the source's own icon where this PURSS knows it, otherwise its colour and initials),
 * the title, where it is from and a short summary. Everything in it was written by someone else, so it is isolated for its own direction.
 * `onSource` makes the source's name a button that looks the source up, for a card that can be followed.
 */
export function SendCard({ card, iconUrl, onSource, headingLevel = 3 }: { card: SendCardContent; iconUrl?: string | null; onSource?: () => void; headingLevel?: 2 | 3 | 4 }) {
  const Heading = `h${headingLevel}` as "h3";
  const tile = card.source
    ? <Avatar hue={card.source.hue} initials={card.source.initials} src={iconUrl} size={44} />
    : card.kind === "publication"
      ? <span className="sc-page" aria-hidden="true"><Icon name="link" /></span>
      : <Avatar hue={210} initials={initialsFor(card.title)} src={iconUrl} size={44} />;
  return (
    <article className="sc" aria-label={card.title}>
      <div className="sc-tile">{tile}</div>
      <div className="sc-body">
        <p className="sc-kind">
          <span>{cardKindLabel(card)}</span>
          {card.host ? <><span aria-hidden="true">·</span><bdi dir="ltr">{card.host}</bdi></> : null}
        </p>
        <Heading className="sc-title" dir="auto">{card.title}</Heading>
        {card.kind === "item" && card.source ? (
          <p className="sc-from" dir={onSource ? "auto" : undefined}>
            {onSource
              ? <button type="button" className="sc-source" aria-haspopup="dialog" title={t.openSource} onClick={onSource}><bdi>{card.source.title}</bdi></button>
              : <bdi>{t.from(card.source.title)}</bdi>}
          </p>
        ) : null}
        {card.kind === "publication" && card.curator ? <p className="sc-from"><bdi>{t.by(card.curator)}</bdi></p> : null}
        {card.summary ? <p className="sc-sum" dir="auto">{card.summary}</p> : null}
      </div>
    </article>
  );
}
