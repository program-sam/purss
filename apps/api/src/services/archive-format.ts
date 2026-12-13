import { createHash } from "node:crypto";
import { z } from "zod";
import { ANNOTATION_BODY_MAX, ANNOTATION_CONTEXT_MAX, ANNOTATION_QUOTE_MAX, ITEM_KINDS, MAX_CUSTOM_CSS, PUBLICATION_LAYOUTS, SEND_CARDS_MAX, SEND_PEOPLE_MAX, WORKFLOW_STATES, aiFilterRuleSchema, basicFilterRuleSchema, sendCardContentSchema } from "@purss/domain";
import { server } from "@purss/translations/server";

/*
 * PURSS export archive, schema version 1.
 *
 * One JSON document, written as a stream. Top-level fields, in order:
 *   format           "purss-export"
 *   schemaVersion    1; an importer rejects a newer version instead of guessing
 *   exportedAt       ISO time
 *   omitted          plain-language list of what is deliberately not in the file
 *   sources          followed and unfollowed sources; private ones are secret-free references
 *   collections      source and filter collections (filters reference archive ids)
 *   baskets          basket definitions
 *   memberships      basket -> item pins with the kept version and keep time
 *   items            items with every stored version (current and kept, each saying whether the feed's
 *                    full text was too large to store), captured text (fetched
 *                    by the server or sent by the person's browser, by `kind`),
 *                    workflow / progress / isNew state, and original publisher GUIDs
 *   preferences      one object
 *   stateLog         the account's own workflow changes (item, from, to, time), oldest first;
 *                    optional on import
 *   annotations      the person's own highlights and notes (item, kind, quoted passage with its
 *                    context and position, the text it was made on, comment or note, times);
 *                    removed ones are not exported; optional on import like stateLog
 *   images           the pictures kept with items in baskets that keep readable text (item, address
 *                    they were saved from, type, hash, the bytes as base64); written only when there
 *                    are any
 *   itemReminders    the days set with "Remind me" on kept items (item, day "YYYY-MM-DD", note); written
 *                    only when there are any
 *   publications     publishing settings of baskets and collections (target, name shown, description,
 *                    search listing, layout, custom CSS) with their public notes; written only when there are any; an
 *                    import never publishes anything; a file may name this section `shares`, which is
 *                    read as `publications`
 *   sendPeople       the addresses the person sent to with Send, to suggest again (address, last time); written only
 *                    when there are any
 *   sendCards        the cards sent to the person (what was sent, who sent it and their note, when it came, when it
 *                    was dealt with); no link tokens, keys or ids of anyone else; an import makes cards only: no email
 *                    and no notification, and nothing to block or report with; written only when there are any
 *   filters          Smart and Basic filters (the source or collection, the rule, whether it is on); written
 *                    only when there are any; an import turns Smart filters off
 *   manifest         { algorithm: "sha256", sections: { <name>: { count, sha256 } } }
 *
 * `manifest` comes last because the file is streamed; its hashes cover the exact JSON text
 * of each section (JSON.stringify of the section value, no whitespace). IDs inside the file
 * are archive IDs: an import allocates new IDs and maps them. Nothing in the archive is a
 * credential: passwords, sessions, tokens, service secrets, private feed/item/media
 * addresses and collection-engine identifiers are never written.
 */

export const ARCHIVE_FORMAT = "purss-export";
export const ARCHIVE_SCHEMA_VERSION = 1;
export const SECTION_NAMES = ["sources", "collections", "baskets", "memberships", "items", "preferences"] as const;
/** Sections a file may leave out; when present they are checked against the manifest like the others. */
export const OPTIONAL_SECTION_NAMES = ["stateLog", "annotations", "images", "itemReminders", "publications", "sendPeople", "sendCards", "filters"] as const;
export type SectionName = (typeof SECTION_NAMES)[number] | (typeof OPTIONAL_SECTION_NAMES)[number];

