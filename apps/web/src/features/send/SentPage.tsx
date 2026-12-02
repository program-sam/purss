import { useEffect, useRef, useState } from "react";
import type { SendPreviewDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Icon } from "@purss/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "../../api/hooks.ts";
import { keys } from "../../api/queries.ts";
import { ApiError } from "../../api/client.ts";
import { inApp } from "../../app-base.ts";
import { useNav } from "../../nav.ts";
import { useOverlays } from "../../state/overlays.tsx";
import { sessionConfirmed, useSessionEpoch } from "../../state/session-change.ts";
import { SendCard } from "./SendCard.tsx";
import { previewSend } from "./send-api.ts";
import { cardOpens, copyableLink, pageActions } from "./send-model.ts";
import { bindSentToken, dropSentToken, forgetSentToken, heldSentToken, judgeToken, sameHeld, subscribeSentToken } from "./sent-capture.ts";
import "./send.css";

const t = app.send.page;

type Phase = { name: "loading" } | { name: "shown"; preview: SendPreviewDTO } | { name: "expired" } | { name: "unreachable" };

/**
 * /app/sent: what the link in an email opens. It is outside the signed-in part of PURSS and shows the card at once. The token was taken out
 * of the address and kept in memory and in the state of the history entry (sent-capture.ts), so a reload of the tab shows the card again;
 * it goes in the body of one request, with no referrer, and is stored nowhere else. Keeping or following needs an account. Signed in, the
 * button opens the ordinary Keep or Add source dialog on Home from the card in memory; signed out, it says to sign in and then open the
 * link in the email again. Nothing of the card is ever put in an address, so none can be lost to its length or to signing in. With no
 * token at all, it says to open the link in the email again.
 */
export function SentPage() {
  const epoch = useSessionEpoch();
  const answer = useSession().data;
  const confirmed = sessionConfirmed.has(answer);
  // Who is signed in ("" for no one), once it is known: the token is used only for the session that saved it. The answer held from before another tab changed the account is not it.
  const session = answer && confirmed ? answer.account?.id ?? "" : null;
  // A link opened in the same tab, changing only the fragment, brings a new token: the page starts again from nothing shown. An account change takes the token away.
  const [held, setHeld] = useState(heldSentToken);
  useEffect(() => subscribeSentToken(() => setHeld((now) => { const next = heldSentToken(); return sameHeld(now, next) ? now : next; })), []);
  const verdict = judgeToken(held, session);
  // A link is waiting on a session answer that isn't confirmed (the refresh after the change of account failed, or only a saved copy came): ask again, once for each link.
  const qc = useQueryClient();
  const waitingFor = held && answer && !confirmed ? held.token : null;
  useEffect(() => { if (waitingFor) void qc.refetchQueries({ queryKey: keys.session }).catch(() => undefined); }, [waitingFor, qc]);
  // An entry saved by another session is refused, and what it held is forgotten.
  useEffect(() => { if (verdict === "refuse") forgetSentToken(); }, [verdict]);
  const token = verdict === "use" ? held!.token : null;
  // The router replaced the entry's state when it started, without the token; the entry keeps it, with its session, so a reload of the tab shows the card again.
  useEffect(() => { if (token && session !== null) bindSentToken(token, session); }, [token, session]);
  return <SentFor key={`${epoch}:${token ?? "none"}`} token={token} waiting={verdict === "wait"} />;
}

function SentFor({ token, waiting }: { token: string | null; waiting: boolean }) {
  const session = useSession().data;
  const signedIn = session?.state === "signed_in";
  const overlays = useOverlays();
  const nav = useNav();
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const settled = phase.name === "shown" || phase.name === "expired";
  useEffect(() => { if (settled) heading.current?.focus(); }, [settled]);
  useEffect(() => () => dropSentToken(token), [token]);
  useEffect(() => {
    if (!token) return;
    let live = true;
    previewSend(token).then(
      (preview) => { if (live) setPhase({ name: "shown", preview }); },
      (err) => { if (live) setPhase(err instanceof ApiError && (err.status === 0 || err.status >= 500) ? { name: "unreachable" } : { name: "expired" }); },
    );
    return () => { live = false; };
  }, [token, attempt]);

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
            {!token && !waiting ? <p className="lead">{t.noLink}</p> : null}
            {waiting || (token && phase.name === "loading") ? <p className="state" role="status"><span className="spin" aria-hidden="true" /><span className="sr">{app.words.loading}</span></p> : null}
            {phase.name === "expired" ? <p className="lead">{t.expired}</p> : null}
            {phase.name === "unreachable" ? (
              <>
                <p className="lead">{t.cantReach}</p>
                <div><Button onClick={() => { setPhase({ name: "loading" }); setAttempt((n) => n + 1); }}>{t.tryAgain}</Button></div>
              </>
            ) : null}
            {shown ? (
              <>
                <p className="rc-from"><b dir="auto"><bdi>{shown.sender.name}</bdi></b> <bdi dir="ltr" className="addr">{shown.sender.address}</bdi></p>
                {shown.note ? <blockquote className="rc-note"><span className="rc-note-t" dir="auto">{shown.note}</span></blockquote> : null}
                <SendCard card={shown.card} headingLevel={2} onSource={offered?.source === "dialog" ? () => open("source") : undefined} />
                <div className="sp-acts">
                  {url ? <a className="btn" href={url} target="_blank" rel="noopener noreferrer">{t.openOriginal}<Icon name="ext" size="sm" /></a> : null}
                  {offered?.main ? (offered.main.how === "dialog"
                    ? <Button variant="primary" aria-haspopup="dialog" onClick={() => open("main")}>{offered.main.action === "follow" ? t.follow : t.keep}</Button>
                    : <a className="btn primary" href={inApp("/signin")}>{offered.main.action === "follow" ? t.signInToFollow : t.signInToKeep}</a>) : null}
                  {offered?.source === "sign-in" ? <a className="btn sp-more" href={inApp("/signin")}>{t.signInToFollowSource}</a> : null}
                </div>
                {!signedIn && (offered?.main || offered?.source) ? <p className="fine">{t.signedOutHint}</p> : null}
              </>
            ) : null}
          </div>
        </section>
      </div>
    </main>
  );
}
