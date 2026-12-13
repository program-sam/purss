import { holdCandidate } from "./discovery-cache.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { server } from "@purss/translations/server";
import { newId } from "@purss/domain";
import { batch, entry, makeOwner, makeSource, makeTestApp } from "../testing.ts";
import type { App, Principal } from "../app.ts";
import { PRIVATE_FEED_URL, PRIVATE_ITEM_URL, seedLibrary, publicationRow } from "../features-testing.ts";
import { applySyncBatch } from "./sync.ts";
import { NO_TITLE } from "./content.ts";
import { getItem, getItemDetail, listItems } from "./items.ts";
import { pageToDownload } from "@purss/domain";
import { createBasket, createCollection, patchBasket } from "./collections.ts";
import { changeState, keepItem } from "./state.ts";
import { reconcile, usedBytes } from "./storage.ts";
import { applyImport, reconnectSource, stageImport, streamExport } from "./portability.ts";
import { OPTIONAL_SECTION_NAMES, parseArchive, SECTION_NAMES, sha256Hex } from "./archive-format.ts";
import { setPublicationNote } from "./publications.ts";
import { getPreferences } from "./preferences.ts";
import { HttpError } from "../http.ts";
import { deleteAnnotation, putAnnotation } from "./annotations.ts";
import { setItemReminder } from "./item-reminders.ts";
import { keepLink } from "./links.ts";

const { archiveFormat, portability } = server.api;

type Owner = Principal & { engineUserId: string };

async function exportDoc(app: App, p: Principal): Promise<{ text: string; doc: any; chunks: number }> {
  const parts: string[] = [];
  await streamExport(app, p, (c) => { parts.push(c); });
  const text = parts.join("");
  return { text, doc: JSON.parse(text), chunks: parts.length };
}

/** Recompute the manifest after a test edits a section, as a hostile or foreign producer could. */
function rebuild(doc: any): any {
  const sections: Record<string, { count: number; sha256: string }> = {};
  for (const n of [...SECTION_NAMES, ...OPTIONAL_SECTION_NAMES]) if (doc[n] !== undefined) sections[n] = { count: Array.isArray(doc[n]) ? doc[n].length : 1, sha256: sha256Hex(JSON.stringify(doc[n])) };
  return { ...doc, manifest: { algorithm: "sha256", sections } };
}

function twoAccounts(allowanceB: number | null = null) {
  const a = makeTestApp();
  const b = makeTestApp();
  const pa = makeOwner(a.app);
  const pb = makeOwner(b.app, { allowanceBytes: allowanceB });
  return { a: a.app, b: b.app, pa, pb, cleanup: () => { a.cleanup(); b.cleanup(); } };
}

const count = (app: App, table: string) => app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;

test("export holds no secrets, no private addresses and no engine identifiers", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const lib = seedLibrary(app, p);
  // A public item whose address carries a credential, and sign-in material that must never leave.
  applySyncBatch(app, p.engineUserId, batch([entry("feed/1", { title: "Token link", url: "https://example.org/post?token=ABCDEF123456" })]));
  app.db.run("INSERT INTO sign_in_methods (id, account_id, kind, label, credential_id, public_key, counter, created_at) VALUES (?, ?, 'passkey', 'abcd', 'CREDENTIALID123', x'5055424b4559', 0, ?)", newId("sim"), p.accountId, new Date().toISOString());
  const { text, doc } = await exportDoc(app, p);

  for (const forbidden of [PRIVATE_FEED_URL, "SUPERSECRETTOKEN123", PRIVATE_ITEM_URL, "ITEMSECRET456", "feeds.example", "test-token", "CREDENTIALID123", "Z2tIGr5Ikvymvbvh", "ABCDEF123456",
    "tag:google.com", '"feed/1"', '"feed/2"', p.accountId, p.engineUserId, "engine_stream", "secret_hash", "csrf"]) {
    assert.ok(!text.includes(forbidden), `export must not contain ${forbidden}`);
  }
  parseArchive(doc); // manifest, counts and hashes verify
  assert.equal(doc.format, "purss-export");
  assert.equal(doc.schemaVersion, 1);
  assert.ok(doc.omitted.length >= 5 && doc.omitted.includes(archiveFormat.privateLinksLeftOut), "an omitted section explains the exclusions");

  const priv = doc.sources.find((s: any) => s.id === lib.privateSource);
  assert.deepEqual([priv.isPrivate, priv.reconnectRequired, priv.feedUrl, priv.siteUrl, priv.kind], [true, true, null, null, "private"]);
  const pub = doc.sources.find((s: any) => s.id === lib.publicSource);
  assert.equal(pub.feedUrl, "https://example.org/feed/1.xml");
  assert.equal(pub.reconnectRequired, false);

  const privateItem = doc.items.find((i: any) => i.id === lib.privateItemId);
  assert.equal(privateItem.url, null);
  assert.equal(privateItem.urlRedacted, true);
  assert.deepEqual(privateItem.enclosures, []);
  assert.deepEqual(privateItem.originalGuids, []);
  assert.ok(!JSON.stringify(privateItem).includes("href"), "links inside a private item's text are dropped");
  assert.ok(privateItem.versions[0].summaryHtml.includes("this"), "its words are still there");
  const tokenItem = doc.items.find((i: any) => i.title === "Token link");
  assert.deepEqual([tokenItem.url, tokenItem.urlRedacted], [null, true]);

  // The kept (old) version and the current corrected version are both there, with the capture and the pins.
  const tidal = doc.items.find((i: any) => i.id === lib.pinnedOld.itemId);
  assert.deepEqual(tidal.versions.map((v: any) => v.title), ["Tidal flats and sediment", "Tidal flats (corrected)"]);
  assert.equal(tidal.captures[0].text, "Captured readable text about sediment.");
  assert.equal(doc.memberships.length, 3);
  assert.equal(doc.baskets.length, 2);
});

test("export is a streamed snapshot, works over its storage allowance, and never touches the storage ledger", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  makeSource(app, p, "Many", "feed/1");
  applySyncBatch(app, p.engineUserId, batch(Array.from({ length: 300 }, (_, i) => entry("feed/1", { title: `Post ${i}`, summaryHtml: `<p>${"words ".repeat(120)}</p>` }))));
  app.db.run("UPDATE storage_accounts SET allowance_bytes = 10 WHERE account_id = ?", p.accountId); // far over its storage allowance
  const before = { used: usedBytes(app, p.accountId), events: count(app, "usage_events"), paused: app.db.get("SELECT paused_reason FROM storage_accounts")!.paused_reason };
  const { doc, chunks } = await exportDoc(app, p);
  assert.ok(chunks > 3, "written in pieces, not as one string");
  assert.equal(parseArchive(doc).items.length, 300);
  assert.deepEqual({ used: usedBytes(app, p.accountId), events: count(app, "usage_events"), paused: app.db.get("SELECT paused_reason FROM storage_accounts")!.paused_reason }, before);
  assert.equal(reconcile(app, p.accountId).difference, 0);
});

test("a second export at the same time is refused instead of doubling the load", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  makeSource(app, p, "S", "feed/1");
  applySyncBatch(app, p.engineUserId, batch(Array.from({ length: 50 }, () => entry("feed/1"))));
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const first = streamExport(app, p, async () => { await gate; });
  await assert.rejects(streamExport(app, p, () => {}), (e: unknown) => e instanceof HttpError && e.status === 429);
  release();
  await first;
  await streamExport(app, p, () => {}); // free again
});