export const ARCHIVE_OMITTED: readonly string[] = [
  server.api.archiveFormat.neverExportedCredentials,
  server.api.archiveFormat.engineDataNotIncluded,
  server.api.archiveFormat.privateLinksLeftOut,
  server.api.archiveFormat.secretAddressesLeftOut,
  server.api.archiveFormat.temporaryDataNotExported,
  server.api.archiveFormat.onlySavedIncluded,
  server.api.archiveFormat.publishingExported,
  server.api.archiveFormat.sendExported,
];

export const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

// ---------- import validation ----------
// Every field is bounded: an archive is untrusted input even when it came from us.

const id = z.string().min(1).max(120);
const iso = z.string().max(40).nullable().default(null);
const text = (max: number) => z.string().max(max);

const sourceSchema = z.object({
  id,
  kind: z.enum(["feed", "youtube", "podcast", "publication", "private", "manual"]),
  title: text(300),
  origin: text(200).default(server.words.rssFeed),
  siteUrl: text(2000).nullable().default(null),
  feedUrl: text(2000).nullable().default(null),
  isPrivate: z.boolean().default(false),
  reconnectRequired: z.boolean().default(false),
  curator: text(100).nullable().default(null),
  hue: z.number().int().min(0).max(359).default(210),
  followed: z.boolean().default(true),
  paused: z.boolean().default(false),
  notify: z.enum(["default", "on", "muted"]).default("default"),
  fullText: z.boolean().default(false),
  createdAt: iso,
  lastItemAt: iso,
});

const collectionSchema = z.object({
  id,
  name: text(80),
  emoji: text(8).nullable().default(null),
  mode: z.enum(["sources", "filter"]),
  view: z.enum(["list", "cards", "board", "table", "timeline"]).default("list"),
  query: z.unknown().default(null),
  showOnHome: z.boolean().default(true),
  position: z.number().int().min(0).default(0),
  createdAt: iso,
  sourceIds: z.array(id).max(5000).default([]),
});

const basketSchema = z.object({
  id,
  name: text(80),
  captureMode: z.enum(["metadata", "text"]).default("text"),
  view: z.enum(["list", "cards", "timeline"]).default("list"),
  position: z.number().int().min(0).default(0),
  createdAt: iso,
});

const membershipSchema = z.object({ basketId: id, itemId: id, versionId: id.nullable().default(null), keptAt: z.string().max(40) });

const versionSchema = z.object({
  id,
  title: text(2000),
  url: text(4000).nullable().default(null),
  summaryHtml: text(500_000).nullable().default(null),
  contentHtml: text(5_000_000).nullable().default(null),
  /** The feed's full text was too large to store, so the version holds its summary only. Optional on import (absent: the text is whole). */
  contentOmitted: z.boolean().default(false),
  createdAt: iso,
});

const captureSchema = z.object({
  id,
  /** "fulltext": the server fetched the page; "browser": the person's browser sent its readable text. Optional on import (older files have server captures only). */
  kind: z.enum(["fulltext", "browser"]).default("fulltext"),
  status: z.enum(["done", "failed"]),
  title: text(2000).nullable().default(null),
  text: text(5_000_000).nullable().default(null),
  html: text(5_000_000).nullable().default(null),
  finalUrl: text(4000).nullable().default(null),
  error: text(500).nullable().default(null),
  /** Whether a finished server capture passed the checks (full) or is only part of the page, and why. Absent: not checked. */
  quality: z.enum(["full", "partial"]).nullable().default(null),
  partialReason: z.enum(["gated", "references", "short"]).nullable().default(null),
  createdAt: iso,
  completedAt: iso,
});

