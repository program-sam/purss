import { useEffect, useRef, useState } from "react";
import type { SendPreviewDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Icon } from "@purss/ui";
import { useSession } from "../../api/hooks.ts";
import { ApiError } from "../../api/client.ts";
import { inApp } from "../../app-base.ts";
import { useNav } from "../../nav.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { SendCard } from "./SendCard.tsx";
import { previewSend } from "./send-api.ts";
import { cardOpens, copyableLink, pageActions } from "./send-model.ts";
import { dropSentToken, heldSentToken, subscribeSentToken } from "./sent-capture.ts";
import "./send.css";

const t = app.send.page;

type Phase = { name: "inert" } | { name: "loading" } | { name: "shown"; preview: SendPreviewDTO } | { name: "expired" } | { name: "unreachable" };

/**
 * /app/sent: what the link in an email opens. It is outside the signed-in part of PURSS and shows nothing, and asks for nothing, until
 * Show is pressed (a mail program or a scanner that opens the link sees nothing). The token was taken out of the address and kept in memory
 * only (sent-capture.ts); it goes in the body of one request and is never stored. Keeping or following needs an account. Signed in, the
 * button opens the ordinary Keep or Add source dialog on Home from the card in memory; signed out, it says to sign in and then open the
 * link in the email again. Nothing of the card is ever put in an address, so none can be lost to its length or to signing in.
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
  const overlays = useOverlays();
  const nav = useNav();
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
  const offered = shown ? pageActions(shown.card, signedIn) : null;
  /** Open the ordinary dialog for the card, on Home. */
  const open = (which: "main" | "source") => {
    const popup = shown ? cardOpens(shown.card, which) : null;
    if (!popup) return;
    overlays.open(popup);
    nav.go({ t: "home" });
  };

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
                <SendCard card={shown.card} headingLevel={2} onSource={offered?.source === "dialog" ? () => open("source") : undefined} />
                <div className="sp-acts">
                  {url ? <a className="btn" href={url} target="_blank" rel="noopener noreferrer">{t.openOriginal}<Icon name="ext" size="sm" /></a> : null}
                  {offered?.main ? (offered.main.how === "dialog"
                    ? <Button variant="primary" aria-haspopup="dialog" onClick={() => open("main")}>{offered.main.action === "follow" ? t.follow : t.keep}</Button>
                    : <a className="btn primary" href={inApp("/signin")}>{offered.main.action === "follow" ? t.signInToFollow : t.signInToKeep}</a>) : null}
                  {offered?.source === "sign-in" ? <a className="btn sp-more" href={inApp("/signin")}>{t.signInToFollowSource}</a> : null}
                </div>
                {!signedIn && (offered?.main || offered?.source) ? <p className="fine">{t.signedOutHint}</p> : null}
                <p className="fine">{t.forwarded}</p>
              </>
            ) : null}
          </div>
        </section>
      </div>
    </main>
  );
}
