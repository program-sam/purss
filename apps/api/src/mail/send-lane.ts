import { newId } from "@purss/domain";
import type { App } from "../app.ts";
import { nowIso } from "../http.ts";
import { sendHold } from "../services/send-keys.ts";
import { sendability } from "../services/send-targets.ts";
import { usableAccountSql } from "../services/deletion.ts";
import { accountMailBusy, errorCode, logMail, transportOf, unsealMail } from "./mailer.ts";
import type { MailStatus, Message } from "./mailer.ts";

/*
 * Send's own lane to the mail server. Account mail (sign-up, confirmation, reset, notices, digests) has the server first: this
 * lane sends only while none of it is waiting or being sent, one message at a time with a pause between them, and keeps its own
 * health, so a fault here never changes what the sign-up check sees. A message is claimed before it is handed to the server: the
 * claim re-reads the send and checks again that the person who sent it can still send, that nobody has opted out, that what was sent
 * is still sendable and that Send is on and not held; the claim marks the message attempted. What happens next decides whether it
 * may go again:
 *  - the server took it: done;
 *  - the server positively didn't (it couldn't be reached or its name found, the login or TLS was refused before any address was given,
 *    or it answered 4xx to MAIL FROM, an address or DATA): put back, tried again later, up to five times and a day;
 *  - anything else (a connection that closes or resets, a timeout, an error with no code): a server may have taken the whole message and
 *    closed the connection before saying so, so nobody can say whether the recipient has it, and it is never sent again;
 *  - the process stopped after the claim: found at the next start (or by the tick, after a few minutes) and never sent again.
 */

type Lane = { status: MailStatus; checkedAt: number; lastError: string | null; draining: boolean; again: boolean; pending: Set<Promise<unknown>>; inFlight: Set<string>; timer: NodeJS.Timeout | null; nextAt: number };
const lanes = new WeakMap<App, Lane>();
const lane = (app: App): Lane => {
  let l = lanes.get(app);
  if (!l) { l = { status: "unchecked", checkedAt: 0, lastError: null, draining: false, again: false, pending: new Set(), inFlight: new Set(), timer: null, nextAt: 0 }; lanes.set(app, l); }
  return l;
};

/** The pause between two messages. TEST ONLY: set to 0. */
let gapMs = 1000;
export function setSendGapForTests(ms: number): void { gapMs = ms; }

const MAX_ATTEMPTS = 5;
const MAX_AGE_MS = 24 * 3600_000;
/** A claimed message that no running attempt owns is given up after this long. */
const CLAIM_GRACE_MS = 2 * 60_000;
const retryDelayMs = (attempts: number) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000);

/** Failures that happen before any message is given to a server: its name wasn't found, the login was refused, TLS couldn't be set up. */
const BEFORE_ANY_MESSAGE = new Set(["EDNS", "ENOTFOUND", "EAUTH", "ENOAUTH", "ETLS"]);
const REFUSABLE_STEPS = new Set(["MAIL FROM", "RCPT TO", "DATA"]);

/**
 * Whether the server positively didn't take the message: connect() itself failed (the error's system call is `connect`), the name wasn't
 * found, the login or TLS was refused, or it answered 4xx to MAIL FROM, an address or DATA. Nodemailer calls a close or reset at any point
 * (even after the whole message was sent) `ECONNECTION` or `ESOCKET` with the command `CONN`, so those codes and that command tell nothing.
 */
export function notAccepted(err: unknown): boolean {
  const e = err as { code?: unknown; command?: unknown; responseCode?: unknown; syscall?: unknown };
  if (typeof e?.code === "string" && BEFORE_ANY_MESSAGE.has(e.code)) return true;
  if (e?.syscall === "connect") return true;
  const command = typeof e?.command === "string" ? e.command : "";
  return REFUSABLE_STEPS.has(command) && typeof e?.responseCode === "number" && e.responseCode >= 400 && e.responseCode < 500;
}

export function sendHealth(app: App): { status: MailStatus; lastError: string | null } {
  const l = lane(app);
  return { status: l.status, lastError: l.lastError };
}