const itemSchema = z.object({
  id,
  /** The item's number in the account it came from (its short link). */
  number: z.number().int().min(1).max(999_999_999_999_999).optional(), // 15 digits, as the short link takes
  sourceId: id.nullable().default(null),
  kind: z.string().max(20).default("article"),
  title: text(2000),
  url: text(4000).nullable().default(null),
  urlRedacted: z.boolean().default(false),
  author: text(500).nullable().default(null),
  imageUrl: text(4000).nullable().default(null),
  durationSeconds: z.number().int().min(0).nullable().default(null),
  doi: text(200).nullable().default(null),
  curatorNote: text(5000).nullable().default(null),
  publishedAt: iso,
  discoveredAt: iso,
  /** The item's time in lists; an item without it is listed at its publication date, else its arrival. */
  listedAt: iso,
  createdAt: iso,
  enclosures: z.array(z.object({ url: text(4000), type: text(200).nullable().default(null), length: z.number().nullable().default(null) })).max(10).default([]),
  /** The categories the feed gave the item, as it wrote them. */
  categories: z.array(text(200)).max(100).default([]),
  currentVersionId: id.nullable().default(null),
  versions: z.array(versionSchema).max(50).default([]),
  captures: z.array(captureSchema).max(50).default([]),
  state: z.object({
    workflow: z.enum(WORKFLOW_STATES).default("undecided"),
    isNew: z.boolean().default(false),
    progress: z.number().min(0).max(1).default(0),
    openedAt: iso,
  }).default({ workflow: "undecided", isNew: false, progress: 0, openedAt: null }),
  originalGuids: z.array(text(2000)).max(5).default([]),
});

const publicationSchema = z.object({
  targetKind: z.enum(["basket", "collection"]),
  targetId: id,
  curatorName: text(60),
  description: text(500).nullable().default(null),
  listed: z.boolean().default(false),
  layout: z.enum(PUBLICATION_LAYOUTS).default("list"),
  customCss: text(MAX_CUSTOM_CSS).nullable().default(null),
  notes: z.array(z.object({ itemId: id, note: text(600) })).max(100_000).default([]),
});

const filterScope = { sourceId: id.nullable().default(null), collectionId: id.nullable().default(null), enabled: z.boolean().default(false) };
const filterSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("smart"), ...filterScope, rule: aiFilterRuleSchema }),
  z.object({ kind: z.literal("basic"), ...filterScope, rule: basicFilterRuleSchema.refine((r) => r.keep.length + r.drop.length > 0) }),
]).refine((f) => (f.sourceId === null) !== (f.collectionId === null));

const stateLogSchema = z.object({ itemId: id, from: z.enum(WORKFLOW_STATES), to: z.enum(WORKFLOW_STATES), at: z.string().max(40) });

const annotationSchema = z.object({
  id,
  itemId: id,
  kind: z.enum(["highlight", "note"]),
  quote: z.object({ exact: text(ANNOTATION_QUOTE_MAX).min(1), prefix: text(ANNOTATION_CONTEXT_MAX).default(""), suffix: text(ANNOTATION_CONTEXT_MAX).default("") }).nullable().default(null),
  position: z.object({ start: z.number().int().min(0).max(50_000_000), end: z.number().int().min(0).max(50_000_000) }).nullable().default(null),
  target: z.object({ kind: z.enum(["capture", "version"]), id }).nullable().default(null),
  body: text(ANNOTATION_BODY_MAX).nullable().default(null),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
}).refine((a) => (a.kind === "highlight" ? a.quote !== null && a.quote.exact.trim().length > 0 : !!a.body?.trim()));

/** A day set with "Remind me" on a kept item (the person's own calendar day) and its note. */
const itemReminderSchema = z.object({ itemId: id, remindOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), note: text(300).nullable().default(null) });

/** An address the person sent to with Send. */
const sendPersonSchema = z.object({ address: text(254), lastSentAt: z.string().max(40) });
/** A card sent to the person: what was sent, who sent it, the note, and when. */
const sendCardSchema = z.object({
  card: sendCardContentSchema,
  sender: z.object({ name: text(300), address: text(254) }),
  note: text(1000).nullable().default(null),
  receivedAt: z.string().max(40),
  expiresAt: z.string().max(40),
  handledAt: iso,
});

