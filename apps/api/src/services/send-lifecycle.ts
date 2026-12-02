import { SEND_CARDS_MAX, SEND_NOTE_MAX, SEND_PEOPLE_MAX, initialsFor, newId } from "@purss/domain";
import type { ArchivedCardContent, SendCardContent } from "@purss/domain";
import type { App } from "../app.ts";
import { addSeconds, nowIso } from "../http.ts";
import { setSendHold } from "./send-keys.ts";
import { SEND_KEEP_DAYS } from "./send-limits.ts";
import { sendableLink } from "./send-targets.ts";
import { cleanText, parseAddress } from "./send-text.ts";
import { getPreferences } from "./preferences.ts";

/*
 * Send's rows when an account goes, when an archive is made or read, and when a backup is restored.
 *
 * Deleting an account stops what it sent (nothing pending is handed on, no link previews, no reports against it) and deletes what it
 * holds; the cards other people received from it stay theirs. Exporting writes the addresses a person remembered and the cards they
 * hold, with the sender's name and address as the card showed them, and never a token, a key or another account's id; reading an
 * archive makes cards and remembered addresses only: no email, no notification, and no link to a send, so nothing to block or report with.
 */

/** Everything Send holds for an account, as sender and as recipient. Inside the deletion's transaction, before the account's own rows. */
export function deleteSendData(app: App, accountId: string): void {
  const mine = "SELECT id FROM sends WHERE sender_account_id = ?";
  app.db.run(`DELETE FROM send_queue WHERE send_id IN (${mine})`, accountId);
  app.db.run(`UPDATE mail_optouts SET send_id = NULL WHERE send_id IN (${mine})`, accountId);
  app.db.run("DELETE FROM send_reports WHERE sender_account_id = ?", accountId);
  app.db.run("UPDATE send_reports SET reporter_account_id = NULL WHERE reporter_account_id = ?", accountId);
  app.db.run("UPDATE send_reports SET resolved_by = NULL WHERE resolved_by = ?", accountId);
  app.db.run("UPDATE send_pauses SET paused_by = NULL WHERE paused_by = ?", accountId);
  app.db.run("DELETE FROM sends WHERE sender_account_id = ?", accountId);
  app.db.run("DELETE FROM send_attempts WHERE sender_account_id = ?", accountId);
  app.db.run("DELETE FROM send_pauses WHERE sender_account_id = ?", accountId);
  app.db.run("DELETE FROM send_refusals WHERE sender_account_id = ?", accountId);
  app.db.run("DELETE FROM send_blocks WHERE sender_account_id = ? OR account_id = ?", accountId, accountId);
  app.db.run("DELETE FROM send_people WHERE account_id = ?", accountId);
  app.db.run("DELETE FROM received_cards WHERE account_id = ?", accountId);
}

/** A read of the database as the export's snapshot sees it (services/portability.ts), so what Send adds is from the same moment as everything else in the file. */
export type SnapshotReader = <T>(sql: string, ...params: (string | number | null)[]) => T[];

export function exportSendPeople(all: SnapshotReader, accountId: string): { address: string; lastSentAt: string }[] {
  return all<{ address: string; last_sent_at: string }>("SELECT address, last_sent_at FROM send_people WHERE account_id = ? ORDER BY last_sent_at DESC, id LIMIT ?", accountId, SEND_PEOPLE_MAX)
    .map((r) => ({ address: r.address, lastSentAt: r.last_sent_at }));
}

export function exportSendCards(all: SnapshotReader, accountId: string): { card: SendCardContent; sender: { name: string; address: string }; note: string | null; receivedAt: string; expiresAt: string; handledAt: string | null }[] {
  return all<{ snapshot: string; sender_name: string; sender_address: string; note: string | null; created_at: string; expires_at: string; handled_at: string | null }>(
    "SELECT snapshot, sender_name, sender_address, note, created_at, expires_at, handled_at FROM received_cards WHERE account_id = ? AND removed_at IS NULL AND snapshot IS NOT NULL ORDER BY created_at, id LIMIT ?", accountId, SEND_CARDS_MAX)
    .map((r) => ({ card: JSON.parse(r.snapshot) as SendCardContent, sender: { name: r.sender_name, address: r.sender_address }, note: r.note, receivedAt: r.created_at, expiresAt: r.expires_at, handledAt: r.handled_at }));
}

type ArchiveCard = { card: ArchivedCardContent; sender: { name: string; address: string }; note: string | null; receivedAt: string; expiresAt: string; handledAt: string | null };

