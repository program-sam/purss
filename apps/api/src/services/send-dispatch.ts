import { SEND_CARDS_MAX, newId } from "@purss/domain";
import type { SendCardContent, SendKind } from "@purss/domain";
import type { App } from "../app.ts";
import { emit } from "../app.ts";
import { drainSend, queueSend, recoverClaimed } from "../mail/send-lane.ts";
import type { Message } from "../mail/mailer.ts";
import { logMail, unsealMail } from "../mail/mailer.ts";
import { nowIso } from "../http.ts";
import { usableAccountSql } from "./deletion.ts";
import { getPreferences } from "./preferences.ts";
import { sendOff } from "./send-keys.ts";
import { windowStart } from "./send-limits.ts";
import { sendability } from "./send-targets.ts";
import { server } from "@purss/translations/server";

/*
 * Send's dispatch: what happens to a send after the sender has been answered. For each pending send one transaction decides, once,
 * everything about its recipient: whether the sender can still send it, whether it is still sendable, whether the address has had
 * enough from everyone today and the installation has had enough altogether, whether an account holds that address (confirmed,
 * usable, not blocking this sender, receiving on) and so gets a card and a notification, and whether the address has asked for no
 * email, so that the mail is queued or not. The decision, the card, the notification and the mail's place in the queue commit
 * together; the send is then never decided again, so an account that confirms the address later gets nothing. The mail is the same
 * for a member and a non-member, and nothing about the outcome is kept where the sender can read it.
 */

/** A send not decided after this long (Send was off or held) is dropped rather than delivered late. */
const STALE_MS = 24 * 3600_000;
const PER_PASS = 50;

type Pending = { id: string; sender_account_id: string; sender_name: string; sender_address: string; kind: SendKind; target_id: string; snapshot: string; note: string | null; recipient_key: string; sealed_message: string | null; created_at: string; expires_at: string };