export function sendQueueDepth(app: App): { waiting: number; oldest: string | null } {
  const r = app.db.get<{ n: number; oldest: string | null }>("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM send_queue")!;
  return { waiting: r.n, oldest: r.oldest };
}

type Claimed = { id: string; sendId: string; message: Message; attempts: number; createdAt: string };

/**
 * Take the next due message, or say there is none (null), or that one was dropped instead ("skipped"). One transaction: the send is
 * read again and everything that could have changed since it was queued is checked, and the claim itself is the cutoff.
 */
function claimNext(app: App, now: number): Claimed | "skipped" | null {
  return app.db.tx((): Claimed | "skipped" | null => {
    const row = app.db.get<{ id: string; send_id: string; sealed: string; attempts: number; created_at: string }>(
      "SELECT id, send_id, sealed, attempts, created_at FROM send_queue WHERE state = 'queued' AND next_attempt_at <= ? ORDER BY created_at, id LIMIT 1", new Date(now).toISOString());
    if (!row) return null;
    const opened = unsealMail(app, row.sealed);
    const message = opened ? (JSON.parse(opened) as Message) : null;
    const drop = (error: string): "skipped" => {
      app.db.run("DELETE FROM send_queue WHERE id = ?", row.id);
      logMail(app, "send", null, message?.to ?? "", error);
      return "skipped";
    };
    if (!message) return drop("unreadable");
    const s = app.db.get<{ sender_account_id: string; sender_address: string; kind: "item" | "source" | "publication"; target_id: string; recipient_key: string; expires_at: string }>(
      "SELECT sender_account_id, sender_address, kind, target_id, recipient_key, expires_at FROM sends WHERE id = ?", row.send_id);
    if (!s) return drop("sender_gone");
    if (!app.config.send.enabled || !app.config.mail || sendHold(app)) return drop("send_off");
    if (Date.parse(s.expires_at) <= now || now - Date.parse(row.created_at) > MAX_AGE_MS) return drop("expired");
    if (app.db.get("SELECT 1 FROM mail_optouts WHERE recipient_key = ?", s.recipient_key)
      || app.db.get("SELECT 1 FROM send_blocks WHERE recipient_key = ? AND sender_account_id = ?", s.recipient_key, s.sender_account_id)) return drop("opted_out");
    const sender = app.db.get<{ email: string | null; email_verified_at: string | null }>(
      `SELECT email, email_verified_at FROM accounts WHERE id = ? AND ${usableAccountSql("accounts.id")}`, s.sender_account_id);
    if (!sender?.email_verified_at || sender.email?.toLowerCase() !== s.sender_address.toLowerCase()
      || app.db.get("SELECT 1 FROM send_pauses WHERE sender_account_id = ?", s.sender_account_id)) return drop("sender_unusable");
    if (!sendability(app, s.sender_account_id, s.kind, s.target_id).ok) return drop("not_sendable");
    if (app.db.run("UPDATE send_queue SET state = 'claimed', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND state = 'queued'", new Date(now).toISOString(), row.id).changes !== 1) return "skipped";
    return { id: row.id, sendId: row.send_id, message, attempts: row.attempts + 1, createdAt: row.created_at };
  });
}