test("an export that names its publications section `shares` imports its publishing settings and notes", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  const lib = seedLibrary(a, pa);
  const publicationId = publicationRow(a, pa, "basket", lib.baskets.reading, "published", "Sam Q.");
  const noted = a.db.get<{ item_id: string }>(`SELECT b.item_id FROM basket_items b JOIN items i ON i.id = b.item_id JOIN sources s ON s.id = i.source_id
    WHERE b.basket_id = ? AND s.is_private = 0 ORDER BY b.item_id LIMIT 1`, lib.baskets.reading)!.item_id;
  setPublicationNote(a, pa, publicationId, noted, "Worth it for the maps.");
  const { doc } = await exportDoc(a, pa);
  assert.equal(doc.publications.length, 1);
  assert.equal(doc.shares, undefined, "an export is written under the current name");
  // The same file as it was written before the section had that name: the section and its manifest entry carry `shares`.
  const { publications, manifest, ...rest } = doc;
  const { publications: stats, ...others } = manifest.sections;
  const old = { ...rest, shares: publications, manifest: { ...manifest, sections: { ...others, shares: stats } } };
  assert.equal(parseArchive(old).publications.length, 1);
  const preview = stageImport(b, pb, old);
  assert.equal(preview.counts.publications, 1);
  assert.equal(applyImport(b, pb, preview.token).created.publications, 1);
  const row = b.db.get<{ id: string; status: string; curator_name: string }>("SELECT id, status, curator_name FROM publications")!;
  assert.deepEqual([row.status, row.curator_name], ["draft", "Sam Q."]);
  assert.equal(b.db.get<{ note: string }>("SELECT note FROM publication_notes WHERE publication_id = ?", row.id)!.note, "Worth it for the maps.");
});

test("damaged, cut-short, foreign and newer archives are rejected with plain messages", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  seedLibrary(app, p);
  const { doc, text } = await exportDoc(app, p);
  const edited = structuredClone(doc);
  edited.items[0].title = "Edited after export";
  assert.throws(() => parseArchive(edited), { message: archiveFormat.damagedSection("items") });
  const noManifest = structuredClone(doc);
  delete noManifest.manifest;
  assert.throws(() => parseArchive(noManifest), { message: archiveFormat.incomplete });
  assert.throws(() => parseArchive({ ...doc, schemaVersion: 2 }), { message: archiveFormat.newerVersion });
  assert.throws(() => parseArchive({ ...doc, format: "something-else" }), { message: archiveFormat.notExport });
  assert.throws(() => parseArchive(null), { message: archiveFormat.notExport });
  assert.throws(() => JSON.parse(text.slice(0, text.length - 20)));
  const { app: other, cleanup: c2 } = makeTestApp();
  t.after(c2);
  const po = makeOwner(other);
  assert.throws(() => stageImport(other, po, edited), (e: unknown) => e instanceof HttpError && e.status === 400 && /damaged/.test(e.message));
});

