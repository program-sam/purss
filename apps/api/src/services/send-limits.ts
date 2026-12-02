import type { App } from "../app.ts";
import { addSeconds } from "../http.ts";
import { planOf } from "./plans.ts";

/*
 * What a person may send, counted over a rolling 24 hours from send_attempts (so a restart forgets nothing, and forgetting an
 * address changes nothing). Hosted accounts have fixed limits by plan; a self-hosted installation takes them from its settings.
 * The numbers are not part of any plan or pricing text: they are for administrators (docs/self-hosting.md).
 */

export type SendLimits = { perDay: number; newAddresses: number };

const FREE: SendLimits = { perDay: 10, newAddresses: 3 };
const PAID: SendLimits = { perDay: 100, newAddresses: 25 };

export function sendLimitsOf(app: App, accountId: string): SendLimits {
  const plan = planOf(app, accountId);
  if (plan === null) return { perDay: app.config.send.dailyLimit, newAddresses: app.config.send.newAddressLimit };
  return plan === "free" ? FREE : PAID;
}

/** A send, its link and a card last this long. */
export const SEND_KEEP_DAYS = 90;
export const WINDOW_SECONDS = 24 * 3600;
export const windowStart = (now = Date.now()) => addSeconds(-WINDOW_SECONDS, now);

/** How many sends this person has made in the window, and how many of them were to an address they had not sent to before. */
export function sendUse(app: App, accountId: string, now = Date.now()): { sends: number; newAddresses: number } {
  const row = app.db.get<{ sends: number; fresh: number | null }>(
    "SELECT COUNT(*) AS sends, SUM(is_new_address) AS fresh FROM send_attempts WHERE sender_account_id = ? AND created_at > ?", accountId, windowStart(now))!;
  return { sends: row.sends, newAddresses: row.fresh ?? 0 };
}
