import { createHash } from "node:crypto";
import { z } from "zod";
import { MAX_COVER_BYTES, isStoredCover } from "@purss/connectors";
import type { ItemDTO } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { emit } from "../app.ts";
import { addSeconds, notFound, nowIso } from "../http.ts";
import { isAccountUsable } from "./deletion.ts";
import { enqueue } from "./jobs.ts";
import { server } from "@purss/translations/server";

/**
 * Podcast episodes' own covers. The publisher's file is often a megabyte or more, so this PURSS shows small WebP copies that the
 * worker makes (connectors/covers.ts): one for rows and the player, one for the item view and cards. An episode that arrives gets
 * its copies within a tick; an older one when a list or the item view first shows it. A cover that is the show's art again counts
 * as none. The copies belong to the item, are not counted in storage and not exported, and are forgotten some time after they were
 * made unless the episode is kept or still to be listened to: they are made again when it is shown again. A private source's
 * pictures are never fetched by the server: its episodes show the publisher's picture, as any item does.
 */

/** An episode older than this gets its copies when it is first shown, not as soon as its picture is known. */
const EAGER_SECONDS = 30 * 86_400;
/** A picture that could not be had is asked for again when it is shown after this. */
const RETRY_SECONDS = 86_400;
const KEEP_SECONDS = 90 * 86_400;
const PURGE_BATCH = 500;

type CoverRow = { id: string; account_id: string; image_url: string; state: string | null; url: string | null; checked_at: string | null; icon: Uint8Array | null };

/** Ask for the copies these items still lack. Optional work: an error in it is logged and never reaches the caller. */
export function queueCovers(app: App, itemIds: readonly string[], opts: { arrived?: boolean; opened?: boolean } = {}): void {
  if (!itemIds.length) return;
  const inside = app.db.inTransaction;
  try {
    app.db.tx(() => {
      const rows = app.db.all<CoverRow>(
        `SELECT i.id, i.account_id, i.image_url, c.state, c.url, c.checked_at, (SELECT bytes FROM source_icons si WHERE si.source_id = i.source_id) AS icon
           FROM items i JOIN item_state st ON st.item_id = i.id LEFT JOIN sources s ON s.id = i.source_id LEFT JOIN item_covers c ON c.item_id = i.id
          WHERE i.id IN (${itemIds.map(() => "?").join(",")}) AND i.kind = 'podcast' AND i.image_url LIKE 'http%' AND length(i.image_url) <= 2048 AND COALESCE(s.is_private, 0) = 0
            ${opts.arrived ? "AND st.workflow <> 'ignored' AND i.discovered_at >= ?" : ""}`,
        ...itemIds, ...(opts.arrived ? [addSeconds(-EAGER_SECONDS)] : []));
      const order = new Map(itemIds.map((id, at) => [id, at]));
      for (const r of rows) {
        if (r.url === r.image_url && (r.state !== "none" || r.checked_at! > addSeconds(-RETRY_SECONDS))) continue;
        if (!isAccountUsable(app, r.account_id)) continue;
        const job = enqueue(app, "item.cover", { itemId: r.id, url: r.image_url, showArt: r.icon ? Buffer.from(r.icon).toString("base64") : null },
          { accountId: r.account_id, idempotencyKey: `cover:${r.id}:${createHash("sha256").update(r.image_url).digest("hex").slice(0, 16)}`, maxAttempts: 3 });
        // Covers are made in order of run_after: an episode someone opened, then a list they look at from its top, then what merely arrived.
        if (!opts.arrived) app.db.run("UPDATE jobs SET run_after = ? WHERE id = ? AND status = 'queued' AND attempts = 0 AND run_after > ?",
          addSeconds((opts.opened ? -2 : -1) * 86_400 + order.get(r.id)!), job, addSeconds(-1.5 * 86_400));
      }
    });
  } catch (err) {
    // SQLite ended the caller's transaction itself: the caller can't carry on, so it must hear of it.
    if (inside && !app.db.inTransaction) throw err;
    console.error("[api] covers weren't asked for:", err);
  }
}

/** Ask for the covers of the episodes a person is being shown. */
export function queueShownCovers(app: App, items: readonly Pick<ItemDTO, "id" | "kind" | "imageUrl" | "coverUrl">[], opts: { opened?: boolean } = {}): void {
  queueCovers(app, items.filter((i) => i.kind === "podcast" && i.imageUrl && i.coverUrl === null).map((i) => i.id), opts);
}

const copy = z.string().max(Math.ceil(MAX_COVER_BYTES / 3) * 4 + 4);
const coverResultSchema = z.union([
  z.looseObject({ found: z.literal(true), small: copy, large: copy }),
  z.looseObject({ found: z.literal(false), reason: z.unknown().optional() }),
]);