test("import round trip into a fresh PURSS keeps everything, including kept versions and captures", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  const lib = seedLibrary(a, pa);
  changeState(a, pa, lib.pinnedOld.itemId, { workflow: "toread", progress: 0.5, expectedRevision: 0 });
  createCollection(a, pa, { name: "Letters", emoji: "✉️", mode: "sources", sourceIds: [lib.publicSource], query: null, view: "cards" });
  patchBasket(a, pa, lib.baskets.reading, { view: "timeline" });
  createCollection(a, pa, { name: "Reading filter", emoji: null, mode: "filter", sourceIds: [], query: { all: [{ field: "basket", value: [lib.baskets.reading] }, { field: "source", value: [lib.publicSource] }] }, view: "list" });
  const publicationId = publicationRow(a, pa, "basket", lib.baskets.reading, "published", "Sam Q.");
  a.db.run("UPDATE publications SET listed = 1, description = 'good ones', layout = 'cards', custom_css = 'h1{color:teal}' WHERE id = ?", publicationId);
  const noted = a.db.get<{ item_id: string }>(`SELECT b.item_id FROM basket_items b JOIN items i ON i.id = b.item_id JOIN sources s ON s.id = i.source_id
    WHERE b.basket_id = ? AND s.is_private = 0 ORDER BY b.item_id LIMIT 1`, lib.baskets.reading)!.item_id;
  setPublicationNote(a, pa, publicationId, noted, "Worth it for the maps.");
  // An item of a source followed from now that nobody has touched arrives Ignored: it goes in the export as any Ignored item does, and stays so after the move.
  const leftOut = a.db.get<{ id: string; title: string }>(
    `SELECT i.id, i.title FROM items i JOIN item_state st ON st.item_id = i.id WHERE st.workflow = 'undecided' AND st.opened_at IS NULL AND st.progress = 0
       AND NOT EXISTS (SELECT 1 FROM basket_items b WHERE b.item_id = i.id) AND NOT EXISTS (SELECT 1 FROM annotations n WHERE n.item_id = i.id) ORDER BY i.seq LIMIT 1`)!;
  a.db.run("UPDATE item_state SET is_new = 0, workflow = 'ignored' WHERE item_id = ?", leftOut.id);
  const { doc } = await exportDoc(a, pa);
  assert.deepEqual(doc.items.filter((i: { state: { workflow: string } }) => i.state.workflow === "ignored").map((i: { title: string }) => i.title), [leftOut.title]);
  assert.ok(doc.items.every((i: Record<string, unknown>) => !("backlog" in i)), "the export has no mark besides the workflow state");

  const before = usedBytes(b, pb.accountId);
  const preview = stageImport(b, pb, doc);
  assert.equal(preview.fits, true);
  assert.equal(preview.counts.items, 4);
  assert.equal(preview.counts.newItems, 4);
  assert.equal(preview.counts.keptItems, 3);
  assert.equal(preview.counts.sourcesToFollow, 1);
  assert.equal(preview.counts.sourcesToReconnect, 1);
  assert.ok(preview.omitted.length > 0);
  assert.equal(count(b, "items"), 0, "previewing writes nothing");

  const result = applyImport(b, pb, preview.token);
  assert.equal(result.created.items, 4);
  assert.equal(result.created.keptPins, 3);
  assert.equal(result.following, 1);
  assert.equal(result.reconnectRequired, 1);
  assert.equal(usedBytes(b, pb.accountId) - before, preview.requiredBytes, "the preview's size estimate is exactly what was admitted");
  assert.equal(reconcile(b, pb.accountId).difference, 0, "usage ledger agrees with the owned objects");


  // Counts match the original.
  for (const table of ["items", "item_versions", "baskets", "basket_items", "captures", "collections", "item_state"]) {
    assert.equal(count(b, table), count(a, table), `${table} count`);
  }
  // New identifiers, not the archive's.
  assert.equal(b.db.get("SELECT 1 FROM items WHERE id IN (?, ?)", lib.itemIds[0]!, lib.itemIds[1]!), undefined);

  // Kept versions are preserved: the pin points at the old text while the item shows the corrected one.
  const item = b.db.get<{ id: string; title: string }>("SELECT id, title FROM items WHERE title = 'Tidal flats (corrected)'")!;
  const pinned = b.db.get<{ title: string; content_html: string }>("SELECT v.title, v.content_html FROM basket_items bi JOIN item_versions v ON v.id = bi.version_id WHERE bi.item_id = ?", item.id)!;
  assert.equal(pinned.title, "Tidal flats and sediment");
  assert.ok(pinned.content_html.includes("transport"));
  assert.equal(b.db.get<{ text: string }>("SELECT text FROM captures WHERE item_id = ?", item.id)!.text, "Captured readable text about sediment.");
  assert.equal(listItems(b, pb, { scope: "all", filter: "all_with_ignored", q: "readable sediment" }).items[0]?.id, item.id, "captured text is searchable");

  assert.deepEqual(b.db.all<{ title: string }>("SELECT i.title FROM items i JOIN item_state st ON st.item_id = i.id WHERE st.workflow = 'ignored'").map((r) => r.title), [leftOut.title], "what was Ignored still is");
  // Workflow and progress came across; the private item has no address.
  const state = b.db.get<{ workflow: string; progress: number }>("SELECT workflow, progress FROM item_state WHERE item_id = ?", item.id)!;
  assert.deepEqual([state.workflow, state.progress], ["toread", 0.5]);
  const privateItem = b.db.get<{ url: string | null }>("SELECT url FROM items WHERE title = 'Private note'")!;
  assert.equal(privateItem.url, null);

  // Sources: the public one is followed through the normal job; the private one waits for the owner.
  const subs = b.db.all<{ payload: string }>("SELECT payload FROM jobs WHERE kind = 'engine.subscribe'");
  assert.equal(subs.length, 1);
  assert.equal(JSON.parse(subs[0]!.payload).feedUrl, "https://example.org/feed/1.xml");
  assert.equal(JSON.parse(subs[0]!.payload).engineUserId, pb.engineUserId);
  const privSource = b.db.get<{ id: string; feed_url: string | null; paused: number; health: string; health_text: string; is_private: number }>("SELECT * FROM sources WHERE title = 'Secret Garden'")!;
  assert.deepEqual([privSource.feed_url, privSource.paused, privSource.health, privSource.is_private], [null, 1, "reconnect", 1]);
  assert.equal(privSource.health_text, portability.reconnectNote);
  const pubSource = b.db.get<{ health: string; engine_stream_id: string | null }>("SELECT health, engine_stream_id FROM sources WHERE title = 'Sediment Letters'")!;
  assert.deepEqual([pubSource.health, pubSource.engine_stream_id], ["pending", null]);

  // Filter collections point at the new identifiers.
  const readingB = b.db.get<{ id: string }>("SELECT id FROM baskets WHERE name = 'Reading'")!.id;
  const publicB = b.db.get<{ id: string }>("SELECT id FROM sources WHERE title = 'Sediment Letters'")!.id;
  assert.deepEqual(JSON.parse(b.db.get<{ query: string }>("SELECT query FROM collections WHERE name = 'Reading filter'")!.query), { all: [{ field: "basket", value: [readingB] }, { field: "source", value: [publicB] }] });
  assert.equal(b.db.all("SELECT 1 FROM collection_sources cs JOIN collections c ON c.id = cs.collection_id WHERE c.name = 'Letters'").length, 1);
  assert.deepEqual(b.db.all<{ name: string; view: string }>("SELECT name, view FROM baskets ORDER BY name").map((r) => [r.name, r.view]), [["Later", "list"], ["Reading", "timeline"]], "each basket's view travels");

  // Publication settings come back as a draft, on the matching basket, with a fresh address; nothing is published.
  const publicationB = b.db.get<{ status: string; slug: string; listed: number; target_id: string; curator_name: string; description: string; layout: string; custom_css: string }>("SELECT * FROM publications")!;
  assert.equal(publicationB.status, "draft");
  assert.equal(publicationB.target_id, readingB);
  assert.deepEqual([publicationB.curator_name, publicationB.description, publicationB.listed, publicationB.layout, publicationB.custom_css], ["Sam Q.", "good ones", 1, "cards", "h1{color:teal}"],
    "the settings travel, and are shown again in the review before publishing");
  assert.notEqual(publicationB.slug, a.db.get<{ slug: string }>("SELECT slug FROM publications")!.slug);
  assert.equal(b.db.get<{ note: string }>("SELECT note FROM publication_notes")!.note, "Worth it for the maps.", "public notes travel");

  // The staged file is gone after a successful import.
  assert.equal(count(b, "import_stages"), 0);
  assert.deepEqual(existsSync(path.join(b.config.dataDir, "staging")) ? readdirSync(path.join(b.config.dataDir, "staging")) : [], []);

  // Importing the same file again adds nothing.
  const again = stageImport(b, pb, doc);
  assert.equal(again.counts.newItems, 0);
  assert.equal(again.counts.existingItems, 4);
  assert.equal(again.requiredBytes, 0);
  const usedAfterFirst = usedBytes(b, pb.accountId);
  const second = applyImport(b, pb, again.token);
  assert.equal(second.created.items, 0);
  assert.equal(second.created.keptPins, 0);
  assert.equal(second.created.sources, 0);
  assert.equal(second.created.baskets, 0);
  assert.equal(second.following, 0);
  assert.equal(usedBytes(b, pb.accountId), usedAfterFirst);
  assert.equal(count(b, "items"), 4);
  assert.equal(count(b, "sources"), 2);
  assert.equal(count(b, "baskets"), 2);
  assert.equal(count(b, "basket_items"), 3);
  assert.equal(count(b, "collections"), 2);
  assert.equal(count(b, "publications"), 1, "a basket that already has publication settings keeps them");
  assert.equal(b.db.all("SELECT 1 FROM jobs WHERE kind = 'engine.subscribe'").length, 1);
});

