import { SEND_NOTE_MAX, SEND_PEOPLE_MAX, newId, sendRequestSchema } from "@purss/domain";
import type { SendAnswer, SendKind, SendPeopleDTO, SendStatusDTO, SendabilityDTO, SendUnavailable } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { HttpError, addSeconds, badRequest, conflict, gone, nowIso, parse, rateLimit } from "../http.ts";
import { sentCardMail } from "../mail/templates.ts";
import { sealMail } from "../mail/mailer.ts";
import { randomToken, sha256 } from "../secrets.ts";
import { getPreferences, setPreferences } from "./preferences.ts";
import { mailIcon } from "./icons.ts";
import { assertDiskRoom } from "./storage.ts";
import { recipientKey, requestFingerprint, scopedToken, sendOff } from "./send-keys.ts";
import { SEND_KEEP_DAYS, sendLimitsOf, sendUse, windowStart } from "./send-limits.ts";
import { scheduleDispatch } from "./send-dispatch.ts";
import { sendability } from "./send-targets.ts";
import type { Sendable } from "./send-targets.ts";
import { cleanText, containsWebAddress, parseAddress } from "./send-text.ts";
import { server } from "@purss/translations/server";

/*
 * Send, the sender's side: accepting a send, and what the dialog asks before and around it.
 *
 * Accepting is one transaction that depends only on the sender's own data and the request: a confirmed, active sender who isn't
 * paused; a request id (the same id with the same request is the same send and gets the same answer, another request under it is
 * refused); a target of their own that can be sent now; their limits. The answer is always `{ ok: true }`. Whether the address belongs
 * to an account, has asked for no email, is blocked or has had enough from everyone is decided afterwards, by dispatch
 * (send-dispatch.ts), and shows nowhere the sender can read. The email is built here and sealed, so the database alone never holds
 * an address or a link's token.
 */


export const sendAvailability = (app: App, accountId: string): SendUnavailable | null => {
  const off = sendOff(app);
  if (off) return off;
  const a = app.db.get<{ email: string | null; email_verified_at: string | null }>("SELECT email, email_verified_at FROM accounts WHERE id = ?", accountId);
  if (!a?.email || !a.email_verified_at) return "unconfirmed";
  if (app.db.get("SELECT 1 FROM send_pauses WHERE sender_account_id = ?", accountId)) return "paused";
  return null;
};

/** The sender's confirmed address and the name that shows with it (their display name, else the part of the address before the @). */
export function senderIdentity(app: App, accountId: string): { name: string; address: string } | null {
  const a = app.db.get<{ email: string | null; email_verified_at: string | null; display_name: string | null }>("SELECT email, email_verified_at, display_name FROM accounts WHERE id = ?", accountId);
  if (!a?.email || !a.email_verified_at) return null;
  return { name: cleanText(a.display_name, 80) || cleanText(a.email.split("@")[0], 80) || a.email, address: a.email };
}

export function sendStatus(app: App, p: Principal): SendStatusDTO {
  const unavailable = sendAvailability(app, p.accountId);
  const who = senderIdentity(app, p.accountId);
  return { available: unavailable === null, unavailable, replyTo: who?.address ?? null, senderName: who?.name ?? "", remember: getPreferences(app, p.accountId).rememberAddresses };
}

const blockedMessage: Record<Extract<Sendable, { ok: false }>["blocked"], string> = {
  private: server.send.errors.private, no_public_link: server.send.errors.noPublicLink, not_published: server.send.errors.notPublished, gone: server.send.errors.gone,
};

/** Whether the person's own thing can be sent, and exactly what would go. */
export function sendabilityOf(app: App, p: Principal, kind: SendKind, id: string): SendabilityDTO {
  const s = sendability(app, p.accountId, kind, id);
  return s.ok ? { sendable: true, blocked: null, card: s.card } : { sendable: false, blocked: s.blocked, card: null };
}

/** The note: one cleaned line that holds no web address (an extra guard; the email also breaks every address it shows). */
function cleanNote(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (containsWebAddress(raw)) throw badRequest(server.send.errors.noteHasAddress, "note_address");
  const note = cleanText(raw, SEND_NOTE_MAX);
  if (containsWebAddress(note)) throw badRequest(server.send.errors.noteHasAddress, "note_address");
  return note || null;
}

/** The source's icon as a PNG for the email, or null: a source may have none, and only the account's own is ever read. */
function iconPng(app: App, accountId: string, sourceId: string | null): string | null {
  const icon = sourceId ? mailIcon(app, sourceId, accountId) : null;
  return icon ? Buffer.from(icon.bytes).toString("base64") : null;
}

/**
 * What a request looks like to the same request sent again: its kind, target, address (as accepted: trimmed, lower case) and cleaned note. Never
 * throws, so any body can be compared. An omitted or null field is the empty string; a field of the wrong type (a note that is an object, an address that is a
 * number) is tagged with its type and value, so it can never read as an omitted field or as any string a first request could have had.
 */