const imageSchema = z.object({
  itemId: id,
  url: text(2048),
  role: z.enum(["cover", "inline"]),
  contentType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  data: text(14_000_000),
});

const sectionStats = z.object({ count: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/) });

export const archiveSchema = z.object({
  format: z.literal(ARCHIVE_FORMAT),
  schemaVersion: z.number().int(),
  exportedAt: z.string().max(40),
  omitted: z.array(z.string().max(500)).max(50).default([]),
  sources: z.array(sourceSchema).max(20_000),
  collections: z.array(collectionSchema).max(5000),
  baskets: z.array(basketSchema).max(2000),
  memberships: z.array(membershipSchema).max(1_000_000),
  items: z.array(itemSchema).max(500_000),
  preferences: z.record(z.string(), z.unknown()),
  stateLog: z.array(stateLogSchema).max(2_000_000).default([]),
  annotations: z.array(annotationSchema).max(1_000_000).default([]),
  images: z.array(imageSchema).max(1_000_000).default([]),
  itemReminders: z.array(itemReminderSchema).max(1_000_000).default([]),
  publications: z.array(publicationSchema).max(10_000).default([]),
  sendPeople: z.array(sendPersonSchema).max(SEND_PEOPLE_MAX).default([]),
  sendCards: z.array(sendCardSchema).max(SEND_CARDS_MAX).default([]),
  filters: z.array(filterSchema).max(50_000).default([]),
  manifest: z.object({
    algorithm: z.literal("sha256"),
    /** Send's addresses and cards the export could not hold (past the bounds); written only when there were any. */
    leftOut: z.object({ sendPeople: z.number().int().min(0), sendCards: z.number().int().min(0) }).optional(),
    sections: z.object({
      ...(Object.fromEntries(SECTION_NAMES.map((n) => [n, sectionStats])) as Record<(typeof SECTION_NAMES)[number], typeof sectionStats>),
      stateLog: sectionStats.optional(),
      annotations: sectionStats.optional(),
      images: sectionStats.optional(),
      itemReminders: sectionStats.optional(),
      publications: sectionStats.optional(),
      sendPeople: sectionStats.optional(),
      sendCards: sectionStats.optional(),
      filters: sectionStats.optional(),
    }),
  }),
});

const ENTRY_SCHEMAS: Record<string, z.ZodType> = {
  sources: sourceSchema, collections: collectionSchema, baskets: basketSchema, memberships: membershipSchema, items: itemSchema,
  stateLog: stateLogSchema, annotations: annotationSchema, images: imageSchema, itemReminders: itemReminderSchema, publications: publicationSchema, sendPeople: sendPersonSchema, sendCards: sendCardSchema, filters: filterSchema,
};

/**
 * About how many values a JSON text holds, counted without parsing it (a scan that allocates nothing): every
 * object and array, plus one per comma between values or members. Parsing costs memory per value, not per byte
 * (a file of millions of one-letter strings is small), so a budget on this keeps parsing an export's memory known.
 * Nesting deeper than any export has (`maxDepth`) counts as over the budget: millions of brackets inside each other
 * are few values but costly to parse.
 */
export function countJsonValues(text: string, stopAt = Infinity, maxDepth = Infinity): number {
  let n = text.trim() ? 1 : 0;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++; // backslash: skip the escaped character
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 || c === 91) { // { [
      if (++depth > maxDepth) return stopAt;
      if (++n >= stopAt) return n;
    } else if (c === 125 || c === 93) depth--; // } ]
    else if (c === 44 && ++n >= stopAt) return n; // ,
  }
  return n;
}

export type Archive = z.infer<typeof archiveSchema>;
export type ArchiveItem = z.infer<typeof itemSchema>;
export type ArchiveSource = z.infer<typeof sourceSchema>;
export type ArchiveCollection = z.infer<typeof collectionSchema>;
export type ArchivePublication = z.infer<typeof publicationSchema>;
export type ArchiveAnnotation = z.infer<typeof annotationSchema>;