test("highlights and notes round-trip: removed ones stay out, text references follow the new ids, and a second import adds none", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  const lib = seedLibrary(a, pa);
  const at = "2026-10-30T09:00:00.000Z";
  const h = newId("ann");
  putAnnotation(a, pa, lib.pinnedOld.itemId, h, {
    kind: "highlight", quote: { exact: "readable text", prefix: "Captured ", suffix: " about" }, position: { start: 9, end: 22 },
    target: { kind: "capture", id: lib.captureId }, body: "My comment on the capture", updatedAt: at,
  });
  putAnnotation(a, pa, lib.itemIds[1], newId("ann"), { kind: "note", body: "A note about bioturbation", updatedAt: at });
  const gone = newId("ann");
  putAnnotation(a, pa, lib.itemIds[2], gone, { kind: "note", body: "removed later", updatedAt: at });
  deleteAnnotation(a, pa, lib.itemIds[2], gone, "2026-10-31T09:00:00.000Z");

  const { doc } = await exportDoc(a, pa);
  assert.equal(doc.annotations.length, 2, "removed annotations are not exported");
  assert.equal(doc.manifest.sections.annotations.count, 2);
  assert.ok(!JSON.stringify(doc).includes("removed later"));
  const exported = doc.annotations.find((x: { id: string }) => x.id === h);
  assert.deepEqual(exported.target, { kind: "capture", id: lib.captureId });

  const before = usedBytes(b, pb.accountId);
  const preview = stageImport(b, pb, doc);
  assert.equal(preview.counts.annotations, 2);
  const result = applyImport(b, pb, preview.token);
  assert.equal(result.created.annotations, 2);
  assert.equal(usedBytes(b, pb.accountId) - before, preview.requiredBytes, "the preview's size includes the annotations exactly");
  assert.equal(reconcile(b, pb.accountId).difference, 0);
  const rows = b.db.all<{ id: string; item_id: string; kind: string; body: string; quote_exact: string | null; quote_prefix: string | null; target_kind: string | null; target_id: string | null; created_at: string }>(
    "SELECT * FROM annotations ORDER BY kind");
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.id !== h), "new ids, not the archive's");
  const hl = rows.find((r) => r.kind === "highlight")!;
  const capB = b.db.get<{ id: string; item_id: string }>("SELECT id, item_id FROM captures WHERE status = 'done'")!;
  assert.deepEqual([hl.item_id, hl.target_kind, hl.target_id], [capB.item_id, "capture", capB.id], "the reference names the imported capture");
  assert.deepEqual([hl.quote_exact, hl.quote_prefix, hl.body, hl.created_at], ["readable text", "Captured ", "My comment on the capture", at]);
  assert.equal(listItems(b, pb, { scope: "all", filter: "all_with_ignored", q: "bioturbation" }).total, 1, "imported notes are searchable");

  // Times from the future in a file are capped at the import, so an imported annotation can't win every later edit.
  const { b: f, pb: pf, cleanup: cleanupF } = twoAccounts();
  t.after(cleanupF);
  const future = rebuild({ ...doc, annotations: doc.annotations.map((x: Record<string, unknown>) => ({ ...x, createdAt: "2099-01-01T00:00:00.000Z", updatedAt: "2099-01-02T00:00:00.000Z" })) });
  const importedAt = new Date().toISOString();
  applyImport(f, pf, stageImport(f, pf, future).token);
  for (const r of f.db.all<{ created_at: string; updated_at: string; received_at: string }>("SELECT created_at, updated_at, received_at FROM annotations")) {
    assert.ok(r.updated_at <= new Date().toISOString() && r.created_at <= r.updated_at, `${r.created_at} / ${r.updated_at}`);
    assert.ok(r.received_at >= importedAt);
  }

  const again = applyImport(b, pb, stageImport(b, pb, doc).token);
  assert.equal(again.created.annotations, 0, "the same file again adds no duplicates");
  assert.equal(count(b, "annotations"), 2);

  // An older file without the section still imports; an annotation on an item the file doesn't hold is skipped.
  const { b: c, pb: pc, cleanup: cleanupC } = twoAccounts();
  t.after(cleanupC);
  const old = rebuild({ ...doc, annotations: undefined });
  delete old.annotations;
  assert.equal(applyImport(c, pc, stageImport(c, pc, old).token).created.annotations, 0);
  const stray = rebuild({ ...doc, annotations: [{ ...doc.annotations[0], itemId: "itm_not_in_file" }] });
  const { b: d, pb: pd, cleanup: cleanupD } = twoAccounts();
  t.after(cleanupD);
  assert.equal(applyImport(d, pd, stageImport(d, pd, stray).token).created.annotations, 0);
});

test("import into an occupied PURSS reconciles by source and link, merges baskets, and keeps existing state", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  seedLibrary(a, pa);
  const { doc } = await exportDoc(a, pa);
  const firstUrl = a.db.get<{ url: string }>("SELECT url FROM items WHERE title = 'Second post'")!.url;

  // B already follows the same feed, already has "Second post" (under another title), a basket named "reading", and its own state.
  const src = makeSource(b, pb, "Sediment Letters", "feed/9");
  b.db.run("UPDATE sources SET feed_url = 'https://example.org/feed/1.xml' WHERE id = ?", src);
  applySyncBatch(b, pb.engineUserId, batch([entry("feed/9", { title: "Second post (their copy)", url: firstUrl, originalGuid: firstUrl })]));
  const existing = b.db.get<{ id: string }>("SELECT id FROM items")!;
  changeState(b, pb, existing.id, { workflow: "finished", expectedRevision: 0 });
  const mine = createBasket(b, pb, { name: "reading", captureMode: "metadata" }).id;
  const versionBefore = getItem(b, pb, existing.id).stateVersion;

  const preview = stageImport(b, pb, doc);
  assert.ok(preview.conflicts.includes(portability.itemsAlreadyHere(1)), preview.conflicts.join(" | "));
  assert.ok(preview.conflicts.includes(portability.basketExists("Reading")));
  assert.ok(preview.conflicts.includes(portability.sourcesAlreadyHere(1)));
  assert.equal(preview.counts.newItems, 3);
  const result = applyImport(b, pb, preview.token);

  assert.equal(count(b, "items"), 4, "no duplicate of the item that was already there");
  assert.equal(b.db.all("SELECT 1 FROM sources WHERE title = 'Sediment Letters'").length, 1, "the followed source is reused, not duplicated");
  assert.equal(b.db.all("SELECT 1 FROM jobs WHERE kind = 'engine.subscribe'").length, 0, "nothing new to follow");
  assert.equal(b.db.all("SELECT 1 FROM baskets").length, 2, "Reading merged into the existing basket");
  assert.equal(result.alreadyPresent.items, 1);
  // Their item got the kept pin (with the archived snapshot as its own version), and its state was left alone.
  const laterB = b.db.get<{ id: string }>("SELECT id FROM baskets WHERE name = 'Later'")!.id;
  const pin = b.db.get<{ version_id: string }>("SELECT version_id FROM basket_items WHERE item_id = ? AND basket_id = ?", existing.id, laterB)!;
  assert.equal(b.db.get<{ title: string }>("SELECT title FROM item_versions WHERE id = ?", pin.version_id)!.title, "Second post");
  assert.equal(b.db.get<{ workflow: string }>("SELECT workflow FROM item_state WHERE item_id = ?", existing.id)!.workflow, "finished");
  // Each pin it gained changed the copy caches hold (basketIds): the state version moved once per pin, the revision not at all.
  const pins = b.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM basket_items WHERE item_id = ?", existing.id)!.n;
  assert.ok(pins >= 1);
  assert.equal(getItem(b, pb, existing.id).stateVersion, versionBefore + pins);
  assert.equal(getItem(b, pb, existing.id).revision, 1);
  assert.equal(b.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM basket_items WHERE basket_id = ?", mine)!.n, 1);
  assert.equal(reconcile(b, pb.accountId).difference, 0);
});

