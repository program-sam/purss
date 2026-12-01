import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SendBlockDTO, SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Check, Icon } from "@purss/ui";
import { del, messageOf } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useSavePreferences } from "../../state/prefs.ts";
import { usePurss } from "../../state/purss.tsx";
import { useToasts } from "../../state/toasts.tsx";
import { Loading, LoadFailed } from "../shared/bits.tsx";
import { sendBlocksQuery, sendPeopleQuery, sendStatusQuery, skeys } from "./send-api.ts";
import "./send.css";

const t = app.send.settings;

function People({ people, onForget, onForgetAll }: { people: SendPersonDTO[]; onForget: (p: SendPersonDTO) => void; onForgetAll: () => void }) {
  return (
    <div className="field">
      <div className="lbl" id="ss-people">{t.addresses}</div>
      {people.length ? (
        <>
          <ul className="ss-list" aria-labelledby="ss-people">
            {people.map((p) => (
              <li key={p.id} className="ss-row">
                <span className="fx-grow"><span className="addr" dir="ltr">{p.address}</span></span>
                <Button aria-label={t.forgetOne(p.address)} onClick={() => onForget(p)}>{t.forget}</Button>
              </li>
            ))}
          </ul>
          <div><Button onClick={onForgetAll}>{t.forgetAll}</Button></div>
        </>
      ) : <p className="fine">{t.noAddresses}</p>}
    </div>
  );
}

function Blocked({ blocks, onUnblock }: { blocks: SendBlockDTO[]; onUnblock: (b: SendBlockDTO) => void }) {
  return (
    <div className="field">
      <div className="lbl" id="ss-blocked">{t.blocked}</div>
      {blocks.length ? (
        <ul className="ss-list" aria-labelledby="ss-blocked">
          {blocks.map((b) => (
            <li key={b.id} className="ss-row">
              <span className="fx-grow"><b dir="auto"><bdi>{b.senderName}</bdi></b><span className="addr fine" dir="ltr">{b.senderAddress}</span></span>
              <Button aria-label={t.unblockOne(b.senderName)} onClick={() => onUnblock(b)}>{t.unblock}</Button>
            </li>
          ))}
        </ul>
      ) : <p className="fine">{t.noBlocked}</p>}
    </div>
  );
}

/**
 * Settings → Notifications and New → Send: whether cards for what people send you appear, whether the addresses you send to are remembered (and
 * which, each with Forget), and the senders you blocked (each with Unblock). Hidden where this PURSS has no Send.
 */
export function SendSettings() {
  const ws = usePurss();
  const qc = useQueryClient();
  const save = useSavePreferences();
  const { toast, say } = useToasts();
  const online = !showsSavedCopy(useOfflineStatus());
  const status = useQuery({ ...sendStatusQuery, enabled: online });
  const people = useQuery({ ...sendPeopleQuery, enabled: online });
  const blocks = useQuery({ ...sendBlocksQuery, enabled: online });
  const n = ws.prefs.notifications;

  if (status.isPending && online) return <Loading />;
  if (!status.data || status.data.unavailable === "off" || status.data.unavailable === "no_mail") return null;

  async function forget(p: SendPersonDTO) {
    try { await del(`/api/sends/people/${encodeURIComponent(p.id)}`); say(app.send.combo.forgot(p.address)); }
    catch (err) { toast(messageOf(err), { tone: "error" }); }
    void qc.invalidateQueries({ queryKey: skeys.people });
  }
  async function forgetAll() {
    try { await del("/api/sends/people"); toast(t.forgotAll); } catch (err) { toast(messageOf(err), { tone: "error" }); }
    void qc.invalidateQueries({ queryKey: skeys.people });
  }
  async function unblock(b: SendBlockDTO) {
    try { await del(`/api/sends/blocks/${encodeURIComponent(b.id)}`); toast(t.unblocked); } catch (err) { toast(messageOf(err), { tone: "error" }); }
    void qc.invalidateQueries({ queryKey: skeys.blocks });
  }
  async function remember(on: boolean) {
    await save({ rememberAddresses: on });
    void qc.invalidateQueries({ queryKey: skeys.people });
  }

  return (
    <fieldset className="field"><legend className="lbl" style={{ marginBottom: 6 }}>{t.title}</legend>
      <Check checked={n.include.sent} onChange={(v) => void save({ notifications: { ...n, include: { ...n.include, sent: v } } })} hint={t.receiveHint}>{t.receive}</Check>
      <Check checked={ws.prefs.rememberAddresses} onChange={(v) => void remember(v)} hint={t.rememberHint}>{t.remember}</Check>
      {ws.prefs.rememberAddresses && online ? (
        people.isError ? <LoadFailed error={people.error} what={t.loadFailed} onRetry={() => void people.refetch()} />
          : people.data ? <People people={people.data.people} onForget={(p) => void forget(p)} onForgetAll={() => void forgetAll()} /> : <Loading />
      ) : null}
      {online ? (
        blocks.isError ? <p className="state note" role="alert"><Icon name="info" /><span>{messageOf(blocks.error)}</span></p>
          : blocks.data ? <Blocked blocks={blocks.data} onUnblock={(b) => void unblock(b)} /> : null
      ) : null}
    </fieldset>
  );
}