/** Decide one send. Returns the account that was given a card, so its open sessions can be told once the transaction is over. */
function decide(app: App, id: string, now: number): { cardFor: string | null } | null {
  return app.db.tx(() => {
    const s = app.db.get<Pending>("SELECT id, sender_account_id, sender_name, sender_address, kind, target_id, snapshot, note, recipient_key, sealed_message, created_at, expires_at FROM sends WHERE id = ? AND state = 'pending'", id);
    if (!s) return null;
    const at = new Date(now).toISOString();
    const finish = (state: "done" | "dropped") => {
      if (app.db.run("UPDATE sends SET state = ?, sealed_message = NULL, decided_at = ? WHERE id = ? AND state = 'pending'", state, at, id).changes !== 1) throw new Error("a send was decided twice");
    };
    const message = s.sealed_message ? unsealMail(app, s.sealed_message) : null;
    const to = message ? (JSON.parse(message) as Message).to : null;
    const sender = app.db.get<{ email: string | null; email_verified_at: string | null }>(`SELECT email, email_verified_at FROM accounts WHERE id = ? AND ${usableAccountSql("accounts.id")}`, s.sender_account_id);
    const senderCan = !!sender?.email_verified_at && sender.email?.toLowerCase() === s.sender_address.toLowerCase()
      && !app.db.get("SELECT 1 FROM send_pauses WHERE sender_account_id = ?", s.sender_account_id);
    const since = windowStart(now);
    if (!to || !senderCan || Date.parse(s.expires_at) <= now || now - Date.parse(s.created_at) > STALE_MS
      || !sendability(app, s.sender_account_id, s.kind, s.target_id).ok
      || app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM send_reservations WHERE at > ?", since)!.n >= app.config.send.ceiling
      || app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM send_reservations WHERE recipient_key = ? AND at > ?", s.recipient_key, since)!.n >= app.config.send.perAddressLimit) {
      finish("dropped");
      return { cardFor: null };
    }

    // An account holds the address when it is confirmed there, and may be given a card when it can be used, isn't blocking this sender and receives sends.
    const holder = app.db.get<{ id: string }>(`SELECT id FROM accounts WHERE lower(email) = lower(?) AND email_verified_at IS NOT NULL AND ${usableAccountSql("accounts.id")}`, to);
    let cardFor: string | null = null;
    // A person holds at most SEND_CARDS_MAX cards (received and imported together, as an export and an import hold them): past that no card is made, and the email is unaffected.
    if (holder && !app.db.get("SELECT 1 FROM send_blocks WHERE account_id = ? AND sender_account_id = ?", holder.id, s.sender_account_id)
      && app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM received_cards WHERE account_id = ? AND removed_at IS NULL", holder.id)!.n < SEND_CARDS_MAX
      && getPreferences(app, holder.id).notifications.include.sent) {
      const card = newId("crd");
      if (app.db.run(
        `INSERT OR IGNORE INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, note, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        card, holder.id, s.id, s.kind, s.snapshot, s.sender_name, s.sender_address, s.note, at, s.expires_at).changes === 1) {
        const snapshot = JSON.parse(s.snapshot) as Pick<SendCardContent, "kind" | "title" | "itemKind" | "targetKind">;
        const type = server.send.notification.types[snapshot.kind === "item" ? snapshot.itemKind ?? "link" : snapshot.kind === "source" ? "source" : snapshot.targetKind ?? "link"] ?? server.send.notification.types.link!;
        app.db.run("INSERT INTO notifications (id, account_id, kind, title, body, dedup_key, data, created_at) VALUES (?, ?, 'sent', ?, ?, ?, ?, ?)",
          newId("ntf"), holder.id, server.send.notification.title(s.sender_name, type), snapshot.title, `sent:${s.id}`, JSON.stringify({ cardId: card }), at);
        cardFor = holder.id;
      }
    }
    // Mail goes to every address that hasn't asked for none, from anyone or from this sender.
    if (!app.db.get("SELECT 1 FROM mail_optouts WHERE recipient_key = ?", s.recipient_key)
      && !app.db.get("SELECT 1 FROM send_blocks WHERE recipient_key = ? AND sender_account_id = ?", s.recipient_key, s.sender_account_id)) {
      queueSend(app, s.id, s.sealed_message!, at);
    }
    // The ceilings count this whoever the sender is and whatever becomes of them: nothing deleted later gives it back.
    app.db.run("INSERT INTO send_reservations (recipient_key, at) VALUES (?, ?)", s.recipient_key, at);
    finish("done");
    return { cardFor };
  });
}

/**
 * Decide the sends waiting (maintenance tick, and right after one is accepted), then let the mail lane send what was queued. Nothing is
 * decided while Send is off, has no mail or is held; what waited past a day is dropped when it is next looked at.
 */
export function dispatchPending(app: App, at?: number): number {
  if (sendOff(app)) return 0;
  const now = at ?? Date.now();
  const ids = app.db.all<{ id: string }>("SELECT id FROM sends WHERE state = 'pending' ORDER BY created_at, id LIMIT ?", PER_PASS);
  let decided = 0;
  for (const { id } of ids) {
    const r = decide(app, id, now);
    if (!r) continue;
    decided++;
    if (r.cardFor) emit(app, r.cardFor, { type: "notification" });
  }
  drainSend(app, at);
  return decided;
}

const scheduled = new WeakMap<App, Set<NodeJS.Timeout>>();

/** Dispatch right after the response, not inside it (so the request takes the same time whoever the address belongs to). */
export function scheduleDispatch(app: App): void {
  const set = scheduled.get(app) ?? new Set<NodeJS.Timeout>();
  scheduled.set(app, set);
  const t = setTimeout(() => {
    set.delete(t);
    try { dispatchPending(app); } catch (err) { console.error("[api] handing on sends failed:", err instanceof Error ? err.message : err); }
  }, 0);
  t.unref();
  set.add(t);
}

/** Stop dispatching that was scheduled and hasn't run (shutdown, tests): what is pending stays pending for the next start. */
export function cancelScheduledDispatch(app: App): void {
  for (const t of scheduled.get(app) ?? []) clearTimeout(t);
  scheduled.get(app)?.clear();
}

/**
 * What has waited more than a day goes, whether or not anything is being drained: a send not yet decided, and a message that is queued. Nothing
 * delivered that late would be wanted, and a lane that can't run (Send off or held, account mail always busy) must not let them pile up.
 */
export function sweepStale(app: App, now = Date.now()): number {
  const cutoff = new Date(now - STALE_MS).toISOString();
  return app.db.tx(() => {
    const queued = app.db.all<{ id: string }>("SELECT id FROM send_queue WHERE state = 'queued' AND created_at < ?", cutoff);
    for (const q of queued) {
      app.db.run("DELETE FROM send_queue WHERE id = ?", q.id);
      logMail(app, "send", null, "", "expired");
    }
    return queued.length + app.db.run("UPDATE sends SET state = 'dropped', sealed_message = NULL, decided_at = ? WHERE state = 'pending' AND created_at < ?", new Date(now).toISOString(), cutoff).changes;
  });
}

/** From the maintenance tick. */
export function sendTick(app: App): void {
  sweepStale(app);
  if (sendOff(app)) return;
  recoverClaimed(app);
  dispatchPending(app);
  drainSend(app);
}

/**
 * At startup. With Send off or without email nothing can be handed on any more: what is pending and what waits in the queue is
 * dropped (a send delivered days late would be worse than none). A message claimed before a stop is given up, never sent again.
 */
export function recoverSends(app: App): number {
  recoverClaimed(app, { all: true });
  if (app.config.send.enabled && app.config.mail) return 0;
  const queued = app.db.run("DELETE FROM send_queue").changes;
  const pending = app.db.run("UPDATE sends SET state = 'dropped', sealed_message = NULL, decided_at = ? WHERE state = 'pending'", nowIso()).changes;
  return queued + pending;
}