/** The card as an archive gave it, cleaned again, with every address checked again: a file is untrusted. Null when there is nothing safe to show, or its kind isn't one this server sends. */
function cleanedCard(c: ArchivedCardContent): SendCardContent | null {
  if (c.kind !== "item" && c.kind !== "source") return null;
  const title = cleanText(c.title, 200);
  if (!title) return null;
  const url = sendableLink(c.url);
  const source = c.source ? { title: cleanText(c.source.title, 120) || title, hue: c.source.hue, initials: initialsFor(cleanText(c.source.title, 120) || title) } : null;
  return {
    kind: c.kind, title, summary: cleanText(c.summary, 280) || null, itemKind: c.itemKind && /^[a-z]{3,10}$/.test(c.itemKind) ? c.itemKind : null,
    url, host: url ? new URL(url).host : null, source, followAddress: sendableLink(c.followAddress), publishedAt: c.publishedAt && !Number.isNaN(Date.parse(c.publishedAt)) ? c.publishedAt : null,
  };
}

const asTime = (v: string | null): string | null => (v && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);

/**
 * Read an archive's Send sections into an account. Makes no email, notification or link to any send. Returns what was made, and what the file held
 * that was not brought in (not an address or a card, a card of a kind that isn't sent, expired, or past what a person holds): nothing is left out without being counted.
 */
export function importSendData(app: App, accountId: string, doc: { sendPeople: { address: string; lastSentAt: string }[]; sendCards: ArchiveCard[] }): { people: number; cards: number; leftOut: { sendPeople: number; sendCards: number } } {
  const out = { people: 0, cards: 0, leftOut: { sendPeople: 0, sendCards: 0 } };
  const now = nowIso();
  const remembering = getPreferences(app, accountId).rememberAddresses;
  let room = SEND_PEOPLE_MAX - app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM send_people WHERE account_id = ?", accountId)!.n;
  for (const p of doc.sendPeople) {
    const address = remembering ? parseAddress(p.address) : null;
    if (!address) { out.leftOut.sendPeople++; continue; }
    const at = asTime(p.lastSentAt) ?? now;
    if (app.db.get("SELECT 1 FROM send_people WHERE account_id = ? AND address = ?", accountId, address.toLowerCase())) continue; // already there
    if (room <= 0) { out.leftOut.sendPeople++; continue; }
    out.people += app.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES (?, ?, ?, ?)", newId("spl"), accountId, address.toLowerCase(), at < now ? at : now).changes;
    room--;
  }
  const latest = addSeconds(SEND_KEEP_DAYS * 86400);
  let cardRoom = SEND_CARDS_MAX - app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM received_cards WHERE account_id = ? AND removed_at IS NULL", accountId)!.n;
  for (const c of doc.sendCards) {
    const card = cleanedCard(c.card);
    const address = parseAddress(c.sender.address);
    const name = cleanText(c.sender.name, 80);
    const expires = asTime(c.expiresAt) ?? latest;
    if (!card || !address || !name || expires <= now || cardRoom <= 0) { out.leftOut.sendCards++; continue; }
    out.cards += app.db.run(
      "INSERT INTO received_cards (id, account_id, send_id, kind, snapshot, sender_name, sender_address, note, created_at, handled_at, expires_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
      newId("crd"), accountId, card.kind, JSON.stringify(card), name, address, cleanText(c.note, SEND_NOTE_MAX) || null, asTime(c.receivedAt) ?? now, asTime(c.handledAt), expires < latest ? expires : latest).changes;
    cardRoom--;
  }
  return out;
}

/**
 * After a backup is restored (scripts/restore.ts): nothing that was waiting to go is sent, and Send stays off until an administrator has
 * cleared it, because opt-outs made after the backup are not in it. Returns how many messages and sends were dropped.
 */
export function holdAfterRestore(app: App): { queued: number; pending: number } {
  const queued = app.db.run("DELETE FROM send_queue").changes;
  const pending = app.db.run("UPDATE sends SET state = 'dropped', sealed_message = NULL, decided_at = ? WHERE state = 'pending'", nowIso()).changes;
  // Every link's token is replaced, so no link from before the restore opens anything (a message that was waiting had never been sent, and one
  // that had been might be in a mailbox beside a send this database no longer knows the end of).
  app.db.run("UPDATE sends SET token_hash = lower(hex(randomblob(32)))");
  setSendHold(app, "restore");
  return { queued, pending };
}