/** Store the worker's answer, if it is about the picture the item still has. Bytes that aren't small WebPs are dropped, never stored or served. */
export function completeCover(app: App, payload: { itemId: string; url: string }, raw: unknown): void {
  const item = app.db.get<{ account_id: string; source_id: string | null; is_private: number | null }>(
    "SELECT i.account_id, i.source_id, s.is_private FROM items i LEFT JOIN sources s ON s.id = i.source_id WHERE i.id = ? AND i.image_url = ?", payload.itemId, payload.url);
  // Its picture may have changed (the new one has its own job), or its source been made private, while this one was fetched.
  if (!item || item.is_private) return;
  const parsed = coverResultSchema.safeParse(raw);
  const found = parsed.success && parsed.data.found ? { small: Buffer.from(parsed.data.small, "base64"), large: Buffer.from(parsed.data.large, "base64") } : null;
  if (found && isStoredCover(found.small) && isStoredCover(found.large)) store(app, payload, item.account_id, "stored", found);
  else store(app, payload, item.account_id, parsed.success && !parsed.data.found && parsed.data.reason === "show" ? "show" : "none");
  announce(app, item.account_id, item.source_id);
}

/** When an account was last told of new covers. Each announcement has open lists load again, so a run of covers is announced now and then and at its end. */
const announced = new WeakMap<App, Map<string, number>>();
const ANNOUNCE_MS = 10_000;

function announce(app: App, accountId: string, sourceId: string | null): void {
  let times = announced.get(app);
  if (!times) announced.set(app, (times = new Map()));
  const more = app.db.get("SELECT 1 FROM jobs WHERE account_id = ? AND kind = 'item.cover' AND status = 'queued' AND run_after <= ? LIMIT 1", accountId, nowIso());
  if (more && Date.now() - (times.get(accountId) ?? 0) < ANNOUNCE_MS) return;
  if (more) times.set(accountId, Date.now()); else times.delete(accountId);
  emit(app, accountId, { type: "items", sourceIds: sourceId ? [sourceId] : [], count: 0 });
}

/** The picture could not be fetched, after its retries. */
export function failCover(app: App, payload: { itemId: string; url: string }): void {
  const item = app.db.get<{ account_id: string }>("SELECT account_id FROM items WHERE id = ? AND image_url = ?", payload.itemId, payload.url);
  if (item) store(app, payload, item.account_id, "none");
}

function store(app: App, payload: { itemId: string; url: string }, accountId: string, state: "stored" | "show" | "none", copies?: { small: Buffer; large: Buffer }): void {
  const digest = copies ? createHash("sha256").update(copies.small).update(copies.large).digest("hex") : null;
  app.db.run(
    `INSERT INTO item_covers (item_id, account_id, url, state, small, large, digest, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (item_id) DO UPDATE SET url = excluded.url, state = excluded.state, small = excluded.small, large = excluded.large, digest = excluded.digest, checked_at = excluded.checked_at`,
    payload.itemId, accountId, payload.url, state, copies?.small ?? null, copies?.large ?? null, digest, nowIso());
}

/** Forget copies made a while ago, unless the episode is kept or still to be listened to (throttled by the batch). */
export function purgeCovers(app: App): void {
  app.db.run(
    `DELETE FROM item_covers WHERE item_id IN (SELECT c.item_id FROM item_covers c JOIN item_state st ON st.item_id = c.item_id
       WHERE c.checked_at < ? AND st.workflow NOT IN ('toread', 'inprogress') AND NOT EXISTS (SELECT 1 FROM basket_items b WHERE b.item_id = c.item_id) LIMIT ${PURGE_BATCH})`,
    addSeconds(-KEEP_SECONDS));
}

export function readCover(app: App, p: Principal, itemId: string, size: "small" | "large", version: string): { bytes: Uint8Array; digest: string } {
  const row = app.db.get<{ bytes: Uint8Array | null; digest: string }>(
    `SELECT c.${size} AS bytes, c.digest FROM item_covers c JOIN items i ON i.id = c.item_id AND i.image_url = c.url LEFT JOIN sources s ON s.id = i.source_id
      WHERE c.item_id = ? AND c.account_id = ? AND c.state = 'stored' AND substr(c.digest, 1, 16) = ? AND COALESCE(s.is_private, 0) = 0`, itemId, p.accountId, version);
  if (!row?.bytes) throw notFound(server.api.images.thatPicture);
  return { bytes: row.bytes, digest: `${size === "large" ? "l" : "s"}${row.digest}` };
}

/** Address of an episode's small copy, versioned by its digest so browsers may cache it for good. */
export function coverUrl(itemId: string, digest: string): string {
  return `/api/items/${encodeURIComponent(itemId)}/cover?v=${digest.slice(0, 16)}`;
}
