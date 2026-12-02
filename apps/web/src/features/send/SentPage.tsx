import { useEffect, useRef, useState } from "react";
import type { SendCardContent, SendPreviewDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Icon } from "@purss/ui";
import { useSession } from "../../api/hooks.ts";
import { ApiError } from "../../api/client.ts";
import { inApp } from "../../app-base.ts";
import { SendCard } from "./SendCard.tsx";
import { previewSend } from "./send-api.ts";
import { cardAction, cardDeepLink, copyableLink, deepLinkPath } from "./send-model.ts";
import { dropSentToken, heldSentToken, subscribeSentToken } from "./sent-capture.ts";
import "./send.css";

const t = app.send.page;

type Phase = { name: "inert" } | { name: "loading" } | { name: "shown"; preview: SendPreviewDTO } | { name: "expired" } | { name: "unreachable" };

/** Where a button goes: the ordinary Keep or Add source dialog on Home (signed in), or the sign-in page that comes back to it. Neither carries the token. */
function goTo(card: SendCardContent, signedIn: boolean): string | null {
  const link = cardDeepLink(card);
  const path = link ? deepLinkPath(link) : null;
  if (!path) return null;
  return signedIn ? inApp(path) : inApp(`/signin?next=${encodeURIComponent(path)}`);
}

/**
 * /app/sent: what the link in an email opens. It is outside the signed-in part of PURSS and shows nothing, and asks for nothing, until
 * Show is pressed (a mail program or a scanner that opens the link sees nothing). The token was taken out of the address and kept in memory
 * only (sent-token.ts); it goes in the body of one request and is never stored. Keeping or following needs an account: signed out, the
 * buttons lead to signing in and back to the ordinary dialog, with the address of the thing and nothing of the send.
 */
export function SentPage() {
  // A link opened in the same tab, changing only the fragment, brings a new token: the page starts again from nothing shown.
  const [token, setToken] = useState(heldSentToken);
  useEffect(() => subscribeSentToken(() => { const next = heldSentToken(); if (next) setToken(next); }), []);
  return <SentFor key={token ?? "none"} token={token} />;
}

function SentFor({ token }: { token: string | null }) {
  const session = useSession().data;
  const signedIn = session?.state === "signed_in";
  const [phase, setPhase] = useState<Phase>({ name: "inert" });
  const heading = useRef<HTMLHeadingElement>(null);
  const settled = phase.name === "shown" || phase.name === "expired";
  useEffect(() => { if (settled) heading.current?.focus(); }, [settled]);
  useEffect(() => () => dropSentToken(token), [token]);

  async function show() {
    if (!token || phase.name === "loading") return;
    setPhase({ name: "loading" });
    try {
      const preview = await previewSend(token);
      dropSentToken(token);
      setPhase({ name: "shown", preview });
    } catch (err) {
      setPhase(err instanceof ApiError && (err.status === 0 || err.status >= 500) ? { name: "unreachable" } : { name: "expired" });
    }
  }

  const shown = phase.name === "shown" ? phase.preview : null;
  const url = shown ? copyableLink(shown.card.url) : null;
  const action = shown ? cardAction(shown.card) : null;
  const next = shown ? goTo(shown.card, signedIn) : null;
  const follow = shown && shown.card.kind === "item" && shown.card.followAddress
    ? () => { const to = goTo({ ...shown.card, kind: "source" }, signedIn); if (to) window.location.assign(to); } : undefined;

  return (
    <main className="sp">
      <div className="sp-in">
        <div className="sp-brand"><Icon name="mark" />{t.brand}</div>
        <section className="sp-panel" aria-labelledby="sp-h">
          <h1 id="sp-h" ref={heading} tabIndex={-1}>{t.title}</h1>
          <div aria-live="polite" style={{ display: "grid", gap: 16 }}>
            {phase.name === "inert" || phase.name === "loading" ? (
              token ? (
                <>
                  <p className="lead">{t.inert}</p>
                  <div><Button variant="primary" disabled={phase.name === "loading"} onClick={() => void show()}>{phase.name === "loading" ? t.showing : t.show}</Button></div>
                </>
              ) : <p className="lead">{t.noLink}</p>
            ) : null}
            {phase.name === "expired" ? <p className="lead">{t.expired}</p> : null}
            {phase.name === "unreachable" ? (
              <>
                <p className="lead">{t.cantReach}</p>
                <div><Button onClick={() => void show()}>{t.tryAgain}</Button></div>
              </>
            ) : null}
            {shown ? (
              <>
                <p className="rc-from">
                  <span className="lbl">{t.sentBy}</span>
                  <span><b dir="auto"><bdi>{shown.sender.name}</bdi></b> <bdi dir="ltr" className="addr">{shown.sender.address}</bdi></span>
                </p>
                {shown.note ? <blockquote className="rc-note"><span className="lbl">{t.theirNote}</span><span className="rc-note-t" dir="auto">{shown.note}</span></blockquote> : null}
                <SendCard card={shown.card} headingLevel={2} onSource={follow} />
                <div className="sp-acts">
                  {action && next ? <a className="btn primary" href={next}>{action === "follow" ? (signedIn ? t.follow : t.signInToFollow) : (signedIn ? t.keep : t.signInToKeep)}</a> : null}
                  {url ? <a className="btn" href={url} target="_blank" rel="noopener noreferrer">{t.openOriginal}<Icon name="ext" size="sm" /></a> : null}
                </div>
                {signedIn ? null : <p className="fine">{t.signedOutHint}</p>}
                <p className="fine">{t.forwarded}</p>
              </>
            ) : null}
          </div>
        </section>
      </div>
    </main>
  );
}