function requestParts(body: unknown): string[] {
  const o = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const field = (v: unknown, normal: (text: string) => string): string => (v === undefined || v === null ? "" : typeof v === "string" ? normal(v) : `\u0000${typeof v}:${JSON.stringify(v)}`);
  return [field(o.kind, (s) => s), field(o.targetId, (s) => s), field(o.address, (a) => (parseAddress(a) ?? a.trim()).toLowerCase()), field(o.note, (n) => cleanText(n, SEND_NOTE_MAX))];
}

/** The most sends this installation accepts in a short rolling window, and in a day. What is waiting can only be what was accepted, so these bound the queue. */
export const SEND_ACCEPT_WINDOW_SECONDS = 600;
export const SEND_ACCEPT_WINDOW_MAX = 500;
export const sendAcceptDayMax = (app: App) => Math.max(5000, 2 * app.config.send.ceiling);
/** Room a send's rows ask of the disk, against the reserve the app keeps free. */
const SEND_DISK_BYTES = 128 * 1024;
const busy = () => new HttpError(503, "send_busy", server.send.errors.busy, undefined, Date.now() + 60_000);

/**
 * Too many sends were accepted lately, or the disk is at its reserve: one neutral answer for everyone, whatever the request says. What is counted is
 * a row written when a send is accepted and never touched afterwards, so nothing about a recipient (an opt-out, a block, an address that has had enough,
 * whether the mail has gone) can change it.
 */