test("two accounts on one installation: an export holds only its own account's items, and an import lands in the importing account's Saved links and baskets", async (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const ada = makeOwner(app);
  const ben = makeOwner(app, { admin: false });
  const noLookup = async () => null;
  const textOf = (doc: unknown) => JSON.stringify(doc);

  // Ada has a source with a post kept in "Reading", and a link kept by hand (which makes her Saved links) in "Later".
  makeSource(app, ada, "Alpha Letters", "feed/a");
  applySyncBatch(app, ada.engineUserId, batch([entry("feed/a", { title: "Alpha post" })]));
  const adaReading = createBasket(app, ada, { name: "Reading", captureMode: "metadata" }).id;
  const adaLater = createBasket(app, ada, { name: "Later", captureMode: "metadata" }).id;
  keepItem(app, ada, app.db.get<{ id: string }>("SELECT id FROM items WHERE title = 'Alpha post'")!.id, adaReading);
  await keepLink(app, ada, { url: "https://example.org/ada-link", basketId: adaLater, title: "Ada saved link" }, noLookup);
  // Ben has his own source and post, kept in a basket named as Ada's "Later" but for its case, and no Saved links yet.
  makeSource(app, ben, "Bravo Notes", "feed/b");
  applySyncBatch(app, ben.engineUserId, batch([entry("feed/b", { title: "Bravo post" })]));
  const benLater = createBasket(app, ben, { name: "later", captureMode: "metadata" }).id;
  keepItem(app, ben, app.db.get<{ id: string }>("SELECT id FROM items WHERE title = 'Bravo post'")!.id, benLater);

  // Each export holds its own account's items and nothing of the other's.
  const fromAda = (await exportDoc(app, ada)).doc;
  const fromBen = (await exportDoc(app, ben)).doc;
  assert.deepEqual(fromAda.items.map((i: { title: string }) => i.title), ["Alpha post", "Ada saved link"]);
  assert.deepEqual(fromBen.items.map((i: { title: string }) => i.title), ["Bravo post"]);
  assert.ok(!textOf(fromAda).includes("Bravo") && !textOf(fromAda).includes(ben.accountId), "Ada's export holds nothing of Ben's");
  assert.ok(!textOf(fromBen).includes("Alpha") && !textOf(fromBen).includes("Ada saved link"), "Ben's export holds nothing of Ada's");
  const named = (rows: { title?: string; name?: string }[]) => rows.map((r) => r.title ?? r.name).sort();
  assert.deepEqual([named(fromAda.sources), named(fromAda.baskets), fromAda.memberships.length], [["Alpha Letters", server.api.shared.keptLinks], ["Later", "Reading"], 2]);
  assert.deepEqual([named(fromBen.sources), named(fromBen.baskets), fromBen.memberships.length], [["Bravo Notes"], ["later"], 1]);

  // Ben imports Ada's file: it lands in Ben's account, in his own "later" basket and a Saved links of his own, and Ada's data is as it was.
  const adaManual = app.db.get<{ id: string }>("SELECT id FROM sources WHERE account_id = ? AND kind = 'manual'", ada.accountId)!.id;
  const result = applyImport(app, ben, stageImport(app, ben, fromAda).token);
  assert.equal(result.created.items, 2);
  const benManual = app.db.all<{ id: string }>("SELECT id FROM sources WHERE account_id = ? AND kind = 'manual'", ben.accountId);
  assert.equal(benManual.length, 1, "Ben has Saved links of his own now");
  assert.notEqual(benManual[0]!.id, adaManual);
  assert.deepEqual(app.db.all<{ title: string }>("SELECT title FROM items WHERE source_id = ?", benManual[0]!.id).map((r) => r.title), ["Ada saved link"]);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE source_id = ?", adaManual)!.n, 1, "Ada's Saved links gained nothing");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items i JOIN sources s ON s.id = i.source_id WHERE s.account_id <> i.account_id")!.n, 0, "no item sits in another account's source");

  const heldIn = (accountId: string) => app.db.all<{ name: string; title: string }>(
    "SELECT b.name AS name, i.title AS title FROM basket_items k JOIN baskets b ON b.id = k.basket_id JOIN items i ON i.id = k.item_id WHERE k.account_id = ? AND b.account_id = ? ORDER BY b.name, i.title", accountId, accountId).map((r) => `${r.name}: ${r.title}`);
  assert.deepEqual(heldIn(ben.accountId), ["Reading: Alpha post", "later: Ada saved link", "later: Bravo post"], "Ada's 'Later' joined Ben's 'later'; her 'Reading' became a basket of Ben's");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM baskets WHERE account_id = ?", ben.accountId)!.n, 2);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM basket_items WHERE basket_id = ?", benLater)!.n, 2);
  assert.deepEqual(heldIn(ada.accountId), ["Later: Ada saved link", "Reading: Alpha post"], "Ada's baskets hold what they held");
  const adaAfter = (await exportDoc(app, ada)).doc;
  for (const section of ["sources", "items", "baskets", "memberships"]) assert.deepEqual(adaAfter[section], fromAda[section], `Ada's ${section} are as they were`);

  // The same file again takes up the same Saved links and baskets of Ben's and adds nothing.
  const again = applyImport(app, ben, stageImport(app, ben, fromAda).token);
  assert.deepEqual([again.created.items, again.created.baskets], [0, 0]);
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sources WHERE account_id = ? AND kind = 'manual'", ben.accountId)!.n, 1);
});

test("an import that does not fit writes nothing and stays staged until there is room", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts(400);
  t.after(cleanup);
  seedLibrary(a, pa);
  const { doc } = await exportDoc(a, pa);
  const preview = stageImport(b, pb, doc);
  assert.equal(preview.fits, false);
  assert.ok(preview.requiredBytes > 400);
  const snapshot = () => ["items", "item_versions", "sources", "baskets", "basket_items", "captures", "stored_objects", "usage_events", "jobs", "collections"].map((t) => count(b, t));
  const before = snapshot();
  assert.throws(() => applyImport(b, pb, preview.token), (e: unknown) => e instanceof HttpError && e.status === 507);
  assert.deepEqual(snapshot(), before, "not a single row was written");
  assert.equal(b.db.get("SELECT paused_reason FROM storage_accounts")!.paused_reason, null, "the service leaves pause marking to the request boundary, like every other rejected growth");
  assert.equal(count(b, "import_stages"), 1, "still staged");
  b.db.run("UPDATE storage_accounts SET allowance_bytes = NULL");
  assert.equal(applyImport(b, pb, preview.token).created.items, 4);
});

test("space is checked again when the import is applied, not only at preview time", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  seedLibrary(a, pa);
  const preview = stageImport(b, pb, (await exportDoc(a, pa)).doc);
  assert.equal(preview.fits, true);
  b.db.run("UPDATE storage_accounts SET allowance_bytes = 100"); // the storage allowance shrank in between
  assert.throws(() => applyImport(b, pb, preview.token), (e: unknown) => e instanceof HttpError && e.status === 507);
  assert.equal(count(b, "items"), 0);
});

test("a hostile archive cannot smuggle scripts, credentials or private links into the PURSS", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  seedLibrary(a, pa);
  const doc = (await exportDoc(a, pa)).doc;
  const publicItem = doc.items.find((i: any) => i.title === "Second post");
  publicItem.versions[0].summaryHtml = `<p onclick="steal()">hi</p><script>alert(1)</script><a href="javascript:alert(2)">x</a>`;
  publicItem.imageUrl = "https://user:pass@evil.example/img.png";
  publicItem.url = "https://example.org/ok?access_token=LEAKEDTOKEN99";
  publicItem.enclosures = [{ url: "file:///etc/passwd", type: null, length: null }, { url: "https://example.org/a.mp3?sig=LEAKEDSIG123", type: "audio/mpeg", length: null }];
  const pubSource = doc.sources.find((s: any) => s.kind === "feed");
  doc.sources.push({ ...pubSource, id: "src_evil", title: "Disguised", feedUrl: "https://feeds.example/x?token=HIDDENSECRET99", isPrivate: false, reconnectRequired: false });
  doc.sources.push({ ...pubSource, id: "src_flagged", title: "Flagged private", feedUrl: "https://flagged.example/feed.xml", isPrivate: true });
  const forged = rebuild(doc);
  const preview = stageImport(b, pb, forged);
  assert.equal(preview.counts.sourcesToReconnect, 3, "the credential-shaped and the flagged source both need reconnecting");
  applyImport(b, pb, preview.token);

  const html = b.db.get<{ summary_html: string }>("SELECT v.summary_html FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.title = 'Second post'")!.summary_html;
  assert.ok(!/script|onclick|javascript:/i.test(html), html);
  const row = b.db.get<{ url: string | null; image_url: string | null; enclosures: string }>("SELECT url, image_url, enclosures FROM items WHERE title = 'Second post'")!;
  assert.equal(row.url, null);
  assert.equal(row.image_url, null);
  assert.equal(row.enclosures, "[]");
  const dump = JSON.stringify([
    b.db.all("SELECT * FROM sources"), b.db.all("SELECT payload FROM jobs"), b.db.all("SELECT url, image_url, enclosures FROM items"), b.db.all("SELECT url FROM item_versions"),
  ]);
  for (const secret of ["HIDDENSECRET99", "LEAKEDTOKEN99", "LEAKEDSIG123", "flagged.example", "evil.example", "passwd"]) assert.ok(!dump.includes(secret), `${secret} must not be stored`);
  assert.equal(b.db.all("SELECT 1 FROM sources WHERE health = 'reconnect'").length, 3);
});

