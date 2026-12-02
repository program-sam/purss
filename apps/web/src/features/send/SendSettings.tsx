import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SendBlockDTO, SendPeopleDTO, SendPersonDTO } from "@purss/domain";
import { app } from "@purss/translations/app";
import { Button, Check, Icon } from "@purss/ui";
import { del, messageOf } from "../../api/client.ts";
import { showsSavedCopy, useOfflineStatus } from "../../offline/status.ts";
import { useSavePreferences } from "../../state/prefs.ts";
import { usePurss } from "../../state/purss.tsx";
import { sameSession } from "../../state/session-change.ts";
import { useToasts } from "../../state/toasts.tsx";
import { Loading, LoadFailed } from "../shared/bits.tsx";
import { sendBlocksQuery, sendPeopleQuery, sendStatusQuery, skeys, useSendAccount } from "./send-api.ts";
import { settingsParts, withoutBlock, withoutPerson } from "./send-model.ts";
import "./send.css";

const t = app.send.settings;

function People({ people, onForget, onForgetAll }: { people: SendPersonDTO[]; onForget: (p: SendPersonDTO) => void; onForgetAll: () => void }) {
  if (!people.length) return null;
  return (
    <div className="field">
      <div className="lbl" id="ss-people">{t.addresses}</div>
      <ul className="ar-list scroll" aria-labelledby="ss-people">
        {people.map((p) => (
          <li key={p.id} className="ar-row">
            <span className="ar-addr" dir="ltr">{p.address}</span>
            <button type="button" className="ar-x" aria-label={app.send.combo.removeOne(p.address)} onClick={() => onForget(p)}>{app.send.combo.remove}</button>
          </li>
        ))}
      </ul>
      <Button className="ar-all" onClick={onForgetAll}>{t.forgetAll}</Button>
    </div>
  );
}

function Blocked({ blocks, onUnblock }: { blocks: SendBlockDTO[]; onUnblock: (b: SendBlockDTO) => void }) {
  if (!blocks.length) return null;
  return (
    <div className="field">
      <div className="lbl" id="ss-blocked">{t.blocked}</div>
      <ul className="ar-list scroll" aria-labelledby="ss-blocked">
        {blocks.map((b) => (
          <li key={b.id} className="ar-row">
            <span className="ar-addr"><b dir="auto"><bdi>{b.senderName}</bdi></b> <bdi className="addr" dir="ltr">{b.senderAddress}</bdi></span>
            <button type="button" className="ar-x word" aria-label={t.unblockOne(b.senderName)} onClick={() => onUnblock(b)}>{t.unblock}</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Settings → Notifications and New → Send: whether cards for what people send you appear, whether the addresses you send to are remembered (and
 * which, each with a remove button, and Forget all), and the senders you blocked (each with Unblock). Where this PURSS has no Send (off, or no
 * email set up) the switches are left out, but the addresses already remembered and the senders already blocked stay, until there are none.
 */
export function SendSettings() {
  const ws = usePurss();
  const qc = useQueryClient();
  const save = useSavePreferences();
  const { toast, say } = useToasts();
  const online = !showsSavedCopy(useOfflineStatus());
  const account = useSendAccount();
  const status = useQuery({ ...sendStatusQuery(account), enabled: online && !!account });
  const people = useQuery({ ...sendPeopleQuery(account), enabled: online && !!account });
  const blocks = useQuery({ ...sendBlocksQuery(account), enabled: online && !!account });
  const n = ws.prefs.notifications;

  if (status.isPending && online) return <Loading />;
  const parts = settingsParts({ unavailable: status.data?.unavailable, remember: ws.prefs.rememberAddresses && online, people: people.data?.people.length ?? 0, blocks: blocks.data?.length ?? 0 });
  if (!parts.toggles && !parts.addresses && !parts.blocked) return null;

  // What is said when a request answers is said only if this page is still the account's it was asked for: the announcement and the toasts are outside the frame that another tab's sign-in starts afresh.
  async function forget(p: SendPersonDTO) {
    const here = sameSession();
    try {
      await del(`/api/sends/people/${encodeURIComponent(p.id)}`);
      // It is gone now: the list shows that at once, whether or not asking for it again works.
      qc.setQueryData(skeys.people(account), (data: SendPeopleDTO | undefined) => withoutPerson(data, p.id));
      if (here()) say(app.send.combo.removed(p.address));
    }
    catch (err) { if (here()) toast(messageOf(err), { tone: "error" }); }
    void qc.invalidateQueries({ queryKey: skeys.people(account) });
  }
  async function forgetAll() {
    const here = sameSession();
    try {
      await del("/api/sends/people");
      qc.setQueryData(skeys.people(account), (data: SendPeopleDTO | undefined) => withoutPerson(data, null));
      if (here()) toast(t.forgotAll);
    } catch (err) { if (here()) toast(messageOf(err), { tone: "error" }); }
    void qc.invalidateQueries({ queryKey: skeys.people(account) });
  }
  async function unblock(b: SendBlockDTO) {
    const here = sameSession();
    try {
      await del(`/api/sends/blocks/${encodeURIComponent(b.id)}`);
      qc.setQueryData(skeys.blocks(account), (data: SendBlockDTO[] | undefined) => withoutBlock(data, b.id));
      if (here()) toast(t.unblocked);
    } catch (err) { if (here()) toast(messageOf(err), { tone: "error" }); }
    void qc.invalidateQueries({ queryKey: skeys.blocks(account) });
  }
  async function remember(on: boolean) {
    await save({ rememberAddresses: on });
    void qc.invalidateQueries({ queryKey: skeys.people(account) });
  }

  return (
    <fieldset className="field"><legend className="lbl" style={{ marginBottom: 6 }}>{t.title}</legend>
      {parts.toggles ? (
        <>
          <Check checked={n.include.sent} onChange={(v) => void save({ notifications: { ...n, include: { ...n.include, sent: v } } })}>{t.receive}</Check>
          <Check checked={ws.prefs.rememberAddresses} onChange={(v) => void remember(v)}>{t.remember}</Check>
        </>
      ) : null}
      {parts.addresses && online ? (
        people.isError ? <LoadFailed error={people.error} what={t.loadFailed} onRetry={() => void people.refetch()} />
          : people.data ? <People people={people.data.people} onForget={(p) => void forget(p)} onForgetAll={() => void forgetAll()} /> : <Loading />
      ) : null}
      {parts.blocked && online ? (
        blocks.isError ? <p className="state note" role="alert"><Icon name="info" /><span>{messageOf(blocks.error)}</span></p>
          : blocks.data ? <Blocked blocks={blocks.data} onUnblock={(b) => void unblock(b)} /> : null
      ) : null}
    </fieldset>
  );
}
