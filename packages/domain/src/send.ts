import { z } from "zod";
import { REPORT_REASONS } from "./features.ts";
import type { ReportReason } from "./features.ts";

/*
 * Send: one person sends one thing (an item, a source or a published page) to one email address. These are the shapes
 * the send routes (apps/api/src/routes/sends.ts) answer and take, so the interface and the server agree. Nothing in them
 * says whether an address belongs to an account.
 */

export const SEND_KINDS = ["item", "source", "publication"] as const;
export type SendKind = (typeof SEND_KINDS)[number];

/** The longest note a sender may add. It can't hold a web address. */
export const SEND_NOTE_MAX = 200;
/** The most addresses a person's list remembers, and the most cards they hold (an export and an import hold to the same figures). */
export const SEND_PEOPLE_MAX = 200;
export const SEND_CARDS_MAX = 1000;

/** POST /api/sends. `requestId` is made by the app for one press of Send: sending it again (a double tap, a retry) is the same send. */
export const sendRequestSchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  kind: z.enum(SEND_KINDS),
  targetId: z.string().min(1).max(120),
  address: z.string().min(3).max(254),
  note: z.string().max(1000).nullish(),
}).strict();
export type SendRequest = z.infer<typeof sendRequestSchema>;

/** The answer to every accepted send: the same whoever the address belongs to, and whether or not anything is delivered. */
export type SendAnswer = { ok: true };

/** Why Send isn't available to this person now; `null` when it is. */
export type SendUnavailable = "off" | "no_mail" | "hold" | "unconfirmed" | "paused";

/** GET /api/sends/status: what the dialog needs before it opens. `replyTo` is the confirmed address replies go to, shown in the dialog. */
export type SendStatusDTO = {
  available: boolean;
  unavailable: SendUnavailable | null;
  replyTo: string | null;
  senderName: string;
  /** Addresses are remembered for next time (Settings). */
  remember: boolean;
};

/** What a card, a link's preview and a send's email show of the thing sent. Taken from public data only, cleaned of control and direction characters. */
export type SendCardContent = {
  kind: SendKind;
  title: string;
  summary: string | null;
  /** The kind of item: article, video, paper, post, podcast or link; null for a source or a published page. */
  itemKind: string | null;
  /** Open original: the thing's own address; null when it has no public one. */
  url: string | null;
  /** The host of `url`, shown beside Open original. */
  host: string | null;
  /** The source the thing is from, for an item; the source itself for a source. */
  source: { title: string; hue: number; initials: string } | null;
  /** What Follow looks up (a feed address, or a page that has one); null where following isn't offered. The recipient's own link lookup decides what it finds. */
  followAddress: string | null;
  publishedAt: string | null;
  /** A published page's curator. */
  curator: string | null;
  /** What a published page is of: a basket or a collection (null for an item or a source, and for a card made before this was kept). */
  targetKind: "basket" | "collection" | null;
};

/** The same shape as a zod schema, for a card read back from an archive: the file is untrusted, so the server cleans every string again. */
export const sendCardContentSchema = z.object({
  kind: z.enum(SEND_KINDS),
  title: z.string().max(1000),
  summary: z.string().max(2000).nullable(),
  itemKind: z.string().max(40).nullable(),
  url: z.string().max(2048).nullable(),
  host: z.string().max(300).nullable(),
  source: z.object({ title: z.string().max(1000), hue: z.number().int().min(0).max(360), initials: z.string().max(8) }).nullable(),
  followAddress: z.string().max(2048).nullable(),
  publishedAt: z.string().max(40).nullable(),
  curator: z.string().max(300).nullable(),
  targetKind: z.enum(["basket", "collection"]).nullable().default(null),
});

/** GET /api/sends/targets/:kind/:id: whether the thing can be sent, and exactly what would be sent. */
export type SendabilityDTO = {
  sendable: boolean;
  /** Why not: a private source or one of its items, no public address, a page that isn't published, or something gone. */
  blocked: "private" | "no_public_link" | "not_published" | "gone" | null;
  card: SendCardContent | null;
};

/** POST /api/sends/preview: what the link in an email opens. Anyone who has the link can open it. */
export type SendPreviewDTO = {
  card: SendCardContent;
  sender: { name: string; address: string };
  note: string | null;
  expiresAt: string;
};
export const sendPreviewSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/) }).strict();

/** A card a member received. */
export type ReceivedCardDTO = {
  id: string;
  card: SendCardContent;
  sender: { name: string; address: string };
  note: string | null;
  createdAt: string;
  handledAt: string | null;
  /** The sender can be blocked and the card reported (false for a card from an export, or one whose sender has left). */
  canBlock: boolean;
  canReport: boolean;
};

export const sendCardKeepSchema = z.object({ basketId: z.string().min(1).max(120), readableText: z.boolean().optional() }).strict();
/** The reasons for reporting something sent: those for a published page, without copyright (the person who sent a link doesn't copy anyone's work). Reports made before this list was shortened keep the reason they were stored with. */
export const SEND_REPORT_REASONS = ["illegal", "spam", "harassment", "privacy", "other"] as const satisfies readonly ReportReason[];
export const sendReportSchema = z.object({ reason: z.enum(SEND_REPORT_REASONS), details: z.string().trim().max(1000).default("") }).strict();
export type SendReportInput = z.infer<typeof sendReportSchema>;

/** GET /api/sends/people: the addresses sent to, newest first. */
export type SendPersonDTO = { id: string; address: string; lastSentAt: string };
export type SendPeopleDTO = { remember: boolean; people: SendPersonDTO[] };
export const sendRememberSchema = z.object({ remember: z.boolean() }).strict();

/** GET /api/sends/blocks: senders this person blocked. */
export type SendBlockDTO = { id: string; senderName: string; senderAddress: string; createdAt: string };

// ---------- administrators

/** A report about something sent, for administrators: the snapshot as it was reported. */
export type SendReportDTO = {
  id: string;
  reason: ReportReason;
  details: string;
  createdAt: string;
  resolvedAt: string | null;
  resolution: "dismissed" | "paused" | null;
  card: SendCardContent;
  note: string | null;
  sender: { accountId: string | null; name: string; address: string; paused: boolean; openReports: number };
  /** The reporter was a member (a card) or came from the email. */
  via: "card" | "email";
};

/** What an administrator sees of each sender: counts only, never what was sent or to whom. */
export type SendSenderCountsDTO = {
  accountId: string;
  name: string | null;
  email: string | null;
  sends24h: number;
  sendsTotal: number;
  newAddresses: number;
  reports: number;
  refusals: number;
  optOuts: number;
  paused: { reason: string; at: string } | null;
};

/** POST /api/admin/sends/hold/clear: what clearing dropped. Messages waiting under another key go; with the original key back, nothing does (a restore drops what was waiting). Opt-outs and blocks are never dropped. */
export type SendHoldCleared = { ok: true; dropped: { messages: number } };

export type AdminSendOverview = {
  enabled: boolean;
  mailConfigured: boolean;
  /** Send stays off until an administrator clears this. */
  hold: { reason: "restore" | "key_missing" | "key_changed"; since: string } | null;
  health: { status: "unchecked" | "ok" | "failing"; lastError: string | null };
  queue: { waiting: number; oldest: string | null };
  senders: SendSenderCountsDTO[];
};
export const sendPauseSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