test("a private source restored as 'Reconnect required' resumes only when the owner supplies the link again", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  seedLibrary(a, pa);
  applyImport(b, pb, stageImport(b, pb, (await exportDoc(a, pa)).doc).token);
  const priv = b.db.get<{ id: string }>("SELECT id FROM sources WHERE title = 'Secret Garden'")!.id;
  const pubSrc = b.db.get<{ id: string }>("SELECT id FROM sources WHERE title = 'Sediment Letters'")!.id;
  assert.throws(() => reconnectSource(b, pb, pubSrc, "x"), (e: unknown) => e instanceof HttpError && e.status === 409);
  assert.throws(() => reconnectSource(b, pb, priv, "no-such-token"), (e: unknown) => e instanceof HttpError && e.status === 400);

  const token = newId("dsc");
  holdCandidate(token, pb.accountId, { feedUrl: PRIVATE_FEED_URL, siteUrl: null, title: "x", kind: "feed", origin: "RSS feed", via: "Posts feed", cadence: null, samples: [], route: "feed-address", entry: "paste", summariesOnly: false, privateWarning: null });
  reconnectSource(b, pb, priv, token);
  const row = b.db.get<{ paused: number; health: string; feed_url: string | null }>("SELECT paused, health, feed_url FROM sources WHERE id = ?", priv)!;
  assert.deepEqual([row.paused, row.health, row.feed_url], [0, "pending", null], "the address stays outside the database");
  const job = b.db.all<{ payload: string }>("SELECT payload FROM jobs WHERE kind = 'engine.subscribe'").map((j) => JSON.parse(j.payload)).find((j) => j.sourceId === priv)!;
  assert.equal(job.feedUrl, `secret:source-urls/${priv}`);
  assert.ok(existsSync(path.join(b.config.secretsDir, "source-urls", priv)));
  assert.throws(() => reconnectSource(b, pb, priv, token), (e: unknown) => e instanceof HttpError && e.status === 409, "no longer needs reconnecting");
});

test("a staged import belongs to its PURSS and expires", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  seedLibrary(a, pa);
  const preview = stageImport(b, pb, (await exportDoc(a, pa)).doc);
  const stranger = makeOwner(b, { admin: false });
  assert.throws(() => applyImport(b, stranger, preview.token), (e: unknown) => e instanceof HttpError && e.code === "expired");
  b.db.run("UPDATE import_stages SET expires_at = '2000-01-01T00:00:00.000Z'");
  assert.throws(() => applyImport(b, pb, preview.token), (e: unknown) => e instanceof HttpError && e.code === "expired");
  assert.equal(count(b, "items"), 0);
  // A new preview clears the expired one.
  stageImport(b, pb, (await exportDoc(a, pa)).doc);
  assert.equal(count(b, "import_stages"), 1);
});

test("imported items are searchable in their folded form, like collected ones", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  makeSource(a, pa, "حبر", "feed/arabic");
  applySyncBatch(a, (pa as Owner).engineUserId, batch([entry("feed/arabic", { title: "الكِتَابُ الجديد في عمّان", url: "https://example.org/kitab" })]));
  const { doc } = await exportDoc(a, pa);
  applyImport(b, pb, stageImport(b, pb, doc).token);
  const found = listItems(b, pb, { scope: "all", q: "كتاب" }).items.map((i) => i.title);
  assert.deepEqual(found, ["الكِتَابُ الجديد في عمّان"], "typed without vowel marks or the article, the imported title is found");
});

test("Remind me days round-trip with their notes; days gone by, items not kept and days already set are left alone", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  const lib = seedLibrary(a, pa);
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  setItemReminder(a, pa, lib.keptIds[0]!, { remindOn: day(5), note: "Book the train" });
  setItemReminder(a, pa, lib.keptIds[1]!, { remindOn: day(9), note: null });

  const { doc } = await exportDoc(a, pa);
  assert.deepEqual(doc.itemReminders.map((r: { remindOn: string; note: string | null }) => [r.remindOn, r.note]).sort(), [[day(5), "Book the train"], [day(9), null]].sort());
  assert.equal(doc.manifest.sections.itemReminders.count, 2);
  const none = await exportDoc(b, pb);
  assert.equal(none.doc.itemReminders, undefined, "a PURSS without reminders exports no section, as before");

  const preview = stageImport(b, pb, doc);
  assert.equal(preview.counts.itemReminders, 2);
  assert.equal(applyImport(b, pb, preview.token).created.reminders, 2);
  const titleOf = (app: App, id: string) => app.db.get<{ title: string }>("SELECT title FROM items WHERE id = ?", id)!.title;
  const landed = b.db.all<{ item_id: string; remind_on: string; note: string | null }>("SELECT item_id, remind_on, note FROM item_reminders ORDER BY remind_on");
  assert.deepEqual(landed.map((r) => [titleOf(b, r.item_id), r.remind_on, r.note]), [[titleOf(a, lib.keptIds[0]!), day(5), "Book the train"], [titleOf(a, lib.keptIds[1]!), day(9), null]]);
  assert.equal(b.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM item_reminders WHERE notified_at IS NOT NULL")!.n, 0, "they are still to be told");
  assert.equal(applyImport(b, pb, stageImport(b, pb, doc).token).created.reminders, 0, "the same file again adds none");

  // A day that has gone by, and a reminder on an item the file doesn't hold, are skipped.
  const { b: c, pb: pc, cleanup: cleanupC } = twoAccounts();
  t.after(cleanupC);
  const odd = rebuild({ ...doc, itemReminders: [{ itemId: doc.itemReminders[0].itemId, remindOn: day(-3), note: "too late" }, { itemId: "itm_not_in_file", remindOn: day(4), note: null }] });
  assert.equal(applyImport(c, pc, stageImport(c, pc, odd).token).created.reminders, 0);
  // A hostile file's bad day is refused as an invalid export.
  const bad = rebuild({ ...doc, itemReminders: [{ itemId: doc.itemReminders[0].itemId, remindOn: "next week", note: null }] });
  assert.throws(() => stageImport(c, pc, bad), (e: unknown) => e instanceof HttpError);
});

/** Two private sources of one title, each with a post that carries no address (as an archive writes one of a private source). */
function twoNewsletters(a: App, pa: Principal) {
  const first = makeSource(a, pa, "Newsletter", "feed/p1", { isPrivate: true });
  const second = makeSource(a, pa, "Newsletter", "feed/p2", { isPrivate: true });
  const bare = { url: null, originalGuid: null };
  applySyncBatch(a, (pa as Owner).engineUserId, batch([entry("feed/p1", { title: "From the first", ...bare }), entry("feed/p2", { title: "From the second", ...bare })]));
  return { first, second };
}
const sourceOf = (app: App, title: string) => app.db.all<{ source_id: string }>("SELECT source_id FROM items WHERE title = ? ORDER BY seq", title).map((r) => r.source_id);

