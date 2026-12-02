import { newId } from "@purss/domain";
import type { ManualKeepResult, ReceivedCardDTO, SendBlockDTO, SendCardContent, SendReportInput } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { audit } from "../app.ts";
import { HttpError, nowIso, gone, rateLimit } from "../http.ts";
import { keepLink } from "./links.ts";
import type { MetadataLookup } from "./links.ts";
import { server } from "@purss/translations/server";

/*
 * Sent to you: the cards a member received, and what they can do with each. A card is the member's own copy (its snapshot, the sender's
 * name and address, the note); the send it came from is only used to block or report the sender. Keeping goes through the ordinary
 * keep (a link kept by hand, looked up by this person's own request), Follow is the ordinary link lookup that the interface opens,
 * and nothing is done to anything until the person does it. Removing empties the card but keeps its row until the send would have
 * expired, so a replay can never make it again.
 */

type CardRow = { id: string; send_id: string | null; kind: string | null; snapshot: string | null; sender_name: string | null; sender_address: string | null; note: string | null; created_at: string; handled_at: string | null; live: number | null };

const SELECT = `SELECT c.id, c.send_id, c.kind, c.snapshot, c.sender_name, c.sender_address, c.note, c.created_at, c.handled_at,
  (SELECT 1 FROM sends s WHERE s.id = c.send_id) AS live FROM received_cards c`;

function toDTO(r: CardRow): ReceivedCardDTO {
  const live = r.live === 1;
  return {
    id: r.id, card: JSON.parse(r.snapshot!) as SendCardContent, sender: { name: r.sender_name!, address: r.sender_address! }, note: r.note,
    createdAt: r.created_at, handledAt: r.handled_at, canBlock: live, canReport: live,
  };
}

function cardOf(app: App, p: Principal, id: string): CardRow {
  const r = app.db.get<CardRow>(`${SELECT} WHERE c.id = ? AND c.account_id = ? AND c.removed_at IS NULL AND c.snapshot IS NOT NULL`, id, p.accountId);
  if (!r) throw gone(server.send.errors.cardGone);
  return r;
}

/** The cards this person has to act on, newest first (`all`: the handled ones too). */
export function listCards(app: App, p: Principal, opts: { all?: boolean } = {}): ReceivedCardDTO[] {
  return app.db.all<CardRow>(`${SELECT} WHERE c.account_id = ? AND c.removed_at IS NULL AND c.snapshot IS NOT NULL ${opts.all ? "" : "AND c.handled_at IS NULL"} ORDER BY c.created_at DESC, c.id LIMIT 200`, p.accountId).map(toDTO);
}

export function getCard(app: App, p: Principal, id: string): ReceivedCardDTO {
  return toDTO(cardOf(app, p, id));
}

/** The card is dealt with: it stops being pinned in the bell, and its notification is seen. */
function markHandled(app: App, accountId: string, id: string): void {
  const now = nowIso();
  const c = app.db.get<{ send_id: string | null }>("SELECT send_id FROM received_cards WHERE id = ? AND account_id = ?", id, accountId);
  app.db.run("UPDATE received_cards SET handled_at = COALESCE(handled_at, ?) WHERE id = ? AND account_id = ?", now, id, accountId);
  if (c?.send_id) app.db.run("UPDATE notifications SET seen_at = COALESCE(seen_at, ?) WHERE account_id = ? AND dedup_key = ?", now, accountId, `sent:${c.send_id}`);
}

/** The person dealt with the card another way (they followed its source, or opened the original). */
export function handleCard(app: App, p: Principal, id: string): { ok: true } {
  cardOf(app, p, id);
  app.db.tx(() => markHandled(app, p.accountId, id));
  return { ok: true };
}

/** Keep the thing's link in a basket of the person's, the ordinary way (a link kept by hand; its page is looked up by this person's own request). */
export async function keepCard(app: App, p: Principal, id: string, input: { basketId: string; readableText?: boolean }, lookup?: MetadataLookup): Promise<ManualKeepResult> {
  const c = toDTO(cardOf(app, p, id));
  if (!c.card.url) throw new HttpError(409, "no_link", server.send.errors.noPublicLink);
  const out = await keepLink(app, p, { url: c.card.url, basketId: input.basketId, title: c.card.title, ...(input.readableText ? { readableText: true } : {}) }, lookup);
  app.db.tx(() => markHandled(app, p.accountId, id));
  return out;
}