export class ArchiveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * A file that names the publications section `shares` (in the document and in its manifest) is read under the current name. The
 * section's text is the same, so its hash still matches. A file that has both keeps its `publications`.
 */
function withCurrentSectionNames(head: Record<string, unknown>): Record<string, unknown> {
  const renamed = (o: Record<string, unknown>): Record<string, unknown> => {
    if (o.shares === undefined || o.publications !== undefined) return o;
    const { shares, ...rest } = o;
    return { ...rest, publications: shares };
  };
  const out = renamed(head);
  const manifest = out.manifest as { sections?: unknown } | null | undefined;
  if (!manifest || typeof manifest !== "object" || !manifest.sections || typeof manifest.sections !== "object") return out;
  return { ...out, manifest: { ...manifest, sections: renamed(manifest.sections as Record<string, unknown>) } };
}

/**
 * Check an export file: format, version, per-section counts and hashes, then field bounds.
 * `raw` is the parsed JSON before any defaults are applied, so hashes cover exactly what was written.
 */
export function parseArchive(raw: unknown): Archive {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ArchiveError("not_archive", server.api.archiveFormat.notExport);
  const head = withCurrentSectionNames(raw as Record<string, unknown>);
  if (head.format !== ARCHIVE_FORMAT) throw new ArchiveError("not_archive", server.api.archiveFormat.notExport);
  if (typeof head.schemaVersion !== "number" || !Number.isInteger(head.schemaVersion) || head.schemaVersion < 1) {
    throw new ArchiveError("bad_version", server.api.archiveFormat.noReadableVersion);
  }
  if (head.schemaVersion > ARCHIVE_SCHEMA_VERSION) {
    throw new ArchiveError("newer_version", server.api.archiveFormat.newerVersion);
  }
  const manifest = head.manifest as { sections?: Record<string, { count?: unknown; sha256?: unknown }> } | undefined;
  if (!manifest?.sections) throw new ArchiveError("incomplete", server.api.archiveFormat.incomplete);
  const verify = (name: SectionName, section: unknown, stats: { count?: unknown; sha256?: unknown } | undefined) => {
    if (section === undefined || !stats) throw new ArchiveError("incomplete", server.api.archiveFormat.missingSection(name));
    const count = Array.isArray(section) ? section.length : 1;
    if (stats.count !== count || stats.sha256 !== sha256Hex(JSON.stringify(section))) {
      throw new ArchiveError("damaged", server.api.archiveFormat.damagedSection(name));
    }
  };
  for (const name of SECTION_NAMES) verify(name, head[name], manifest.sections[name]);
  for (const name of OPTIONAL_SECTION_NAMES) {
    if (head[name] !== undefined || manifest.sections[name] !== undefined) verify(name, head[name], manifest.sections[name]);
  }
  // Entry by entry first, stopping at the first bad one: checking a whole section at once would build one
  // issue per bad entry, and a file of a million bad entries would take far more memory than the file.
  for (const [name, schema] of Object.entries(ENTRY_SCHEMAS)) {
    const section = head[name];
    if (!Array.isArray(section)) continue;
    for (let i = 0; i < section.length; i++) {
      const entry = schema.safeParse(section[i]);
      if (!entry.success) {
        const issue = entry.error.issues[0];
        throw new ArchiveError("invalid", server.api.archiveFormat.unreadableDetailsAt([name, i, ...(issue?.path ?? [])].slice(0, 3).join(".")));
      }
    }
  }
  const parsed = archiveSchema.safeParse(head);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.slice(0, 3).join(".")})` : "";
    throw new ArchiveError("invalid", server.api.archiveFormat.unreadableDetails(where));
  }
  return parsed.data;
}

export const KNOWN_KINDS: readonly string[] = ITEM_KINDS;
