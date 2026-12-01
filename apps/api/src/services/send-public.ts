import { newId } from "@purss/domain";
import type { SendCardContent, SendPreviewDTO } from "@purss/domain";
import type { App } from "../app.ts";
import { audit } from "../app.ts";
import { gone, nowIso } from "../http.ts";
import { sha256 } from "../secrets.ts";
import { usableAccountSql } from "./deletion.ts";
import { readScopedToken } from "./send-keys.ts";
import { sendability } from "./send-targets.ts";
import { server } from "@purss/translations/server";

/*
 * What the links in a Send's email do. They are bearer links: anyone who has the email can open them, so the page says so. Reading a
 * preview changes nothing and creates no card. The opt-out and report links carry a token of their own for one address and one
 * purpose; their pages answer the same whether the token was good or not (nothing says whether an address exists), and a GET never
 * changes anything: the buttons do, and so does the mail program's one-click POST.
 */

/** What the link `/app/sent#<token>` shows. One answer for a link that never was, one that has expired, and one whose sender or page has gone. */
export function previewSend(app: App, token: string): SendPreviewDTO {
  const s = app.db.get<{ sender_account_id: string; kind: "item" | "source" | "publication"; target_id: string; snapshot: string; sender_name: string; sender_address: string; note: string | null; expires_at: string }>(
    `SELECT sender_account_id, kind, target_id, snapshot, sender_name, sender_address, note, expires_at FROM sends
     WHERE token_hash = ? AND state = 'done' AND expires_at > ? AND ${usableAccountSql("sends.sender_account_id")}`, sha256(token), nowIso());
  if (!s) throw gone(server.send.errors.previewGone);
  // A published page is shown only while it is live (not paused, taken down or stopped).
  if (s.kind === "publication" && !sendability(app, s.sender_account_id, s.kind, s.target_id).ok) throw gone(server.send.errors.previewGone);
  return { card: JSON.parse(s.snapshot) as SendCardContent, sender: { name: s.sender_name, address: s.sender_address }, note: s.note, expiresAt: s.expires_at };
}

/** What an opt-out token names: for the page, the sender it can name (when its send is still here). */
export function optOutTarget(app: App, token: string): { senderName: string | null } | null {
  const t = readScopedToken(app, token, "optout");
  if (!t) return null;
  return { senderName: app.db.get<{ sender_name: string }>("SELECT sender_name FROM sends WHERE id = ? AND recipient_key = ?", t.sendId, t.recipientKey)?.sender_name ?? null };
}

/**
 * Stop email like this, as asked: from anyone, or only from the sender of that email. Nothing is done for a token that isn't good, and
 * nothing for a request that asked for neither (`null`); stopping one sender whose send has gone does nothing, and is never turned into stopping everyone.
 */
export function optOut(app: App, token: string, scope: "all" | "sender" | null): void {
  const t = scope ? readScopedToken(app, token, "optout") : null;
  if (!t) return;
  const s = app.db.get<{ sender_account_id: string; sender_name: string; sender_address: string }>("SELECT sender_account_id, sender_name, sender_address FROM sends WHERE id = ? AND recipient_key = ?", t.sendId, t.recipientKey);
  const now = nowIso();
  if (scope === "sender") {
    if (s) app.db.run("INSERT OR IGNORE INTO send_blocks (id, recipient_key, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, ?, ?, ?)", newId("sbk"), t.recipientKey, s.sender_account_id, s.sender_name, s.sender_address, now);
  } else {
    app.db.run("INSERT OR IGNORE INTO mail_optouts (recipient_key, send_id, created_at) VALUES (?, ?, ?)", t.recipientKey, s ? t.sendId : null, now);
  }
}

/**
 * A report from the email: the send as it was, kept with the reason, once for each send (the same email reporting again, dismissed or not, adds
 * nothing), together with an audit event that names the report and nothing of the token or the address, in one transaction.
 * A token that isn't good, or a send that has gone, reports nothing.
 */
export function reportFromEmail(app: App, token: string, reason: string, details: string): void {
  const t = readScopedToken(app, token, "report");
  if (!t) return;
  app.db.tx(() => {
    const s = app.db.get<{ id: string; sender_account_id: string; kind: string; snapshot: string; sender_name: string; sender_address: string; note: string | null }>(
      "SELECT id, sender_account_id, kind, snapshot, sender_name, sender_address, note FROM sends WHERE id = ? AND recipient_key = ?", t.sendId, t.recipientKey);
    if (!s || app.db.get("SELECT 1 FROM send_reports WHERE send_id = ? AND origin = 'email'", s.id)) return;
    const id = newId("srp");
    app.db.run(
      `INSERT INTO send_reports (id, send_id, sender_account_id, origin, reporter_account_id, kind, snapshot, sender_name, sender_address, note, reason, details, created_at)
       VALUES (?, ?, ?, 'email', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, s.id, s.sender_account_id, s.kind, s.snapshot, s.sender_name, s.sender_address, s.note, reason, details.slice(0, 1000), nowIso());
    audit(app, null, "send_report", id, "success", "email");
  });
}