async function sendClaimed(app: App, l: Lane, c: Claimed, now: number): Promise<void> {
  const transport = transportOf(app);
  l.inFlight.add(c.id);
  try {
    if (!transport) throw Object.assign(new Error("no mail"), { code: "ECONNECTION" });
    await transport.send({ ...c.message, from: app.config.send.from ?? app.config.mail!.from });
    l.status = "ok";
    l.lastError = null;
    app.db.run("DELETE FROM send_queue WHERE id = ?", c.id);
    logMail(app, "send", null, c.message.to, null);
  } catch (err) {
    const code = errorCode(err);
    if (notAccepted(err)) {
      l.status = "failing";
      l.lastError = code;
      l.checkedAt = Date.now();
      if (c.attempts >= MAX_ATTEMPTS || now - Date.parse(c.createdAt) > MAX_AGE_MS) {
        app.db.run("DELETE FROM send_queue WHERE id = ?", c.id);
        logMail(app, "send", null, c.message.to, code);
      } else {
        app.db.run("UPDATE send_queue SET state = 'queued', next_attempt_at = ?, claimed_at = NULL WHERE id = ?", new Date(now + retryDelayMs(c.attempts)).toISOString(), c.id);
      }
    } else {
      // Whether the server has it can't be known: never send it again.
      app.db.run("DELETE FROM send_queue WHERE id = ?", c.id);
      logMail(app, "send", null, c.message.to, `not_sure ${code}`);
    }
  } finally {
    l.inFlight.delete(c.id);
  }
}

/** Messages claimed by an attempt that no longer exists (the process stopped, or the server never answered): given up, never sent again. `all` at startup, when no attempt can be running. */
export function recoverClaimed(app: App, opts: { all?: boolean; now?: number } = {}): number {
  const l = lane(app);
  const cutoff = new Date((opts.now ?? Date.now()) - CLAIM_GRACE_MS).toISOString();
  const rows = app.db.all<{ id: string }>("SELECT id FROM send_queue WHERE state = 'claimed' AND (? OR claimed_at < ?)", opts.all ? 1 : 0, cutoff).filter((r) => !l.inFlight.has(r.id));
  for (const r of rows) {
    app.db.run("DELETE FROM send_queue WHERE id = ?", r.id);
    logMail(app, "send", null, "", "interrupted");
  }
  return rows.length;
}

/** Send what is due, one message at a time, never sooner than the pause after the last one (whichever call asks), and only while account mail isn't using the server. From the maintenance tick, and right after a send is handed on. `at` is for tests. */
export function drainSend(app: App, at?: number): void {
  if (!transportOf(app)) return;
  const l = lane(app);
  if (l.draining) { l.again = true; return; }
  l.draining = true;
  const p = (async () => {
    try {
      do {
        l.again = false;
        recoverClaimed(app, at === undefined ? {} : { now: at });
        const later = (ms: number) => { if (!l.timer) { l.timer = setTimeout(() => { l.timer = null; drainSend(app, at); }, ms); l.timer.unref(); } };
        for (;;) {
          // The pause after the last message is kept across calls; account mail, which has the server first, is looked at again once it is over.
          if (Date.now() < l.nextAt) { later(l.nextAt - Date.now()); break; }
          if (accountMailBusy(app)) { later(500); break; }
          const now = at ?? Date.now();
          const claimed = claimNext(app, now);
          if (claimed === null) break;
          if (claimed === "skipped") continue;
          try { await sendClaimed(app, l, claimed, now); } finally { l.nextAt = Date.now() + gapMs; }
        }
      } while (l.again);
    } catch (err) {
      console.error("[api] sending a Send's email failed:", err instanceof Error ? err.message : err);
    } finally {
      l.draining = false;
    }
  })();
  l.pending.add(p);
  void p.finally(() => l.pending.delete(p));
}

/** Wait for what is being sent (shutdown, tests). With `timeoutMs`, at most that long: what isn't sent stays queued. */
export async function settleSend(app: App, timeoutMs?: number): Promise<void> {
  const l = lanes.get(app);
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  if (l?.timer) { clearTimeout(l.timer); l.timer = null; }
  while (l && l.pending.size && Date.now() < deadline) {
    const all = Promise.allSettled([...l.pending]);
    if (deadline === Infinity) await all;
    else await Promise.race([all, new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
  }
}

/** Put a message, already sealed, in the queue (inside the caller's transaction). */
export function queueSend(app: App, sendId: string, sealed: string, now = nowIso()): void {
  app.db.run("INSERT INTO send_queue (id, send_id, sealed, state, attempts, created_at, next_attempt_at) VALUES (?, ?, ?, 'queued', 0, ?, ?)", newId("sqm"), sendId, sealed, now, now);
}
