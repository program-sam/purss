import type { AdminSendOverview, SendCardContent, SendHoldCleared, SendReportDTO, SendSenderCountsDTO } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { audit } from "../app.ts";
import { HttpError, gone, nowIso } from "../http.ts";
import { sendHealth, sendQueueDepth } from "../mail/send-lane.ts";
import { clearSendHold, sendHold } from "./send-keys.ts";
import { windowStart } from "./send-limits.ts";
import { server } from "@purss/translations/server";

/*
 * What an administrator sees and does about Send. Counts per sender (what they sent, to how many new addresses, what was reported,
 * refused or opted out of), never what was sent or to whom; the content of a send only when someone reported it, as it was
 * reported. An administrator can pause one sender, with a reason, and clear a hold on Send. Every change is audited.
 */

export function sendOverview(app: App): AdminSendOverview {
  const since = windowStart();
  const rows = app.db.all<{ id: string; display_name: string | null; email: string | null; sends24h: number; total: number; fresh: number; reports: number; refusals: number; opt_outs: number; reason: string | null; paused_at: string | null }>(
    `SELECT a.id, a.display_name, a.email,
       (SELECT COUNT(*) FROM send_attempts t WHERE t.sender_account_id = a.id AND t.created_at > ?) AS sends24h,
       (SELECT COUNT(*) FROM send_attempts t WHERE t.sender_account_id = a.id) AS total,
       (SELECT COUNT(*) FROM send_attempts t WHERE t.sender_account_id = a.id AND t.is_new_address = 1) AS fresh,
       (SELECT COUNT(*) FROM send_reports r WHERE r.sender_account_id = a.id) AS reports,
       (SELECT COUNT(*) FROM send_refusals f WHERE f.sender_account_id = a.id) AS refusals,
       (SELECT COUNT(*) FROM mail_optouts o JOIN sends s ON s.id = o.send_id WHERE s.sender_account_id = a.id) AS opt_outs,
       p.reason, p.paused_at
     FROM accounts a LEFT JOIN send_pauses p ON p.sender_account_id = a.id
     WHERE p.sender_account_id IS NOT NULL OR EXISTS (SELECT 1 FROM send_attempts t WHERE t.sender_account_id = a.id) OR EXISTS (SELECT 1 FROM send_reports r WHERE r.sender_account_id = a.id)
     ORDER BY sends24h DESC, total DESC, a.id LIMIT 500`, since);
  const senders: SendSenderCountsDTO[] = rows.map((r) => ({
    accountId: r.id, name: r.display_name, email: r.email, sends24h: r.sends24h, sendsTotal: r.total, newAddresses: r.fresh, reports: r.reports, refusals: r.refusals, optOuts: r.opt_outs,
    paused: r.reason !== null ? { reason: r.reason, at: r.paused_at! } : null,
  }));
  const health = sendHealth(app);
  return {
    enabled: app.config.send.enabled, mailConfigured: !!app.config.mail, hold: sendHold(app),
    health: { status: health.status, lastError: health.lastError }, queue: sendQueueDepth(app), senders,
  };
}

type ReportRow = {
  id: string; reason: SendReportDTO["reason"]; details: string; created_at: string; resolved_at: string | null; resolution: SendReportDTO["resolution"]; snapshot: string; note: string | null;
  sender_account_id: string | null; sender_name: string; sender_address: string; origin: "email" | "card"; paused: number | null; open_reports: number;
};

export function listSendReports(app: App, status: "open" | "all"): SendReportDTO[] {
  return app.db.all<ReportRow>(
    `SELECT r.id, r.reason, r.details, r.created_at, r.resolved_at, r.resolution, r.snapshot, r.note, r.sender_account_id, r.sender_name, r.sender_address, r.origin,
       (SELECT 1 FROM send_pauses p WHERE p.sender_account_id = r.sender_account_id) AS paused,
       (SELECT COUNT(*) FROM send_reports o WHERE o.sender_account_id = r.sender_account_id AND o.resolved_at IS NULL) AS open_reports
     FROM send_reports r ${status === "open" ? "WHERE r.resolved_at IS NULL" : ""} ORDER BY r.created_at DESC, r.id LIMIT 200`).map((r) => ({
    id: r.id, reason: r.reason, details: r.details, createdAt: r.created_at, resolvedAt: r.resolved_at, resolution: r.resolution, card: JSON.parse(r.snapshot) as SendCardContent, note: r.note,
    sender: { accountId: r.sender_account_id, name: r.sender_name, address: r.sender_address, paused: r.paused === 1, openReports: r.open_reports },
    via: r.origin,
  }));
}

export function dismissSendReport(app: App, admin: Principal, id: string): { ok: true } {
  const changed = app.db.run("UPDATE send_reports SET resolved_at = ?, resolution = 'dismissed', resolved_by = ? WHERE id = ? AND resolved_at IS NULL", nowIso(), admin.accountId, id).changes;
  if (!changed) throw gone(server.send.errors.gone);
  audit(app, admin.accountId, "send_report_dismiss", id, "success");
  return { ok: true };
}

/** Stop one sender from sending, with the reason an administrator gives. Their open reports are closed as acted on. */
export function pauseSender(app: App, admin: Principal, accountId: string, reason: string): { ok: true } {
  if (!app.db.get("SELECT 1 FROM accounts WHERE id = ?", accountId)) throw gone(server.send.errors.noAccount);
  app.db.tx(() => {
    app.db.run("INSERT INTO send_pauses (sender_account_id, reason, paused_by, paused_at) VALUES (?, ?, ?, ?) ON CONFLICT (sender_account_id) DO UPDATE SET reason = excluded.reason, paused_by = excluded.paused_by", accountId, reason, admin.accountId, nowIso());
    app.db.run("UPDATE send_reports SET resolved_at = ?, resolution = 'paused', resolved_by = ? WHERE sender_account_id = ? AND resolved_at IS NULL", nowIso(), admin.accountId, accountId);
    audit(app, admin.accountId, "send_pause", accountId, "success");
  });
  return { ok: true };
}

export function resumeSender(app: App, admin: Principal, accountId: string): { ok: true } {
  if (!app.db.run("DELETE FROM send_pauses WHERE sender_account_id = ?", accountId).changes) throw new HttpError(409, "not_paused", server.send.errors.notPaused);
  audit(app, admin.accountId, "send_resume", accountId, "success");
  return { ok: true };
}

/** The administrator has seen why Send was held (a restore, a missing or changed key) and turns it on again; the answer says what that dropped. */
export function clearHold(app: App, admin: Principal): SendHoldCleared {
  const dropped = clearSendHold(app);
  if (!dropped) throw new HttpError(409, "no_hold", server.send.errors.noHold);
  audit(app, admin.accountId, "send_hold_clear", null, "success", `dropped ${dropped.messages} messages and ${dropped.suppressions} opt-outs and blocks`);
  return { ok: true, dropped };
}