function assertRoom(app: App): void {
  const row = app.db.get<{ recent: number | null; day: number }>("SELECT SUM(at > ?) AS recent, COUNT(*) AS day FROM send_accepts WHERE at > ?", addSeconds(-SEND_ACCEPT_WINDOW_SECONDS), addSeconds(-86400))!;
  if ((row.recent ?? 0) >= SEND_ACCEPT_WINDOW_MAX || row.day >= sendAcceptDayMax(app)) throw busy();
  try { assertDiskRoom(app, SEND_DISK_BYTES); } catch { throw busy(); }
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Accept one send. The same request again (its id and its content) is answered first, as it was the first time, whatever has changed
 * since: a pause, a hold, a limit. Another request under a used id is refused. Everything else that can be refused is refused for a reason
 * that comes from the sender's own data or the request, or, for a full queue or disk, one neutral answer for everyone, and every
 * accepted request gets the same answer. Delivery follows, after the answer, from the maintenance tick and right after the commit.
 */
export function acceptSend(app: App, p: Principal, body: unknown): SendAnswer {
  const asked = typeof body === "object" && body !== null ? (body as Record<string, unknown>).requestId : undefined;
  if (typeof asked === "string" && REQUEST_ID.test(asked)) {
    const prior = app.db.get<{ fingerprint: string }>("SELECT fingerprint FROM send_attempts WHERE sender_account_id = ? AND request_id = ?", p.accountId, asked);
    if (prior) {
      const same = requestFingerprint(app, requestParts(body));
      // Without the key there is nothing to compare with, and answering again changes nothing.
      if (same === null || same === prior.fingerprint) return { ok: true };
      throw conflict(server.send.errors.requestChanged);
    }
  }
  rateLimit(`send:${p.accountId}`, 60, 600_000);
  const why = sendAvailability(app, p.accountId);
  if (why) throw new HttpError(403, `send_${why}`, server.send.errors[why === "no_mail" ? "noMail" : why]);
  assertRoom(app);
  const input = parse(sendRequestSchema, body);
  const sender = senderIdentity(app, p.accountId)!;
  const address = parseAddress(input.address);
  if (!address) throw badRequest(server.send.errors.invalidAddress, "invalid_address");
  const note = cleanNote(input.note);
  const recipient = recipientKey(app, address);
  const fingerprint = requestFingerprint(app, requestParts(body))!;

  const result = app.db.tx((): "ok" | "limit" => {
    const prior = app.db.get<{ fingerprint: string }>("SELECT fingerprint FROM send_attempts WHERE sender_account_id = ? AND request_id = ?", p.accountId, input.requestId);
    if (prior) {
      if (prior.fingerprint === fingerprint) return "ok";
      throw conflict(server.send.errors.requestChanged);
    }
    const target = sendability(app, p.accountId, input.kind, input.targetId);
    if (!target.ok) throw new HttpError(target.blocked === "gone" ? 404 : 409, `send_${target.blocked}`, blockedMessage[target.blocked]);

    const limits = sendLimitsOf(app, p.accountId);
    const use = sendUse(app, p.accountId);
    const fresh = !app.db.get("SELECT 1 FROM send_attempts WHERE sender_account_id = ? AND recipient_key = ? LIMIT 1", p.accountId, recipient);
    if (use.sends >= limits.perDay || (fresh && use.newAddresses >= limits.newAddresses)) {
      // One row a minute is enough to count a sender's refusals without letting refusals fill the table.
      if (!app.db.get("SELECT 1 FROM send_refusals WHERE sender_account_id = ? AND at > ?", p.accountId, addSeconds(-60))) {
        app.db.run("INSERT INTO send_refusals (id, sender_account_id, at, reason) VALUES (?, ?, ?, 'limit')", newId("snr"), p.accountId, nowIso());
      }
      return "limit";
    }

    const id = newId("snd");
    const token = randomToken(32);
    const now = nowIso();
    const origin = app.config.publicOrigin;
    const message = sentCardMail(address, {
      origin, token, optOutToken: scopedToken(app, "optout", recipient, id), reportToken: scopedToken(app, "report", recipient, id),
      card: target.card, sender, note, iconPngBase64: iconPng(app, p.accountId, target.sourceId),
      oneClick: app.config.send.oneClick && origin.startsWith("https://"), messageId: `<send-${id}@${new URL(origin).hostname}>`,
    });
    app.db.run("INSERT INTO send_accepts (at) VALUES (?)", now);
    app.db.run("INSERT INTO send_attempts (id, sender_account_id, request_id, fingerprint, recipient_key, is_new_address, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, p.accountId, input.requestId, fingerprint, recipient, fresh ? 1 : 0, now);
    app.db.run(
      `INSERT INTO sends (id, sender_account_id, kind, target_id, snapshot, sender_name, sender_address, note, token_hash, recipient_key, sealed_message, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id, p.accountId, input.kind, input.targetId, JSON.stringify(target.card), sender.name, sender.address, note, sha256(token), recipient, sealMail(app, JSON.stringify(message)), now, addSeconds(SEND_KEEP_DAYS * 86400));
    if (getPreferences(app, p.accountId).rememberAddresses) rememberAddress(app, p.accountId, address, now);
    return "ok";
  });
  if (result === "limit") throw new HttpError(429, "send_limit", server.send.errors.limit);
  scheduleDispatch(app);
  return { ok: true };
}

// ---------- the addresses a person has sent to

function rememberAddress(app: App, accountId: string, address: string, now: string): void {
  app.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES (?, ?, ?, ?) ON CONFLICT (account_id, address) DO UPDATE SET last_sent_at = excluded.last_sent_at",
    newId("spl"), accountId, address.toLowerCase(), now);
  app.db.run("DELETE FROM send_people WHERE account_id = ? AND id IN (SELECT id FROM send_people WHERE account_id = ? ORDER BY last_sent_at DESC, id LIMIT -1 OFFSET ?)", accountId, accountId, SEND_PEOPLE_MAX);
}

export function listPeople(app: App, p: Principal): SendPeopleDTO {
  const remember = getPreferences(app, p.accountId).rememberAddresses;
  const people = remember
    ? app.db.all<{ id: string; address: string; last_sent_at: string }>("SELECT id, address, last_sent_at FROM send_people WHERE account_id = ? ORDER BY last_sent_at DESC, id LIMIT ?", p.accountId, SEND_PEOPLE_MAX)
      .map((r) => ({ id: r.id, address: r.address, lastSentAt: r.last_sent_at }))
    : [];
  return { remember, people };
}

/** Forget one address. Limits are counted from what was sent, so forgetting changes none. */
export function forgetPerson(app: App, p: Principal, id: string): { ok: true } {
  if (!app.db.run("DELETE FROM send_people WHERE id = ? AND account_id = ?", id, p.accountId).changes) throw gone(server.send.errors.gone);
  return { ok: true };
}

export function forgetAllPeople(app: App, p: Principal): { ok: true } {
  app.db.run("DELETE FROM send_people WHERE account_id = ?", p.accountId);
  return { ok: true };
}

/** Whether to remember addresses. Off forgets the ones remembered. */
export function setRemember(app: App, p: Principal, remember: boolean): SendPeopleDTO {
  setPreferences(app, p.accountId, { rememberAddresses: remember });
  return listPeople(app, p);
}

// ---------- housekeeping

/** From the maintenance tick: what has expired goes, and so do attempts, refusals and the unsent leftovers older than the 90 days they are kept. */
export function purgeSends(app: App, now = Date.now()): void {
  const iso = new Date(now).toISOString();
  const keep = addSeconds(-SEND_KEEP_DAYS * 86400, now);
  app.db.tx(() => {
    app.db.run("DELETE FROM send_queue WHERE send_id IN (SELECT id FROM sends WHERE expires_at <= ?)", iso);
    app.db.run("DELETE FROM sends WHERE expires_at <= ?", iso);
    app.db.run("DELETE FROM send_attempts WHERE created_at <= ? AND id NOT IN (SELECT id FROM sends)", keep);
    app.db.run("DELETE FROM send_reservations WHERE at <= ?", windowStart(now));
    app.db.run("DELETE FROM send_accepts WHERE at <= ?", windowStart(now));
    app.db.run("DELETE FROM send_refusals WHERE at <= ?", keep);
    app.db.run("DELETE FROM received_cards WHERE expires_at <= ?", iso);
  });
}
