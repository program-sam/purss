import { appUrl, newId } from "@purss/domain";
import type { App } from "../app.ts";
import { emit } from "../app.ts";
import { sendLater } from "../mail/mailer.ts";
import { serviceBrokenMail } from "../mail/templates.ts";
import { bridgeHealth } from "./admin.ts";
import { usableAccountSql } from "./deletion.ts";
import { server } from "@purss/translations/server";

/*
 * Tell the administrators when a bridged service stops working (the egress log's `brokenSince`, also shown on Service health):
 * one notification and one email per administrator and breakage. A breakage is its service and the time it began, so a service
 * that works again and breaks later is told about again. The followers of its sources are not told.
 */

const CHECK_EVERY_MS = 10 * 60_000;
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
  const link = `${app.config.publicOrigin}${appUrl("/admin")}`;
  let made = 0;
  for (const admin of admins) {
    let mine = 0;
    for (const s of broken) {
      const at = new Date(now).toISOString();
      const fresh = app.db.run("INSERT OR IGNORE INTO notifications (id, account_id, kind, title, body, dedup_key, created_at) VALUES (?, ?, 'system', ?, NULL, ?, ?)",
        newId("ntf"), admin.id, server.api.notifications.serviceBroken(s.name), `service-broken:${s.id}:${s.brokenSince}`, at).changes;
      if (!fresh) continue;
      mine++;
      if (admin.email) sendLater(app, "service_broken", admin.id, serviceBrokenMail(admin.email, { service: s.name, since: utcMinute(s.brokenSince!), link }));
    }
    if (mine) emit(app, admin.id, { type: "notification" });
    made += mine;
  }
  return made;
}

/** "2026-12-21 14:05 UTC": the email can't know the administrator's time zone. */
function utcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