type Worlds = ReturnType<typeof twoAccounts>;
const sameTitle: { name: string; rounds?: number; run: (w: Worlds, round: number) => Promise<void> }[] = [
  {
    name: "two sources that share a title stay two sources after an import, each with its own items, and the same file again adds nothing",
    async run({ a, b, pa, pb }) {
      twoNewsletters(a, pa);
      const { doc } = await exportDoc(a, pa);
      assert.equal(doc.sources.filter((s: { title: string }) => s.title === "Newsletter").length, 2, "the file holds both");

      const preview = stageImport(b, pb, doc);
      assert.equal(preview.counts.sourcesToReconnect, 2);
      const result = applyImport(b, pb, preview.token);
      assert.deepEqual([result.created.sources, result.reconnectRequired, result.created.items], [2, 2, 2]);
      assert.equal(count(b, "sources"), 2);
      assert.notEqual(sourceOf(b, "From the first")[0], sourceOf(b, "From the second")[0], "each item stays with its own source");

      // The same file again, into the PURSS it was imported into and into the one it came from, finds each source once and adds nothing.
      for (const [app, p] of [[b, pb], [a, pa]] as const) {
        const again = stageImport(app, p, doc);
        assert.deepEqual([again.counts.newItems, again.counts.existingItems, again.counts.existingSources], [0, 2, 2]);
        const second = applyImport(app, p, again.token);
        assert.deepEqual([second.created.sources, second.created.items], [0, 0]);
        assert.deepEqual([count(app, "sources"), count(app, "items")], [2, 2]);
      }
    },
  },
  {
    name: "a file with two sources of one title, imported where one of that title already is, adds only the other",
    async run({ a, b, pa, pb }) {
      twoNewsletters(a, pa);
      const { doc } = await exportDoc(a, pa);
      makeSource(b, pb, "newsletter", "feed/mine", { isPrivate: true });
      const result = applyImport(b, pb, stageImport(b, pb, doc).token);
      assert.deepEqual([result.created.sources, result.alreadyPresent.sources, count(b, "sources")], [1, 1, 2], "one is the source already there, one is new");
      assert.notEqual(sourceOf(b, "From the first")[0], sourceOf(b, "From the second")[0]);
    },
  },
  {
    name: "the same file again into the PURSS it came from takes each source by the id it has there, even when one was renamed since",
    async run({ a, pa }) {
      const { first, second } = twoNewsletters(a, pa);
      const { doc } = await exportDoc(a, pa);
      a.db.run("UPDATE sources SET title = 'Weekly' WHERE id = ?", first);
      const result = applyImport(a, pa, stageImport(a, pa, doc).token);
      assert.deepEqual([result.created.sources, result.created.items, result.alreadyPresent.sources], [0, 0, 2]);
      assert.deepEqual([sourceOf(a, "From the first"), sourceOf(a, "From the second")], [[first], [second]], "each post stays once, under its own source");
    },
  },
  {
    // Each round has an even chance of pairing them the other way round; their posts are found either way.
    name: "two sources of one title made in the same moment line up with the file again on every later import",
    rounds: 12,
    async run({ a, b, pa, pb }) {
      const { first, second } = twoNewsletters(a, pa);
      a.db.run("UPDATE sources SET created_at = '2026-01-01T00:00:00.000Z' WHERE id IN (?, ?)", first, second);
      const { doc } = await exportDoc(a, pa);
      applyImport(b, pb, stageImport(b, pb, doc).token);
      const again = applyImport(b, pb, stageImport(b, pb, doc).token);
      assert.deepEqual([again.created.sources, again.created.items, count(b, "items")], [0, 0, 2]);
    },
  },
  {
    name: "a file whose first import took up one source already here and made the other is imported again onto the same two",
    async run({ a, b, pa, pb }) {
      const { first, second } = twoNewsletters(a, pa);
      a.db.run("UPDATE sources SET created_at = '2025-01-01T00:00:00.000Z' WHERE id = ?", first);
      a.db.run("UPDATE sources SET created_at = '2025-01-02T00:00:00.000Z' WHERE id = ?", second);
      const { doc } = await exportDoc(a, pa);
      const here = makeSource(b, pb, "Newsletter", "feed/mine", { isPrivate: true });
      b.db.run("UPDATE sources SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", here);
      applyImport(b, pb, stageImport(b, pb, doc).token);
      const placed = [sourceOf(b, "From the first"), sourceOf(b, "From the second")];
      const again = applyImport(b, pb, stageImport(b, pb, doc).token);
      assert.deepEqual([again.created.sources, again.created.items], [0, 0]);
      assert.deepEqual([sourceOf(b, "From the first"), sourceOf(b, "From the second")], placed, "each post stays once, where the first import put it");
    },
  },
  {
    // However the two pair with the sources here, a post already here is found in either.
    name: "two sources of one title with the same posts, one with a post more, take nothing twice when imported again",
    rounds: 8,
    async run({ a, b, pa, pb }) {
      const first = makeSource(a, pa, "Newsletter", "feed/p1", { isPrivate: true });
      const second = makeSource(a, pa, "Newsletter", "feed/p2", { isPrivate: true });
      a.db.run("UPDATE sources SET created_at = '2026-01-01T00:00:00.000Z' WHERE id IN (?, ?)", first, second);
      const bare = (title: string, day: number) => ({ title, url: null, originalGuid: null, publishedAt: new Date(Date.UTC(2026, 0, day)).toISOString() });
      const shared = [1, 2, 3].flatMap((d) => [entry("feed/p1", bare(`Issue ${d}`, d)), entry("feed/p2", bare(`Issue ${d}`, d))]);
      applySyncBatch(a, (pa as Owner).engineUserId, batch([...shared, entry("feed/p2", bare("Extra", 9))]));
      const { doc } = await exportDoc(a, pa);
      applyImport(b, pb, stageImport(b, pb, doc).token);
      assert.equal(count(b, "items"), 7);
      const again = applyImport(b, pb, stageImport(b, pb, doc).token);
      assert.deepEqual([again.created.sources, again.created.items, count(b, "items")], [0, 0, 7]);
    },
  },
  {
    name: "a post with no title in a file is the post here stored without one",
    async run({ a, pa }) {
      const { first } = twoNewsletters(a, pa);
      const { doc } = await exportDoc(a, pa);
      const untitled = doc.items.find((i: { sourceId: string }) => i.sourceId === first);
      a.db.run("UPDATE items SET title = ? WHERE id = ?", NO_TITLE, untitled.id);
      untitled.title = "";
      const result = applyImport(a, pa, stageImport(a, pa, rebuild(doc)).token);
      assert.deepEqual([result.created.items, count(a, "items")], [0, 2]);
    },
  },
];

test("private sources that share a title are told apart by what they hold and where they came from, however often the file is imported", async () => {
  for (const c of sameTitle) {
    for (let round = 0; round < (c.rounds ?? 1); round++) {
      const worlds = twoAccounts();
      try { await c.run(worlds, round); } catch (e) { throw new Error(`${c.name} (round ${round}): ${(e as Error).message}`, { cause: e }); } finally { worlds.cleanup(); }
    }
  }
});

