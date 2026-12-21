import { appUrl, bridgeFailureText, newId } from "@purss/domain";
import { bridgeService } from "@purss/connectors";
import type { AdminBridgeHealth, BridgeServiceHealth } from "@purss/domain";
import type { App } from "../app.ts";
import { emit } from "../app.ts";
import { sendLater } from "../mail/mailer.ts";
import { serviceBrokenMail } from "../mail/templates.ts";
import type { ServiceBrokenMail } from "../mail/templates.ts";
import { bridgeHealth } from "./admin.ts";
import { usableAccountSql } from "./deletion.ts";
import { server } from "@purss/translations/server";

/*
 * Tell the administrators when a bridged service stops working (the egress log's `brokenSince`, also shown on Service health):
 * one notification, which opens Administration, and one email per administrator and breakage. The email carries what the log
 * shows (how the service is fetched, its last days, and each failing source with what failed, since when and when it last
 * worked), so the cause can be looked for from the email alone. A breakage is its service and the time it began, so a service
 * that works again and breaks later is told about again. The followers of its sources are not told.
 */

const CHECK_EVERY_MS = 10 * 60_000;
/** Failing sources named in the email; Service health lists them all. */
const SOURCES_IN_MAIL = 10;
const checked = new WeakMap<App, number>();

/** From the maintenance tick: asks the egress service at most every ten minutes. Returns the notifications made. */
export async function checkBridgeBreakages(app: App, now = Date.now()): Promise<number> {
  if (!app.config.bridgeUrl || now - (checked.get(app) ?? -Infinity) < CHECK_EVERY_MS) return 0;
  checked.set(app, now);
  const health = await bridgeHealth(app);
  if (health?.status !== "ok") return 0;
  const broken = health.services.filter((s) => s.brokenSince);
  if (!broken.length) return 0;
  const admins = app.db.all<{ id: string; email: string | null }>(
    `SELECT a.id, a.email FROM accounts a JOIN role_grants r ON r.account_id = a.id AND r.role = 'admin' WHERE ${usableAccountSql("a.id")}`);
  let made = 0;
  for (const admin of admins) {
    let mine = 0;
    for (const s of broken) {
      const fresh = app.db.run("INSERT OR IGNORE INTO notifications (id, account_id, kind, title, body, dedup_key, data, created_at) VALUES (?, ?, 'system', ?, NULL, ?, ?, ?)",
        newId("ntf"), admin.id, server.api.notifications.serviceBroken(s.name), `service-broken:${s.id}:${s.brokenSince}`, JSON.stringify({ page: "/admin" }), new Date(now).toISOString()).changes;
      if (!fresh) continue;
      mine++;
      if (admin.email) sendLater(app, "service_broken", admin.id, serviceBrokenMail(admin.email, mailFor(app, health, s, now)));
    }
    if (mine) emit(app, admin.id, { type: "notification" });
    made += mine;
  }
  return made;
}

function mailFor(app: App, health: AdminBridgeHealth, s: BridgeServiceHealth, now: number): ServiceBrokenMail {
  const failing = health.failing.filter((f) => f.service === s.id);
  return {
    service: s.name,
    host: new URL(app.config.publicOrigin).host,
    since: utcMinute(s.brokenSince!),
    checkedAt: utcMinute(new Date(now).toISOString()),
    backend: backendWords(s.id),
    stats: { days: health.days, attempts: s.attempts, ok: s.ok, empty: s.empty, failed: s.failed, successPercent: s.successPercent },
    sources: failing.slice(0, SOURCES_IN_MAIL).map((f) => ({
      key: f.key, what: bridgeFailureText(f.outcome), outcome: f.outcome, since: utcMinute(f.failingSince), tries: f.attempts,
      lastWorked: f.lastOkAt ? utcMinute(f.lastOkAt) : null, page: f.pageUrl,
    })),
    more: Math.max(0, failing.length - SOURCES_IN_MAIL),
    link: `${app.config.publicOrigin}${appUrl("/admin")}`,
  };
}

function backendWords(id: string): string {
  const backend = bridgeService(id)?.backend;
  const w = server.api.mailTemplates;
  if (!backend) return id;
  return backend.kind === "rss-bridge" ? w.serviceBrokenRssBridge(backend.bridge) : backend.kind === "crossref" ? w.serviceBrokenCrossref : w.serviceBrokenPolarsteps;
}

/** "2026-12-21 14:05 UTC": the email can't know the administrator's time zone. */
function utcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