/** Empty the card and leave its marker; its notification goes with it. */
export function removeCard(app: App, p: Principal, id: string): { ok: true } {
  const r = app.db.get<{ send_id: string | null }>("SELECT send_id FROM received_cards WHERE id = ? AND account_id = ? AND removed_at IS NULL", id, p.accountId);
  if (!r) throw gone(server.send.errors.cardGone);
  app.db.tx(() => {
    app.db.run("UPDATE received_cards SET removed_at = ?, handled_at = COALESCE(handled_at, ?), kind = NULL, snapshot = NULL, sender_name = NULL, sender_address = NULL, note = NULL WHERE id = ? AND account_id = ?", nowIso(), nowIso(), id, p.accountId);
    if (r.send_id) app.db.run("DELETE FROM notifications WHERE account_id = ? AND dedup_key = ?", p.accountId, `sent:${r.send_id}`);
  });
  return { ok: true };
}

const senderOf = (app: App, c: CardRow) => app.db.get<{ sender_account_id: string }>("SELECT sender_account_id FROM sends WHERE id = ?", c.send_id ?? "");

/** Stop cards from this sender. This card goes too. */
export function blockSender(app: App, p: Principal, id: string): { ok: true } {
  const c = cardOf(app, p, id);
  const sender = senderOf(app, c);
  if (!sender) throw new HttpError(409, "no_sender", server.send.errors.noSender);
  app.db.tx(() => {
    app.db.run("INSERT OR IGNORE INTO send_blocks (id, account_id, sender_account_id, sender_name, sender_address, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      newId("sbk"), p.accountId, sender.sender_account_id, c.sender_name!, c.sender_address!, nowIso());
    audit(app, p.accountId, "send_block", id, "success");
  });
  return removeCard(app, p, id);
}

export function listBlocks(app: App, p: Principal): SendBlockDTO[] {
  return app.db.all<{ id: string; sender_name: string; sender_address: string; created_at: string }>(
    "SELECT id, sender_name, sender_address, created_at FROM send_blocks WHERE account_id = ? ORDER BY created_at DESC, id", p.accountId)
    .map((b) => ({ id: b.id, senderName: b.sender_name, senderAddress: b.sender_address, createdAt: b.created_at }));
}

export function unblock(app: App, p: Principal, id: string): { ok: true } {
  if (!app.db.run("DELETE FROM send_blocks WHERE id = ? AND account_id = ?", id, p.accountId).changes) throw gone(server.send.errors.gone);
  return { ok: true };
}

/** Report what was sent. The card as it stands is kept with the report; one open report per card and person. */
export function reportCard(app: App, p: Principal, id: string, input: SendReportInput): { ok: true } {
  rateLimit(`send-report:${p.accountId}`, 20, 3600_000);
  const c = cardOf(app, p, id);
  const sender = senderOf(app, c);
  if (!sender) throw new HttpError(409, "no_sender", server.send.errors.noSender);
  app.db.tx(() => {
    const open = app.db.get("SELECT 1 FROM send_reports WHERE send_id = ? AND reporter_account_id = ? AND resolved_at IS NULL", c.send_id!, p.accountId);
    if (!open) {
      app.db.run(
        `INSERT INTO send_reports (id, send_id, sender_account_id, origin, reporter_account_id, kind, snapshot, sender_name, sender_address, note, reason, details, created_at)
         VALUES (?, ?, ?, 'card', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId("srp"), c.send_id!, sender.sender_account_id, p.accountId, c.kind!, c.snapshot!, c.sender_name!, c.sender_address!, c.note, input.reason, input.details, nowIso());
      audit(app, p.accountId, "send_report", id, "success");
    }
    markHandled(app, p.accountId, id);
  });
  return { ok: true };
}