test("a kept copy that was cut short stays cut short when the PURSS has the same text without that word", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  const summary = `<p>${"The start of a very long essay. ".repeat(40)}</p>`;
  makeSource(a, pa, "Long reads", "feed/1");
  const essay = entry("feed/1", { title: "Very long essay", contentHtml: null, summaryHtml: summary, contentOmitted: true });
  applySyncBatch(a, (pa as Owner).engineUserId, batch([essay]));
  const itemId = a.db.get<{ id: string }>("SELECT id FROM items WHERE title = 'Very long essay'")!.id;
  keepItem(a, pa, itemId, createBasket(a, pa, { name: "Keep", captureMode: "metadata" }).id);
  applySyncBatch(a, (pa as Owner).engineUserId, batch([{ ...essay, title: "Very long essay (whole)", contentOmitted: undefined, summaryHtml: null, contentHtml: `<p>${"Now all of it. ".repeat(80)}</p>` }]));
  const { doc } = await exportDoc(a, pa);

  makeSource(b, pb, "Long reads", "feed/1");
  applySyncBatch(b, (pb as Owner).engineUserId, batch([{ ...essay, contentOmitted: undefined }]));
  const before = b.db.all<{ content_omitted: number }>("SELECT content_omitted FROM item_versions WHERE title = 'Very long essay'").map((r) => r.content_omitted);
  assert.deepEqual(before, [0], "the same text, not marked as cut");
  applyImport(b, pb, stageImport(b, pb, doc).token);
  const pinned = b.db.get<{ content_omitted: number }>("SELECT v.content_omitted FROM basket_items k JOIN item_versions v ON v.id = k.version_id WHERE k.account_id = ?", pb.accountId);
  assert.equal(pinned?.content_omitted, 1, "the kept copy is the cut one");
});

test("a version whose full text was too large still says so after an import, in the reader, in the downloads and as a kept copy", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  const c = makeTestApp();
  t.after(c.cleanup);
  const pc = makeOwner(c.app);
  const summary = `<p>${"The start of a very long essay. ".repeat(40)}</p>`; // longer than a teaser: only the notice says the text is cut
  makeSource(a, pa, "Long reads", "feed/1");
  const essay = entry("feed/1", { title: "Very long essay", contentHtml: null, summaryHtml: summary, contentOmitted: true });
  const whole = entry("feed/1", { title: "Whole one", contentHtml: `<p>${"All of it is here. ".repeat(60)}</p>` });
  applySyncBatch(a, (pa as Owner).engineUserId, batch([essay, whole]));
  const idOf = (app: App, title: string) => app.db.get<{ id: string }>("SELECT id FROM items WHERE title = ?", title)!.id;
  const keptIn = createBasket(a, pa, { name: "Keep", captureMode: "metadata" }).id;
  keepItem(a, pa, idOf(a, "Very long essay"), keptIn);
  // The feed then sends the whole text: the item moves on to a version without the notice and the kept one stays as it was kept.
  applySyncBatch(a, (pa as Owner).engineUserId, batch([{ ...essay, title: "Very long essay (whole)", contentOmitted: undefined, summaryHtml: null, contentHtml: `<p>${"Now all of it. ".repeat(80)}</p>` }]));
  const flags = (app: App) => app.db.all<{ title: string; content_omitted: number }>("SELECT v.title, v.content_omitted FROM item_versions v ORDER BY v.title").map((r) => [r.title, r.content_omitted]);
  assert.deepEqual(flags(a), [["Very long essay", 1], ["Very long essay (whole)", 0], ["Whole one", 0]]);

  const { doc } = await exportDoc(a, pa);
  const archived = doc.items.flatMap((i: { versions: { title: string; contentOmitted: boolean }[] }) => i.versions.map((v) => [v.title, v.contentOmitted]));
  assert.deepEqual(archived.sort((x: [string, boolean], y: [string, boolean]) => x[0].localeCompare(y[0])), [["Very long essay", true], ["Very long essay (whole)", false], ["Whole one", false]]);

  applyImport(b, pb, stageImport(b, pb, doc).token);
  assert.deepEqual(flags(b), flags(a), "every version keeps its flag");
  const kept = getItemDetail(b, pb, idOf(b, "Very long essay (whole)"));
  assert.equal(kept.changedSinceKept, true);
  assert.equal(kept.contentOmitted, true, "the kept copy is the one that was cut");
  assert.equal(kept.contentOmitted, getItemDetail(a, pa, idOf(a, "Very long essay (whole)")).contentOmitted);
  assert.equal(getItemDetail(b, pb, idOf(b, "Whole one")).contentOmitted, false);

  // Without the kept copy the item is the cut one: the reader and a download both go to the publisher's page.
  const lone = entry("feed/1", { title: "Cut and alone", contentHtml: null, summaryHtml: summary, contentOmitted: true });
  applySyncBatch(a, (pa as Owner).engineUserId, batch([lone]));
  applyImport(b, pb, stageImport(b, pb, (await exportDoc(a, pa)).doc).token);
  const detail = getItemDetail(b, pb, idOf(b, "Cut and alone"));
  assert.deepEqual([detail.contentOmitted, detail.summaryOnly], [true, false]);
  assert.equal(pageToDownload({ media: detail.media, url: detail.url, summaryOnly: detail.summaryOnly, contentOmitted: detail.contentOmitted }), lone.url);

  // An item the PURSS already has gets the kept copy as a version of its own, with its flag.
  makeSource(c.app, pc, "Long reads", "feed/1");
  applySyncBatch(c.app, (pc as Owner).engineUserId, batch([{ ...essay, title: "Very long essay (their copy)", contentOmitted: undefined, summaryHtml: null, contentHtml: `<p>${"Their own full text. ".repeat(80)}</p>` }]));
  applyImport(c.app, pc, stageImport(c.app, pc, doc).token);
  assert.deepEqual(flags(c.app).filter(([title]) => title === "Very long essay"), [["Very long essay", 1]]);
});

test("an archive written before versions said it was cut short imports every version as whole", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  makeSource(a, pa, "Long reads", "feed/1");
  applySyncBatch(a, (pa as Owner).engineUserId, batch([entry("feed/1", { title: "Very long essay", contentHtml: null, summaryHtml: "<p>The start.</p>", contentOmitted: true })]));
  const { doc } = await exportDoc(a, pa);
  const old = structuredClone(doc);
  for (const item of old.items) for (const v of item.versions) delete v.contentOmitted;
  assert.ok(parseArchive(rebuild(old)).items.every((i) => i.versions.every((v) => v.contentOmitted === false)));
  applyImport(b, pb, stageImport(b, pb, rebuild(old)).token);
  assert.deepEqual(b.db.all<{ content_omitted: number }>("SELECT content_omitted FROM item_versions").map((r) => r.content_omitted), [0]);
});

test("an archive that carries a preference this version does not have imports the others and leaves that one out", async (t) => {
  const { a, b, pa, pb, cleanup } = twoAccounts();
  t.after(cleanup);
  seedLibrary(a, pa);
  const { doc } = await exportDoc(a, pa);
  const old = rebuild({ ...doc, preferences: { ...doc.preferences, density: "compact", retiredSetting: [{ text: "one", until: null }] } });
  applyImport(b, pb, stageImport(b, pb, old).token);
  assert.equal(getPreferences(b, pb.accountId).density, "compact");
  assert.ok(!b.db.get<{ value: string }>("SELECT value FROM preferences WHERE account_id = ?", pb.accountId)!.value.includes("retiredSetting"));
});
