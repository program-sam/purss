// Acceptance journey for Send, against the real API serving the built web app and a local SMTP server (no FreshRSS, worker or
// network): a person sends an item, an Arabic item and a source to another account's address and an item to an address with no
// account (the emails are read from the mail server), the receiver finds the three cards pinned in the bell and keeps one, looks up a source
// from another and reports it, and blocks the sender from a card in Arabic, the link in an email shows its card at once (token out of the
// address and kept in the history entry for a reload, no referrer) signed out and signed in, an administrator reads the report, pauses and
// resumes the sender, and clears a hold. A basket's Share offers only Publish and Copy published link. Every screen's text is compared with
// the exact list of words it may show.
// Run: node tests/acceptance/send.ts (after npm run build). With PURSS_SHOTS=<directory> it also saves a screenshot of every screen
// (light, dark, phone width and the e-ink display), the accessible tree of the main parts, the text each screen shows and the emails' HTML there.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { REPORT_REASON_LABELS, SEND_NOTE_MAX } from "@purss/domain";
import { app as copy } from "@purss/translations/app";
import { server as serverCopy } from "@purss/translations/server";
import { claim, ensureClaimCode } from "../../apps/api/src/auth/accounts.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { createApp } from "../../apps/api/src/main.ts";
import { htmlOf, startSmtpSink, textOf } from "../../apps/api/src/mail/testing.ts";
import type { Received } from "../../apps/api/src/mail/testing.ts";
import { createBasket } from "../../apps/api/src/services/collections.ts";
import { keepItem } from "../../apps/api/src/services/state.ts";
import { setSendHold } from "../../apps/api/src/services/send-keys.ts";
import { applySyncBatch } from "../../apps/api/src/services/sync.ts";
import { publicationRow } from "../../apps/api/src/features-testing.ts";
import { library, person } from "../../apps/api/src/send-testing.ts";
import type { Person } from "../../apps/api/src/send-testing.ts";
import { TEST_PASSWORD, batch, entry, makeSource, testPassword } from "../../apps/api/src/testing.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const work = mkdtempSync(path.join(os.tmpdir(), "purss-send-"));
const dataDir = path.join(work, "data");
const SHOTS = process.env.PURSS_SHOTS ? path.resolve(process.env.PURSS_SHOTS) : null;
async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}
// A name that isn't local: an address that is sent has to be a public one (the server refuses localhost and private addresses).
// The browser is told where the name leads; this journey's own requests use the address itself.
const PORT = await freePort();
const HOST = "purss.example.org";
const origin = `http://${HOST}:${PORT}`;
const local = `http://127.0.0.1:${PORT}`;
const getJson = <T = any>(page: Page, apiPath: string): Promise<T> => page.evaluate(async (u) => (await fetch(u, { headers: { accept: "application/json" } })).json(), apiPath);
const step = (s: string) => console.log(`✓ ${s}`);

// The words the page and the emails show come from the translation files, so rewording one never breaks this journey.
const t = copy.send;
const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

const OPERATOR = "operator@example.test";
const ANN = "ann@example.test";
const BEN = "ben@example.test";
const CAROL = "carol@example.test";
const CLEO = "cleo@example.test";
const DAVE = "dave@example.test";
const OPAL = "opal@example.test";
const ERIN = "erin@example.test";
const ARABIC_TITLE = "مرحبا بالعالم: ملاحظات المد والجزر";
const ARABIC_NOTE = "هذه المقالة تستحق القراءة";
const ENGLISH_NOTE = "The second part is the one to read.";

let api: ChildProcess | null = null;
let stopping = false;
let apiLog = "";
function startApi(env: NodeJS.ProcessEnv): void {
  api = spawn(process.execPath, ["apps/api/src/main.ts"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  api.stdout!.on("data", (d) => { apiLog += d; });
  api.stderr!.on("data", (d) => { apiLog += d; });
  api.on("exit", (code) => { if (code && !stopping) console.error(`[api] exited ${code}\n${apiLog.slice(-2000)}`); });
}
async function stopApi(): Promise<void> {
  if (!api || api.exitCode !== null) return;
  api.kill("SIGTERM");
  await new Promise((r) => api!.once("exit", r));
}
async function waitFor(what: string, fn: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await Promise.resolve(fn()).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

type Seed = { ann: Person; ben: Person; cleo: Person; longSourceId: string; longTitle: string; longUrl: string; item: string; itemTitle: string; sourceId: string; sourceTitle: string; basketId: string; arabicItem: string; privateItem: string };
/** Two people with confirmed addresses, one of them with a library, a published basket (which Share offers to manage, not to send), a private source and an item in Arabic; an administrator. */
function prepare(env: NodeJS.ProcessEnv): Seed {
  const app = createApp(loadConfig(env as Record<string, string>));
  try {
    const code = ensureClaimCode(app);
    assert.ok(code, "a fresh installation has a setup code");
    claim(app, code, OPERATOR, "Operator", testPassword());
    const ann = person(app, { name: "Ann Archer", email: ANN });
    const ben = person(app, { name: "Ben Baker", email: BEN });
    const cleo = person(app, { name: "Cleo Cole", email: CLEO });
    // A second administrator, to sign in as in another tab while the first one has an administration dialog open.
    person(app, { name: "Opal Operator", email: OPAL, admin: true });
    const lib = library(app, ann, { title: "Sediment Letters", posts: 2 });
    app.db.run("UPDATE sources SET site_url = 'https://sediment.example.org/' WHERE id = ?", lib.sourceId);
    const secret = library(app, ann, { title: "Secret Garden", private: true, posts: 1 });
    // A source whose one post has a very long address: the longest the card carries.
    const longLib = library(app, ann, { title: "Long Address Review", posts: 1 });
    const longUrl = `https://example.org/${"long-path-segment/".repeat(100)}end`;
    app.db.run("UPDATE items SET url = ? WHERE id = ?", longUrl, longLib.itemIds[0]!);
    const longTitle = app.db.get<{ title: string }>("SELECT title FROM items WHERE id = ?", longLib.itemIds[0]!)!.title;
    // A source in Arabic, for text that reads right to left.
    const arabicSource = makeSource(app, ann, "مدونة المد والجزر", "feed/arabic");
    applySyncBatch(app, ann.engineUserId, batch([entry("feed/arabic", { title: ARABIC_TITLE, summaryHtml: "<p>ملخص قصير عن المقالة وعن الطمي على الشاطئ.</p>" })]));
    const arabicItem = app.db.get<{ id: string }>("SELECT id FROM items WHERE account_id = ? AND source_id = ?", ann.accountId, arabicSource)!.id;
    const basket = createBasket(app, ann, { name: "Reading list", captureMode: "metadata" });
    keepItem(app, ann, lib.itemIds[0]!, basket.id);
    publicationRow(app, ann, "basket", basket.id, "published", "Ann");
    createBasket(app, ben, { name: "Later", captureMode: "metadata" });
    const itemTitle = app.db.get<{ title: string }>("SELECT title FROM items WHERE id = ?", lib.itemIds[0]!)!.title;
    return { ann, ben, cleo, longSourceId: longLib.sourceId, longTitle, longUrl, item: lib.itemIds[0]!, itemTitle, sourceId: lib.sourceId, sourceTitle: "Sediment Letters", basketId: basket.id, arabicItem, privateItem: secret.itemIds[0]! };
  } finally {
    app.db.close();
  }
}

// ---------- screenshots and what assistive technology is given

async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const base = path.join(SHOTS, name);
  await page.waitForTimeout(450);
  const was = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: `${base}-light.png` });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.screenshot({ path: `${base}-dark.png` });
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${base}-phone.png` });
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await page.screenshot({ path: `${base}-phone-light.png` });
  await page.setViewportSize(size);
  await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, was);
  await page.waitForTimeout(150);
}

/** The e-ink display, which the app switches on per device: the same screen, drawn the way an e-reader gets it. */
async function einkShot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.evaluate(() => { document.documentElement.dataset.display = "eink"; document.documentElement.dataset.theme = "light"; });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, `${name}-eink.png`) });
  await page.evaluate(() => { delete document.documentElement.dataset.display; });
}

/** What assistive technology is given of an element: its accessible tree as text, kept with the screenshots. */
async function ariaOf(locator: ReturnType<Page["locator"]>, name: string): Promise<string> {
  const tree = await locator.ariaSnapshot();
  if (SHOTS) writeFileSync(path.join(SHOTS, `aria-${name}.txt`), `${tree}\n`);
  return tree;
}

/**
 * Every line of text a screen shows, and what its fields show inside them, kept with the screenshots; when the words it may show are given, the
 * two must be the same, so a hint or a sentence that slips in is a failure of this journey.
 */
async function visible(locator: Locator, name: string, expected?: string[]): Promise<string[]> {
  const read = await locator.evaluate((el) => {
    const hidden = [...el.querySelectorAll<HTMLElement>(".sr")];
    const spoken = hidden.map((h) => h.textContent?.trim() ?? "").filter(Boolean);
    // Text meant only for assistive technology is not shown: it is listed on its own, and the rest is what is on the screen.
    const was = hidden.map((h) => h.style.display);
    for (const h of hidden) h.style.display = "none";
    const shown = (el as HTMLElement).innerText;
    hidden.forEach((h, i) => { h.style.display = was[i]!; });
    return { shown, spoken, fields: [...el.querySelectorAll<HTMLInputElement>("input,textarea")].map((f) => f.placeholder).filter(Boolean) };
  });
  const lines = read.shown.split("\n").map((l) => l.trim()).filter(Boolean);
  const all = [...lines, ...read.fields.map((p) => `[placeholder] ${p}`)];
  if (SHOTS) writeFileSync(path.join(SHOTS, `text-${name}.txt`), `${all.join("\n")}\n${read.spoken.map((l) => `[screen reader only] ${l}`).join("\n")}${read.spoken.length ? "\n" : ""}`);
  if (expected) assert.deepEqual(all, expected, `${name}: the screen shows exactly its words`);
  return all;
}
/** The lines of a card (its kind, host, title, source and summary), which come from what was sent. */
const cardLines = async (scope: Locator): Promise<string[]> => (await scope.locator(".sc").first().innerText()).split("\n").map((l) => l.trim()).filter(Boolean);

// ---------- the page

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto(`${origin}/app/`);
  await page.waitForURL(/\/signin/);
  await page.getByRole("textbox", { name: copy.words.emailAddress }).fill(email);
  await page.getByLabel(copy.words.password, { exact: true }).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: copy.words.signIn, exact: true }).click();
  const firstVisit = page.getByRole("dialog", { name: copy.dialogs.firstVisitQuestion.title });
  const notNow = firstVisit.getByRole("button", { name: copy.words.notNow, exact: true });
  await notNow.waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
  if (await notNow.isVisible().catch(() => false)) {
    await notNow.click();
    await firstVisit.waitFor({ state: "hidden" });
  }
  await page.getByRole("button", { name: new RegExp(`${esc(copy.words.addSource)}`) }).first().waitFor();
}

const opened: Page[] = [];
async function newPerson(browser: Awaited<ReturnType<typeof chromium.launch>>, email: string, init?: () => void): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: "en-GB" });
  // The page isn't a secure context under this name, so it has no clipboard: this one keeps what is copied, and says nothing else.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as unknown as { copied: string }).copied = text; } } });
  });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  opened.push(page);
  await signIn(page, email);
  return { page, context };
}

/** An administrator's change asks for a recent sign-in once the first one is old enough; confirm with the password when it does. */
async function confirmIfAsked(page: Page): Promise<void> {
  const asked = page.getByRole("dialog", { name: copy.sharedFeatures.stepUp.dialogTitle });
  if (await asked.waitFor({ timeout: 1500 }).then(() => true, () => false)) {
    await asked.getByLabel(copy.sharedFeatures.stepUp.yourPassword).fill(TEST_PASSWORD);
    await asked.getByRole("button", { name: copy.sharedFeatures.stepUp.confirmWithPassword }).click();
    await asked.waitFor({ state: "hidden" });
  }
}

const dialogNamed = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
/** Open the row's … menu for an item and choose Share. */
async function shareItem(page: Page, sourceId: string, title: string): Promise<void> {
  await page.goto(`${origin}/app/s/${sourceId}`);
  const row = page.locator("main .irow").filter({ has: page.locator(".title", { hasText: title }) }).first();
  await row.waitFor();
  await row.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: t.share.menu, exact: true }).click();
  await dialogNamed(page, t.share.title).waitFor();
}
async function openSend(page: Page): Promise<void> {
  await dialogNamed(page, t.share.title).getByRole("button", { name: t.share.sendButton, exact: true }).click();
  await dialogNamed(page, t.dialog.title).waitFor();
}
/** Fill the Send dialog and press Send; returns once the dialog has closed and "Sent" shows. */
async function sendTo(page: Page, address: string, note: string | null, opts: { shot?: string } = {}): Promise<void> {
  const dialog = dialogNamed(page, t.dialog.title);
  await dialog.getByRole("combobox", { name: t.dialog.to, exact: true }).fill(address);
  if (note) await dialog.getByRole("textbox", { name: t.dialog.note, exact: true }).fill(note);
  if (opts.shot) { await shoot(page, opts.shot); await einkShot(page, opts.shot); }
  await dialog.getByRole("button", { name: t.dialog.send, exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText(t.dialog.sent, { exact: true }).first().waitFor();
}

/** Open, from the bell, the card of the English item, the Arabic item or the source. */
async function openCardOf(page: Page, which: "article" | "arabic" | "source"): Promise<void> {
  const bell = page.getByRole("dialog", { name: copy.words.notifications });
  if (!(await bell.isVisible().catch(() => false))) await page.getByRole("button", { name: /^Notifications/ }).click();
  await bell.waitFor();
  const entries = bell.locator(".notif-i");
  const n = await entries.count();
  for (let i = 0; i < n; i++) {
    await entries.nth(i).click();
    const card = dialogNamed(page, t.received.title);
    await card.waitFor();
    const kind = await card.locator(".sc-kind span").first().innerText();
    const title = await card.locator(".sc-title").innerText();
    const here = which === "source" ? kind === t.kinds.source : which === "arabic" ? title === ARABIC_TITLE : kind !== t.kinds.source && title !== ARABIC_TITLE;
    if (here) return;
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /^Notifications/ }).click();
    await bell.waitFor();
  }
  throw new Error(`no ${which} card in the bell`);
}

/** The fixes that came out of review each have a scenario of their own: one that fails is recorded and the rest still run, so one run says which of them hold. */
const failures: string[] = [];
async function scenario(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); step(name); } catch (err) {
    const message = err instanceof Error ? err.message.split("\n").slice(0, 3).join(" ") : String(err);
    failures.push(`${name}: ${message}`);
    console.error(`✗ ${name}\n  ${message}`);
  }
}

// ---------- the emails

const subject = (m: Received) => /^Subject: (.*)$/m.exec(m.data)?.[1];
async function mailFor(sink: { received: Received[] }, to: string, nth = 0): Promise<Received> {
  let found: Received | undefined;
  await waitFor(`mail ${nth + 1} to ${to}`, () => { found = sink.received.filter((m) => m.to.includes(`<${to}>`))[nth]; return !!found; }, 30_000);
  return found!;
}
const tokenOf = (m: Received): string => {
  const hit = new RegExp(`${esc(origin)}/app/sent#([A-Za-z0-9_-]{20,100})`).exec(textOf(m));
  assert.ok(hit, "the email has the link to /app/sent");
  return hit[1]!;
};

async function main(): Promise<void> {
  const sink = await startSmtpSink();
  const env: NodeJS.ProcessEnv = {
    ...process.env, PURSS_DATA_DIR: dataDir, PURSS_PORT: String(PORT), PURSS_INTERNAL_PORT: String(await freePort()), PURSS_PUBLIC_ORIGIN: origin,
    PURSS_WEB_DIST: process.env.PURSS_WEB_DIST ?? path.join(repo, "apps/web/dist"), PURSS_DISK_RESERVE_BYTES: "0",
    PURSS_SMTP_HOST: "127.0.0.1", PURSS_SMTP_PORT: String(sink.port), PURSS_SMTP_SECURITY: "none", PURSS_MAIL_FROM: "PURSS <purss@example.org>",
  };
  const seed = prepare(env);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  startApi(env);
  await waitFor("the API", async () => (await fetch(`${local}/api/session`)).ok, 30_000);
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] });
  try {
    // ---------- the sender
    const ann = await newPerson(browser, ANN);
    const posts: { requestId: string }[] = [];
    ann.page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/sends") posts.push(JSON.parse(r.postData() ?? "{}")); });

    await shareItem(ann.page, seed.sourceId, seed.itemTitle);
    const share = dialogNamed(ann.page, t.share.title);
    await share.getByRole("button", { name: t.share.sendButton, exact: true }).and(ann.page.locator(":enabled")).waitFor();
    assert.equal(await ann.page.evaluate(() => document.activeElement?.getAttribute("role")), "dialog", "the chooser itself has focus when it opens, so its title is read first");
    await visible(share, "share-item", [t.share.title, t.share.sendTitle, t.share.sendButton, t.share.copyTitle.original, t.share.copyButton]);
    assert.equal(await share.getByText(t.share.publishTitle, { exact: true }).count(), 0, "Publish is for baskets and collections only");
    assert.equal(await share.getByRole("button", { name: t.share.sendButton, exact: true }).getAttribute("aria-disabled"), null);
    await ariaOf(share, "share-dialog");
    await shoot(ann.page, "01-share-item");
    await einkShot(ann.page, "01-share-item");
    // Copy copies the original's address.
    await share.getByRole("button", { name: t.share.copyButton, exact: true }).click();
    await ann.page.getByText(t.share.copied, { exact: true }).first().waitFor();
    assert.match(await ann.page.evaluate(() => (window as unknown as { copied: string }).copied), /^https:\/\/example\.org\/post\/\d+$/, "Copy copies the original's address");
    step("Share on an item is Send and Copy original link, a title and one button each, and Copy copies the original address");

    await openSend(ann.page);
    const send = dialogNamed(ann.page, t.dialog.title);
    await send.getByRole("heading", { name: seed.itemTitle }).waitFor();
    assert.equal(await ann.page.evaluate(() => document.activeElement?.getAttribute("role")), "combobox", "the address box has focus when Send opens");
    await visible(send, "send-dialog", [t.dialog.title, ...(await cardLines(send)), t.dialog.to, t.dialog.note, t.dialog.seen, t.dialog.copyLink, t.dialog.send, `[placeholder] ${t.dialog.toPlaceholder}`, `[placeholder] ${t.dialog.notePlaceholder}`]);
    const dialogTree = await ariaOf(send, "send-dialog");
    assert.match(dialogTree, /combobox "To"/, "the address box is a combobox named To");
    assert.match(dialogTree, /textbox "Note"/);
    assert.equal(await send.getByRole("combobox").getAttribute("aria-haspopup"), "grid", "its popup is a grid");
    const sendButton = send.getByRole("button", { name: t.dialog.send, exact: true });
    assert.equal(await sendButton.isDisabled(), true, "Send waits for an address");
    await send.getByRole("combobox").fill("not an address");
    assert.equal(await sendButton.isDisabled(), true, "and for one that could be an address");
    await send.getByRole("combobox").fill("");
    // The counter is a bare number, and only in the last twenty characters.
    const noteBox = send.getByRole("textbox", { name: t.dialog.note, exact: true });
    await noteBox.fill("x".repeat(SEND_NOTE_MAX - 21));
    assert.equal(await send.locator(".sd-left").count(), 0, "no counter before the last twenty");
    await noteBox.fill("x".repeat(SEND_NOTE_MAX - 20));
    assert.equal(await send.locator(".sd-left").innerText(), "20");
    await noteBox.fill("x".repeat(SEND_NOTE_MAX - 5));
    assert.equal(await send.locator(".sd-left").innerText(), "5");
    await noteBox.fill("");
    // A note with a web address is refused by the server, and its answer is what the dialog says.
    await send.getByRole("combobox").fill(BEN);
    await noteBox.fill("Read https://example.org/x");
    await sendButton.click();
    await send.getByRole("alert").getByText(serverCopy.send.errors.noteHasAddress).waitFor();
    assert.equal(await send.isVisible(), true, "the dialog stays, with what was typed");
    await noteBox.fill("");
    await send.getByRole("combobox").fill("");
    const refused = posts.length;
    await sendTo(ann.page, BEN, ENGLISH_NOTE, { shot: "02-send-dialog" });
    assert.equal(posts.length - refused, 1);
    step("Send is To, Note and one line; the counter is a bare number in the last twenty; a note with an address gets the server's answer; Send emails an item and closes");

    // An item in Arabic, with a note in Arabic.
    await shareItem(ann.page, (await getJson(ann.page, `/api/items/${seed.arabicItem}`)).sourceId as string, ARABIC_TITLE);
    await openSend(ann.page);
    assert.equal(await dialogNamed(ann.page, t.dialog.title).locator(".sc-title").getAttribute("dir"), "auto", "a card's title reads in its own direction");
    await sendTo(ann.page, BEN, ARABIC_NOTE, { shot: "03-send-dialog-arabic" });
    step("an item and a note in Arabic are sent like any other");

    // A source, with a double tap on Send: one request.
    await ann.page.goto(`${origin}/app/s/${seed.sourceId}`);
    await ann.page.getByRole("button", { name: new RegExp(`^${esc(copy.pages.listing.manage)}`) }).first().click();
    await ann.page.getByRole("menuitem", { name: t.share.menu, exact: true }).click();
    await dialogNamed(ann.page, t.share.title).waitFor();
    await visible(dialogNamed(ann.page, t.share.title), "share-source", [t.share.title, t.share.sendTitle, t.share.sendButton, t.share.copyTitle.original, t.share.copyButton]);
    await shoot(ann.page, "04-share-source");
    await openSend(ann.page);
    const before = posts.length;
    await dialogNamed(ann.page, t.dialog.title).getByRole("combobox").fill(BEN);
    await dialogNamed(ann.page, t.dialog.title).getByRole("button", { name: t.dialog.send, exact: true }).dblclick();
    await dialogNamed(ann.page, t.dialog.title).waitFor({ state: "hidden" });
    assert.equal(posts.length - before, 1, "a double tap on Send is one request");
    step("Share is in a source's Manage menu; a double tap on Send sends once");

    // A published basket: Share offers Manage and Copy published link, and nothing to send.
    await ann.page.goto(`${origin}/app/b/${seed.basketId}`);
    await ann.page.getByRole("button", { name: t.share.menu, exact: true }).click();
    const basketShare = dialogNamed(ann.page, t.share.title);
    await basketShare.getByRole("button", { name: t.share.manageButton, exact: true }).waitFor();
    await visible(basketShare, "share-basket", [t.share.title, t.share.publishTitle, t.share.manageButton, t.share.copyTitle.published, t.share.copyButton]);
    assert.equal(await basketShare.getByRole("button", { name: t.share.sendButton, exact: true }).count(), 0, "a basket is not sent");
    await shoot(ann.page, "05-share-basket");
    await einkShot(ann.page, "05-share-basket");
    await basketShare.getByRole("button", { name: t.share.copyButton, exact: true }).click();
    await ann.page.getByText(t.share.copied, { exact: true }).first().waitFor();
    assert.ok((await ann.page.evaluate(() => (window as unknown as { copied: string }).copied)).startsWith(`${origin}/p/`), "Copy copies the published page's address");
    await ann.page.keyboard.press("Escape");
    step("a published basket's Share is Publish (Manage) and Copy published link, with no Send");

    // The address box: nothing on focus; matching addresses as rows with a Remove button; the keys; Shift+Delete removes.
    await shareItem(ann.page, seed.sourceId, seed.itemTitle);
    await openSend(ann.page);
    const sendsSoFar = posts.length;
    const box = dialogNamed(ann.page, t.dialog.title).getByRole("combobox");
    await box.focus();
    await ann.page.keyboard.press("ArrowDown");
    assert.equal(await ann.page.getByRole("grid").count(), 0, "no list on focus or on an arrow key with nothing typed, though addresses are remembered");
    await box.fill("be");
    const grid = ann.page.getByRole("grid", { name: t.combo.listLabel });
    await grid.waitFor();
    await visible(grid, "address-autofill", [BEN, t.combo.remove]);
    assert.equal(await box.getAttribute("aria-expanded"), "true");
    assert.equal(await box.getAttribute("aria-autocomplete"), "list");
    assert.equal(await box.getAttribute("aria-controls"), await grid.getAttribute("id"), "the combobox names its popup");
    assert.match(await ariaOf(grid, "address-suggestions"), /grid "Addresses you have sent to"[^]*gridcell "ben@example\.test"[^]*button "Remove ben@example\.test"/, "each suggestion is a row of its address and a real Remove button");
    await shoot(ann.page, "06-address-suggestions");
    await einkShot(ann.page, "06-address-suggestions");
    await ann.page.keyboard.press("Escape");
    await grid.waitFor({ state: "hidden" });
    await dialogNamed(ann.page, t.dialog.title).waitFor();
    step("nothing shows on focus; matches appear as rows (a grid popup) as one types; Esc closes them first, and the dialog stays");
    await ann.page.keyboard.press("ArrowDown");
    await grid.waitFor();
    const activeLabel = () => ann.page.evaluate(() => { const el = document.getElementById(document.activeElement?.getAttribute("aria-activedescendant") ?? ""); return el ? (el.getAttribute("aria-label") ?? el.textContent) : null; });
    assert.equal(await activeLabel(), BEN, "the arrow key opens the list again with the first address highlighted");
    assert.equal(await ann.page.evaluate(() => document.activeElement?.getAttribute("role")), "combobox", "focus stays in the field");
    await ann.page.keyboard.press("ArrowRight");
    assert.equal(await activeLabel(), t.combo.removeOne(BEN), "Right reaches the row's Remove button");
    await ann.page.keyboard.press("ArrowLeft");
    assert.equal(await activeLabel(), BEN);
    await ann.page.keyboard.press("Enter");
    assert.equal(await box.inputValue(), BEN, "Enter on the address chooses it and sends nothing");
    assert.equal(await dialogNamed(ann.page, t.dialog.title).isVisible(), true);
    assert.equal(posts.length, sendsSoFar, "Enter sent nothing");
    await box.fill("be");
    await grid.waitFor();
    await ann.page.keyboard.press("ArrowDown");
    await ann.page.keyboard.press("Shift+Delete");
    await grid.waitFor({ state: "hidden" });
    await ann.page.getByText(t.combo.removed(BEN), { exact: false }).first().waitFor({ state: "attached" });
    await waitFor("Ben to be removed", async () => !(((await getJson(ann.page, "/api/sends/people")).people as { address: string }[])).some((p) => p.address === BEN));
    // To an address with no account.
    await box.fill(CAROL);
    await dialogNamed(ann.page, t.dialog.title).getByRole("button", { name: t.dialog.send, exact: true }).click();
    await dialogNamed(ann.page, t.dialog.title).waitFor({ state: "hidden" });
    step("the address box works with the keys: arrows, Right to Remove, Enter chooses, Shift+Delete removes; an item goes to an address with no account");

    // A private source can't be sent, and says why.
    assert.equal((await getJson(ann.page, `/api/sends/targets/item/${seed.privateItem}`)).blocked, "private");
    // A published page isn't a kind of thing that is sent.
    assert.equal(await ann.page.evaluate(async (id) => (await fetch(`/api/sends/targets/publication/${id}`)).status, seed.basketId), 400);

    // Offline: nothing is kept to send later.
    await shareItem(ann.page, seed.sourceId, seed.itemTitle);
    await ann.context.setOffline(true);
    await ann.page.evaluate(() => window.dispatchEvent(new Event("offline")));
    const offlineSend = dialogNamed(ann.page, t.share.title).getByRole("button", { name: t.share.sendButton, exact: true });
    await offlineSend.and(ann.page.locator('[aria-disabled="true"]')).waitFor();
    assert.equal(await offlineSend.getAttribute("title"), t.share.why.offline, "why is the button's tooltip");
    assert.equal(await offlineSend.getAttribute("aria-description"), t.share.why.offline, "and its description");
    assert.equal(await dialogNamed(ann.page, t.share.title).getByText(t.share.why.offline).count(), 0, "and not a sentence in the chooser");
    await visible(dialogNamed(ann.page, t.share.title), "share-offline", [t.share.title, t.share.sendTitle, t.share.sendButton, t.share.copyTitle.original, t.share.copyButton]);
    await shoot(ann.page, "07-share-offline");
    await ann.context.setOffline(false);
    await ann.page.evaluate(() => window.dispatchEvent(new Event("online")));
    await offlineSend.and(ann.page.locator(":not([aria-disabled])")).waitFor();
    await ann.page.keyboard.press("Escape");
    step("offline, the Send button is unavailable and says why as its tooltip; online again it comes back");

    // ---------- the emails
    await waitFor("four emails", () => sink.received.length >= 4, 30_000);
    await mailFor(sink, BEN, 2);
    const toBen = sink.received.filter((m) => m.to.includes(`<${BEN}>`));
    // The one with the English note first: the order the lane sends in is its own business.
    toBen.sort((a, b) => Number(htmlOf(b).includes(ENGLISH_NOTE)) - Number(htmlOf(a).includes(ENGLISH_NOTE)));
    const toCarol = await mailFor(sink, CAROL);
    for (const m of [...toBen, toCarol]) assert.equal(subject(m), serverCopy.send.mail.subject, "the subject is fixed and holds no word of the sender's or the publisher's");
    assert.match(toBen[0]!.data, new RegExp(`Reply-To: .*${esc(ANN)}`), "replies go to the sender's confirmed address");
    assert.match(textOf(toBen[0]!), new RegExp(esc(`Ann Archer (${ANN})`)), "the sender's name and address are in the email");
    assert.match(htmlOf(toBen[0]!), new RegExp(esc(ENGLISH_NOTE)), "their note is in the email");
    assert.equal(sink.received.filter((m) => m.to.includes(`<${BEN}>`)).length, 3, "three sends to Ben");
    const toArabic = toBen.find((m) => htmlOf(m).includes(ARABIC_NOTE))!;
    assert.ok(toArabic, "the Arabic note is in its email");
    if (SHOTS) {
      writeFileSync(path.join(SHOTS, "email-item.html"), htmlOf(toBen[0]!));
      writeFileSync(path.join(SHOTS, "email-item.txt"), textOf(toBen[0]!));
      writeFileSync(path.join(SHOTS, "email-arabic.html"), htmlOf(toArabic));
      writeFileSync(path.join(SHOTS, "email-item-no-account.html"), htmlOf(toCarol));
      const mailPage = await browser.newPage({ viewport: { width: 700, height: 900 } });
      for (const [file, m] of [["email-item", toBen[0]!], ["email-arabic", toArabic], ["email-item-no-account", toCarol]] as const) {
        await mailPage.setContent(htmlOf(m));
        await mailPage.screenshot({ path: path.join(SHOTS, `${file}.png`), fullPage: true });
      }
      await mailPage.close();
    }
    // The footer is one line, and the email explains nothing about itself.
    const footer = `Sent with PURSS · ${serverCopy.send.mail.footer.stop} · ${serverCopy.send.mail.footer.report}`;
    for (const m of [...toBen, toCarol]) {
      const words = htmlOf(m).replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      assert.ok(words.endsWith(footer), `the email ends with "${footer}"`);
      assert.ok(textOf(m).replace(/\r\n/g, "\n").includes(`Sent with PURSS\n\n${serverCopy.send.mail.footer.stop}:\n${origin}/send/optout/`), "the text part has the same footer, its links on their own lines");
      for (const gone of ["Reply to this email", "chose to send you this", "mailing list", "didn't check it", "forward this email"]) assert.ok(!words.includes(gone) && !textOf(m).includes(gone), `no "${gone}"`);
      assert.deepEqual([...htmlOf(m).matchAll(/<a href="[^"]*\/send\/(optout|report)\/[^"]*"[^>]*>([^<]*)<\/a>/g)].map((x) => x[2]), [serverCopy.send.mail.footer.stop, serverCopy.send.mail.footer.report], "the last two are the links");
    }
    step("the emails: fixed subject, sender's name and address, Reply-To, note, one per send, and the footer \"Sent with PURSS · Stop these emails · Report\"");

    // ---------- the receiver
    const ben = await newPerson(browser, BEN);
    await ben.page.getByRole("button", { name: /^Notifications/ }).click();
    const bell = ben.page.getByRole("dialog", { name: copy.words.notifications });
    await bell.locator(".notif-list.pinned li").first().waitFor();
    assert.equal(await bell.locator(".notif-list.pinned li").count(), 3, "the three cards wait at the top of the bell");
    assert.equal(await bell.locator(".notif-list.pinned").getAttribute("aria-label"), copy.shell.notifications.sentWaiting, "the group is named for assistive technology");
    assert.equal(await bell.getByText(copy.shell.notifications.sentWaiting).count(), 0, "and has no heading of words");
    const waiting = await bell.locator(".notif-list.pinned li").allInnerTexts();
    for (const [type, body] of [["article", "Tidal flats part 1"], ["article", ARABIC_TITLE], ["source", seed.sourceTitle]] as const) {
      assert.ok(waiting.some((entry) => entry.includes(serverCopy.send.notification.title("Ann Archer", type)) && entry.includes(body)), `a card says "${serverCopy.send.notification.title("Ann Archer", type)}" and the full title ${body}`);
    }
    await shoot(ben.page, "08-bell-cards");
    await einkShot(ben.page, "08-bell-cards");
    // Mark all as seen never removes a card.
    await bell.getByRole("button", { name: copy.shell.notifications.markAllSeen }).click();
    await ben.page.waitForTimeout(400);
    assert.equal(await bell.locator(".notif-list.pinned li").count(), 3, "marking everything seen leaves the cards where they are");
    step("the bell pins the cards that wait; Mark all as seen never removes one");

    // The English item's card: Keep.
    await openCardOf(ben.page, "article");
    const card = dialogNamed(ben.page, t.received.title);
    await card.getByText("Ann Archer").waitFor();
    await card.getByText(ANN).waitFor();
    await card.getByText(ENGLISH_NOTE).waitFor();
    assert.equal(await card.getByText("Their note").count() + (await card.getByText(/^From$/).count()), 0, "the sender and the note speak for themselves: no label over them");
    await visible(card, "sent-card", [t.received.title, `Ann Archer ${ANN}`, ENGLISH_NOTE, ...(await cardLines(card)), copy.words.keep, copy.words.openOriginal, t.received.remove, t.received.block, t.received.report, copy.words.close]);
    const keep = card.getByRole("button", { name: copy.words.keep, exact: true });
    assert.equal(await ben.page.evaluate(() => document.activeElement?.id), "rc-first", "the main button has focus when the card opens");
    const cardTree = await ariaOf(card, "sent-card");
    assert.match(cardTree, /heading "Tidal flats part 1" \[level=3\]/, "the card's title is a heading");
    const open = card.getByRole("link", { name: new RegExp(`^${esc(copy.words.openOriginal)}`) });
    const kb = (await keep.boundingBox())!, ob = (await open.boundingBox())!;
    assert.ok(Math.abs(kb.width - ob.width) < 2 && Math.abs(kb.height - ob.height) < 2, "Keep and Open original are the same size");
    assert.equal(await open.getAttribute("target"), "_blank");
    assert.match((await open.getAttribute("rel")) ?? "", /noopener/);
    for (const name of [t.received.remove, t.received.block, t.received.report]) await card.getByRole("button", { name, exact: true }).waitFor();
    await shoot(ben.page, "09-card-item");
    await einkShot(ben.page, "09-card-item");
    // Keep, Open original, Remove, Block sender, Report: one Tab each.
    const order: string[] = [];
    for (let i = 0; i < 5; i++) { order.push(await ben.page.evaluate(() => (document.activeElement as HTMLElement).innerText.trim())); await ben.page.keyboard.press("Tab"); }
    assert.deepEqual(order, [copy.words.keep, copy.words.openOriginal, t.received.remove, t.received.block, t.received.report], "Tab goes through the card's actions in reading order");
    await keep.click();
    await shoot(ben.page, "10-card-keep");
    await card.getByLabel(t.received.keepIn).selectOption({ label: "Later" });
    await card.getByRole("button", { name: copy.words.keep, exact: true }).click();
    await card.waitFor({ state: "hidden" });
    await waitFor("the kept link in Later", async () => {
      const baskets = (await getJson(ben.page, "/api/bootstrap")).baskets as { id: string; name: string; itemCount: number }[];
      return baskets.find((b) => b.name === "Later")?.itemCount === 1;
    });
    step("Keep on a card asks for a basket and keeps the link there");

    // The source's card: Follow opens the ordinary lookup for its address, and a report.
    await openCardOf(ben.page, "source");
    await card.getByRole("button", { name: copy.words.follow, exact: true }).waitFor();
    await shoot(ben.page, "11-card-source");
    await card.getByRole("button", { name: copy.words.follow, exact: true }).click();
    const add = dialogNamed(ben.page, copy.words.addSource);
    await add.waitFor();
    assert.match(await add.getByRole("textbox").first().inputValue(), /^https:\/\/example\.org\/feed\/[a-z0-9]+\.xml$/, "the source's address is filled in");
    await ben.page.waitForTimeout(500);
    await shoot(ben.page, "12-card-follow-lookup");
    await ben.page.keyboard.press("Escape");
    await openCardOf(ben.page, "source");
    await card.getByRole("button", { name: t.received.report, exact: true }).click();
    assert.equal(await card.getByRole("radio").count(), 5, "five reasons");
    assert.equal(await card.getByText(REPORT_REASON_LABELS.copyright, { exact: true }).count(), 0, "copyright is not among them: what is sent is a link");
    const reasonLabel = REPORT_REASON_LABELS.spam;
    await card.getByRole("radio", { name: reasonLabel }).check({ force: true }).catch(async () => { await card.getByText(reasonLabel, { exact: true }).click(); });
    await card.getByLabel(t.received.reportForm.details).fill("This is not something I asked for.");
    await shoot(ben.page, "13-card-report");
    await card.getByRole("button", { name: t.received.reportForm.submit }).click();
    await ben.page.getByText(t.received.reportForm.done).first().waitFor();
    step("a source's card follows through the ordinary lookup; Report sends the card to the administrators");

    // The card in Arabic reads right to left, then block the sender from it.
    await openCardOf(ben.page, "arabic");
    assert.equal(await card.locator(".sc-title").evaluate((el) => getComputedStyle(el).direction), "rtl", "an Arabic title reads right to left");
    assert.equal(await card.locator(".rc-note-t").evaluate((el) => getComputedStyle(el).direction), "rtl", "so does an Arabic note");
    assert.equal(await card.locator(".rc-from").evaluate((el) => getComputedStyle(el).direction), "ltr", "the sender's name and address keep the page's direction");
    await shoot(ben.page, "14a-card-arabic");
    await einkShot(ben.page, "14a-card-arabic");
    await card.getByRole("button", { name: t.received.block, exact: true }).click();
    await shoot(ben.page, "14-card-block");
    await card.getByRole("button", { name: t.received.blockForm.confirm }).click();
    await ben.page.getByText(t.received.blockForm.done("Ann Archer")).first().waitFor();
    step("Block sender asks first, then stops cards from them");

    // Settings → Notifications and New → Send.
    await ben.page.goto(`${origin}/app/?dialog=settings`);
    const settings = dialogNamed(ben.page, copy.words.settings);
    await settings.waitFor();
    await settings.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
    const blocked = settings.getByRole("list", { name: t.settings.blocked });
    await blocked.getByText("Ann Archer").waitFor();
    await settings.getByText(t.settings.receive).scrollIntoViewIfNeeded();
    const sendPart = settings.locator("fieldset").filter({ hasText: t.settings.receive }).last();
    await visible(sendPart, "settings-send", [t.settings.title, t.settings.receive, t.settings.remember, t.settings.blocked, `Ann Archer ${ANN}`, t.settings.unblock]);
    await shoot(ben.page, "15-settings-send");
    const receive = settings.getByRole("checkbox", { name: t.settings.receive, exact: true });
    assert.equal(await receive.isChecked(), true);
    await settings.locator("label.chk", { hasText: t.settings.receive }).click();
    await waitFor("receiving off", async () => (await getJson(ben.page, "/api/preferences")).notifications.include.sent === false);
    await settings.locator("label.chk", { hasText: t.settings.receive }).click();
    await waitFor("receiving on", async () => (await getJson(ben.page, "/api/preferences")).notifications.include.sent === true);
    await blocked.getByRole("button", { name: t.settings.unblockOne("Ann Archer") }).click();
    await ben.page.getByText(t.settings.unblocked).first().waitFor();
    step("Settings: two switches, and blocked senders as rows with Unblock, with no sentence under any of them");

    // ---------- the link in an email
    const token = tokenOf(toBen[0]!);
    const visitor = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: "en-GB" });
    const page = await visitor.newPage();
    const requests: { url: string; method: string; referer: string | undefined; body: string | null }[] = [];
    page.on("request", (r) => requests.push({ url: r.url(), method: r.method(), referer: r.headers().referer, body: r.postData() }));
    await page.goto(`${origin}/app/sent#${token}`);
    // The card is there at once: nothing to press first.
    await page.getByText("Ann Archer").waitFor();
    assert.equal(new URL(page.url()).hash, "", "the token was taken out of the address");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "sp-h", "focus moves to the heading when the card is shown");
    assert.equal(requests.some((r) => r.url.includes(token)), false, "no request carries the token in its address");
    await ariaOf(page.locator("main"), "sent-page-shown");
    const preview = requests.find((r) => r.url.includes("/api/sends/preview"))!;
    assert.equal(preview.method, "POST");
    assert.ok(!preview.referer, "the preview request sends no referrer");
    assert.deepEqual(JSON.parse(preview.body!), { token }, "the token travels in the body");
    assert.equal(requests.filter((r) => r.url.includes("/api/sends/preview")).length, 1, "in one request");
    const storage = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
    assert.equal(storage.includes(token), false, "the token is stored in no storage and no cookie");
    assert.equal(await page.evaluate((x) => (history.state as Record<string, unknown> | null)?.purssSentToken === x, token), true, "it is kept in the history entry's state, for a reload of this tab");
    await page.getByRole("link", { name: new RegExp(`^${esc(t.page.openOriginal)}`) }).waitFor();
    await visible(page.locator("main"), "sent-page-signed-out", [t.page.brand, t.page.title, `Ann Archer ${ANN}`, ENGLISH_NOTE, ...(await cardLines(page.locator("main"))), t.page.openOriginal, t.page.signInToKeep, t.page.signInToFollowSource, t.page.signedOutHint]);
    assert.equal(await page.getByText("Anyone who has this link").count() + (await page.getByText("Sent by").count()) + (await page.getByText("Their note").count()), 0, "no sentence about forwarding, and no label over the sender or the note");
    await shoot(page, "16-sent-page");
    await einkShot(page, "16-sent-page");
    // A reload of the same tab shows the card again, with the address still holding nothing.
    await page.reload();
    await page.getByText("Ann Archer").waitFor();
    assert.equal(new URL(page.url()).hash, "");
    assert.equal(requests.filter((r) => r.url.includes("/api/sends/preview")).length, 2, "the reload asks again with the token it kept");
    assert.equal(requests.some((r) => r.url.includes(token)), false, "and no request carries the token in its address");
    assert.equal(await page.getByText(t.page.noLink).count(), 0);
    // With no token at all (a fresh tab on the bare address) it says to open the link in the email again.
    const bare = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: "en-GB" })).newPage();
    await bare.goto(`${origin}/app/sent`);
    await bare.getByText(t.page.noLink).waitFor();
    await visible(bare.locator("main"), "sent-page-no-link", [t.page.brand, t.page.title, t.page.noLink]);
    await shoot(bare, "18-sent-page-no-link");
    await bare.context().close();
    await page.goto(`${origin}/app/sent#${"B".repeat(43)}`);
    await page.getByText(t.page.expired).waitFor();
    await visible(page.locator("main"), "sent-page-expired", [t.page.brand, t.page.title, t.page.expired]);
    await shoot(page, "19-sent-page-expired");
    step("/app/sent: the card at once, token out of the address and kept in the history entry for a reload, one POST with no referrer, nothing stored; no token or a bad one says one sentence");

    // ---------- the administrator
    const admin = await newPerson(browser, OPERATOR);
    await admin.page.goto(`${origin}/app/admin`);
    await admin.page.getByRole("button", { name: copy.admin.adminPage.tabs.reports, exact: true }).click();
    const reportRow = admin.page.locator(".fx-row", { hasText: t.admin.reports.kind }).first();
    await reportRow.waitFor();
    await shoot(admin.page, "20-admin-reports");
    await reportRow.getByRole("button", { name: t.admin.reports.view }).click();
    const reportDialog = dialogNamed(admin.page, t.admin.reports.dialogTitle);
    await reportDialog.getByText("This is not something I asked for.").waitFor();
    await reportDialog.getByText(ANN).waitFor();
    await shoot(admin.page, "21-admin-report");
    await reportDialog.getByRole("button", { name: t.admin.reports.pauseSender }).click();
    const pause = dialogNamed(admin.page, t.admin.pause.title("Ann Archer"));
    await pause.getByLabel(t.admin.pause.reason).fill("Reported as spam");
    await shoot(admin.page, "22-admin-pause");
    await pause.getByRole("button", { name: t.admin.pause.confirm }).click();
    await confirmIfAsked(admin.page);
    await admin.page.getByText(t.admin.pause.done("Ann Archer")).first().waitFor();
    await admin.page.getByRole("button", { name: t.admin.tab, exact: true }).click();
    const row = admin.page.locator("tr", { hasText: "Ann Archer" });
    await row.getByText(t.admin.senders.paused("Reported as spam")).waitFor();
    assert.match(await row.innerText(), /\b4\b/, "the sender's counts: four sends");
    await shoot(admin.page, "23-admin-send");
    step("the administrator reads the report, pauses the sender with a reason and sees the counts");

    // A paused sender sees why, at Share.
    await shareItem(ann.page, seed.sourceId, seed.itemTitle);
    const pausedSend = dialogNamed(ann.page, t.share.title).getByRole("button", { name: t.share.sendButton, exact: true });
    await pausedSend.and(ann.page.locator('[aria-disabled="true"]')).waitFor();
    assert.equal(await pausedSend.getAttribute("title"), t.share.why.paused, "the reason is the button's tooltip");
    assert.equal(await dialogNamed(ann.page, t.share.title).getByText(t.share.why.paused).count(), 0, "and no sentence of the chooser");
    await shoot(ann.page, "24-share-paused");
    await ann.page.keyboard.press("Escape");
    await row.getByRole("button", { name: t.admin.senders.resumeOne("Ann Archer") }).click();
    await confirmIfAsked(admin.page);
    await admin.page.getByText(t.admin.senders.resumed("Ann Archer")).first().waitFor();
    await shareItem(ann.page, seed.sourceId, seed.itemTitle);
    await dialogNamed(ann.page, t.share.title).getByRole("button", { name: t.share.sendButton, exact: true }).and(ann.page.locator(":not([aria-disabled])")).waitFor();
    await ann.page.keyboard.press("Escape");
    step("a paused sender's Send button says why as its tooltip; resuming brings Send back");

    // ---------- a hold, and clearing it
    await stopApi();
    {
      const held = createApp(loadConfig(env as Record<string, string>));
      try { setSendHold(held, "restore"); } finally { held.db.close(); }
    }
    startApi(env);
    await waitFor("the API", async () => (await fetch(`${local}/api/session`)).ok, 30_000);
    await admin.page.goto(`${origin}/app/admin`);
    await admin.page.getByRole("button", { name: t.admin.tab, exact: true }).click();
    const holdGroup = admin.page.getByRole("group", { name: t.admin.hold.title });
    await holdGroup.waitFor();
    await holdGroup.getByText(t.admin.hold.warning).waitFor();
    assert.equal(await holdGroup.getByRole("button", { name: t.admin.hold.clear }).isDisabled(), true, "clearing needs the tick");
    await shoot(admin.page, "25-admin-hold");
    await holdGroup.getByRole("checkbox").check({ force: true }).catch(async () => { await holdGroup.locator("label.chk").click(); });
    await holdGroup.getByRole("button", { name: t.admin.hold.clear }).click();
    await confirmIfAsked(admin.page);
    await admin.page.getByText(new RegExp(`^${esc(t.admin.hold.cleared)}`)).first().waitFor();
    await holdGroup.waitFor({ state: "hidden" });
    step("a hold shows its warning, needs a tick, and clearing brings Send back");

    // ---------- what review found
    const token2 = tokenOf(toArabic);
    const quietContext = () => browser.newContext({ viewport: { width: 1280, height: 860 }, locale: "en-GB" });

    await scenario("F4: nothing of a card is put in an address: signed out the button leads to plain sign-in and says to open the link again, signed in it opens the ordinary dialog from memory, whatever the address's length", async () => {
      const out = await quietContext();
      const p = await out.newPage();
      await p.goto(`${origin}/app/sent#${token}`);
      const signInLink = p.getByRole("link", { name: t.page.signInToKeep });
      assert.equal(await signInLink.getAttribute("href"), "/app/signin", "the sign-in link carries nothing of the card");
      await p.getByText(t.page.signedOutHint).waitFor();
      const followSource = p.getByRole("link", { name: t.page.signInToFollowSource });
      assert.equal(await followSource.getAttribute("href"), "/app/signin", "signed out, an item's second action, following its source, is there too, through the same plain sign-in link");
      await p.getByRole("link", { name: new RegExp(`^${esc(t.page.openOriginal)}`) }).waitFor();
      await shoot(p, "17-sent-page-signed-out");
      await out.close();

      await ben.page.goto(`${origin}/app/sent#${token}`);
      await ben.page.getByRole("button", { name: t.page.keep, exact: true }).click();
      const keepDialog = dialogNamed(ben.page, copy.words.keepThisPage);
      await keepDialog.waitFor();
      await keepDialog.getByText(/https:\/\/example\.org\/post\/\d+/).waitFor();
      const here = new URL(ben.page.url());
      assert.deepEqual([here.pathname, here.search, here.hash], ["/app/", "", ""], "the address of the page holds nothing of the card");
      await ben.page.keyboard.press("Escape");

      // The longest address a card carries: the button is still there and still opens the dialog.
      await shareItem(ann.page, seed.longSourceId, seed.longTitle);
      await openSend(ann.page);
      await sendTo(ann.page, DAVE, null);
      const longToken = tokenOf(await mailFor(sink, DAVE));
      await ben.page.goto(`${origin}/app/sent#${longToken}`);
      await ben.page.getByRole("button", { name: t.page.keep, exact: true }).click();
      await dialogNamed(ben.page, copy.words.keepThisPage).getByText(seed.longUrl.slice(0, 60), { exact: false }).waitFor();
      await ben.page.keyboard.press("Escape");
    });

    await scenario("F1: another tab signing out or in as someone else closes the Send dialog and drops the previous account's Send data", async () => {
      const ctx = await quietContext();
      const tabA = await ctx.newPage();
      opened.push(tabA);
      await signIn(tabA, ANN);
      await shareItem(tabA, seed.sourceId, seed.itemTitle);
      await openSend(tabA);
      const dlg = dialogNamed(tabA, t.dialog.title);
      await dlg.getByRole("textbox", { name: t.dialog.note, exact: true }).fill("A note only Ann should see");
      await dlg.getByRole("combobox").fill("ca");
      await tabA.getByRole("grid", { name: t.combo.listLabel }).getByText(CAROL).waitFor();
      // Another tab of the same browser: sign out, then in as Ben.
      const tabB = await ctx.newPage();
      opened.push(tabB);
      await tabB.goto(`${origin}/app/`);
      await tabB.getByRole("button", { name: new RegExp(esc(copy.words.addSource)) }).first().waitFor();
      await tabB.evaluate(async () => {
        const session = await (await fetch("/api/session")).json();
        await fetch("/api/auth/logout", { method: "POST", headers: { "content-type": "application/json", "x-purss-csrf": session.csrf }, body: "{}" });
      });
      await signIn(tabB, BEN);
      await dlg.waitFor({ state: "hidden", timeout: 10_000 });
      assert.equal(await tabA.getByText(CAROL).count(), 0, "Ann's remembered address is not on this page any more");
      assert.equal(await tabA.getByText("A note only Ann should see").count(), 0, "nor is her note");
      await tabA.getByText("Ben Baker").first().waitFor({ timeout: 10_000 });
      await tabA.goto(`${origin}/app/?dialog=settings`);
      const settingsA = dialogNamed(tabA, copy.words.settings);
      await settingsA.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
      await settingsA.getByText(t.settings.receive).waitFor();
      assert.equal(await settingsA.getByText(CAROL).count(), 0, "Ben's Settings hold none of Ann's addresses");
      assert.equal(await settingsA.getByText(t.settings.addresses).count(), 0, "and no list of addresses at all: he has sent to none");
      await ctx.close();
    });

    await scenario("F1: the bell of the account that was signed in is never on the page of the tab that heard of the change, not while it is fetched again and not when that fails", async () => {
      const ctx = await quietContext();
      const tabA = await ctx.newPage();
      opened.push(tabA);
      await signIn(tabA, BEN);
      await tabA.getByRole("button", { name: /^Notifications/ }).click();
      const marker = serverCopy.send.notification.title("Ann Archer", "article");
      await tabA.getByRole("dialog", { name: copy.words.notifications }).getByText(marker).first().waitFor();
      // From here on, any time the marker is on the page is recorded; the bell can't be fetched again for the new account.
      await tabA.evaluate((text) => {
        const log: number[] = [];
        (window as unknown as { __leak: number[] }).__leak = log;
        new MutationObserver(() => { if (document.body.innerText.includes(text)) log.push(Date.now()); }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      }, marker);
      await ctx.route("**/api/notifications", (route) => route.abort());
      const tabB = await ctx.newPage();
      opened.push(tabB);
      await tabB.goto(`${origin}/app/`);
      await tabB.getByRole("button", { name: new RegExp(esc(copy.words.addSource)) }).first().waitFor();
      await tabB.evaluate(async () => {
        const session = await (await fetch("/api/session")).json();
        await fetch("/api/auth/logout", { method: "POST", headers: { "content-type": "application/json", "x-purss-csrf": session.csrf }, body: "{}" });
      });
      await signIn(tabB, ANN);
      await tabA.getByText("Ann Archer").first().waitFor({ timeout: 10_000 });
      await tabA.getByRole("button", { name: /^Notifications/ }).click();
      await tabA.getByRole("dialog", { name: copy.words.notifications }).waitFor();
      await tabA.waitForTimeout(800);
      assert.deepEqual(await tabA.evaluate(() => (window as unknown as { __leak: number[] }).__leak), [], "Ben's notification about a card was never on the page after the change, even though the bell could not be fetched");
      assert.equal(await tabA.getByText(marker).count(), 0);
      await ctx.close();
    });

    await scenario("F1: another account signing in in a second tab, with no sign-out in between, closes the administration's report dialog in the first, before the new session shows", async () => {
      const ctx = await quietContext();
      const tabA = await ctx.newPage();
      opened.push(tabA);
      await signIn(tabA, OPERATOR);
      await tabA.goto(`${origin}/app/admin`);
      await tabA.getByRole("button", { name: copy.admin.adminPage.tabs.reports, exact: true }).click();
      await tabA.getByRole("button", { name: copy.words.recent, exact: true }).click();
      await tabA.locator(".fx-row", { hasText: t.admin.reports.kind }).first().getByRole("button", { name: t.admin.reports.view }).click();
      const dialog = dialogNamed(tabA, t.admin.reports.dialogTitle);
      await dialog.waitFor();
      // The report dialog is local state of the page, not an overlay, and the first tab never sees a signed-out state: the other tab signs in over the session.
      const tabB = await ctx.newPage();
      opened.push(tabB);
      await tabB.goto(`${origin}/app/`);
      await tabB.getByRole("button", { name: new RegExp(esc(copy.words.addSource)) }).first().waitFor();
      await tabB.evaluate(async (who) => {
        const session = await (await fetch("/api/session")).json();
        const answer = await fetch("/api/auth/password", { method: "POST", headers: { "content-type": "application/json", "x-purss-csrf": session.csrf }, body: JSON.stringify({ email: who.email, password: who.password, sharedComputer: false }) });
        if (!answer.ok) throw new Error(`sign-in over the session answered ${answer.status}`);
      }, { email: OPAL, password: TEST_PASSWORD });
      await tabB.goto(`${origin}/app/`);
      await tabB.getByText("Opal Operator").first().waitFor();
      await dialog.waitFor({ state: "hidden", timeout: 10_000 });
      await tabA.getByText("Opal Operator").first().waitFor({ timeout: 10_000 });
      assert.equal(await dialogNamed(tabA, t.admin.reports.dialogTitle).count(), 0, "the first administrator's report is not on the second one's page");
      await ctx.close();
    });

    await scenario("F2: no code but the scrubbing runs while the address still has its fragment, on a cold load and on a second link in the same tab (which shows its own card)", async () => {
      const ctx = await quietContext();
      await ctx.addInitScript(() => {
        const log = { registered: [] as { type: string; capture: boolean; hash: string }[], fired: [] as { type: string; capture: boolean; hash: string }[] };
        (window as unknown as { __spy: typeof log }).__spy = log;
        const original = EventTarget.prototype.addEventListener;
        EventTarget.prototype.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
          const capture = typeof options === "boolean" ? options : !!options?.capture;
          log.registered.push({ type, capture, hash: location.hash });
          if ((type === "popstate" || type === "hashchange") && typeof listener === "function") {
            const wrapped = function (this: unknown, ...args: unknown[]) { log.fired.push({ type, capture, hash: location.hash }); return (listener as (...a: unknown[]) => unknown).apply(this, args); };
            return original.call(this, type, wrapped as EventListener, options);
          }
          return original.call(this, type, listener, options);
        };
      });
      const p = await ctx.newPage();
      await p.goto(`${origin}/app/sent#${token}`);
      await p.getByText("Ann Archer").waitFor();
      const spy = () => p.evaluate(() => (window as unknown as { __spy: { registered: { type: string; capture: boolean; hash: string }[]; fired: { type: string; capture: boolean; hash: string }[] } }).__spy);
      const registeredEarly = (await spy()).registered.filter((r) => r.hash !== "" && !(r.capture && (r.type === "popstate" || r.type === "hashchange")));
      assert.deepEqual(registeredEarly, [], "on a cold load nothing else registered a listener while the address had its fragment");
      await p.evaluate(() => { (window as unknown as { __spy: { fired: unknown[] } }).__spy.fired.length = 0; });
      await p.evaluate((next) => { location.hash = `#${next}`; }, token2);
      await p.waitForFunction(() => (window as unknown as { __spy: { fired: unknown[] } }).__spy.fired.length > 0);
      const fired = (await spy()).fired.filter((f) => !f.capture);
      assert.ok(fired.length > 0, "the router's own listeners ran");
      assert.deepEqual(fired.filter((f) => f.hash !== ""), [], "and none of them saw the fragment of the second link");
      assert.equal(new URL(p.url()).hash, "");
      await p.getByText(ARABIC_NOTE).waitFor();
      await ctx.close();
    });

    await scenario("F5: each matching address has a Remove button of its own, by pointer or by key, and what is said is what the server answered", async () => {
      await shareItem(ann.page, seed.sourceId, seed.itemTitle);
      await openSend(ann.page);
      const dlg = dialogNamed(ann.page, t.dialog.title);
      const field = dlg.getByRole("combobox");
      await field.fill("ca");
      const rows = ann.page.getByRole("grid", { name: t.combo.listLabel });
      const removeCarol = rows.getByRole("button", { name: t.combo.removeOne(CAROL) });
      await removeCarol.waitFor();
      assert.equal(await removeCarol.innerText(), t.combo.remove, "the button is a small ×");
      await shoot(ann.page, "26-address-remove");
      const people = "**/api/sends/people/*";
      await ann.page.route(people, (route) => (route.request().method() === "DELETE"
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "boom", message: "Couldn't forget that just now." } }) } as never)
        : route.continue()));
      await removeCarol.click();
      await dlg.getByRole("alert").getByText("Couldn't forget that just now.").waitFor();
      assert.equal(await dlg.locator('[role="status"]', { hasText: t.combo.removed(CAROL) }).count(), 0, "a failure is not announced as removed");
      assert.equal(await field.inputValue(), "ca", "the click did not choose the address");
      assert.equal(await ann.page.evaluate(() => document.activeElement?.getAttribute("role")), "combobox", "focus stayed in the field");
      assert.ok(await removeCarol.isVisible(), "the address is still listed");
      await ann.page.unroute(people);
      await ann.page.route(people, async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); });
      await ann.page.keyboard.press("ArrowDown");
      await ann.page.keyboard.press("ArrowRight");
      await ann.page.keyboard.press("Enter");
      await ann.page.waitForTimeout(300);
      assert.equal(await dlg.locator('[role="status"]', { hasText: t.combo.removed(CAROL) }).count(), 0, "nothing is said before the server has answered");
      await dlg.locator('[role="status"]', { hasText: t.combo.removed(CAROL) }).waitFor();
      await rows.waitFor({ state: "hidden" });
      await ann.page.unroute(people);
      await ann.page.keyboard.press("Escape");
    });

    await scenario("G1: Remove is announced when the DELETE answers, and only this account's remembered addresses are asked for again", async () => {
      await shareItem(ann.page, seed.sourceId, seed.itemTitle);
      await openSend(ann.page);
      await sendTo(ann.page, ERIN, null);
      await shareItem(ann.page, seed.sourceId, seed.itemTitle);
      await openSend(ann.page);
      const dlg = dialogNamed(ann.page, t.dialog.title);
      await dlg.getByRole("combobox").fill("er");
      const removeErin = ann.page.getByRole("grid", { name: t.combo.listLabel }).getByRole("button", { name: t.combo.removeOne(ERIN) });
      await removeErin.waitFor();
      const people = "**/api/sends/people";
      // The list of addresses is slow to come back: what is said about the DELETE must not wait for it.
      await ann.page.route(people, async (route) => { if (route.request().method() === "GET") await new Promise((r) => setTimeout(r, 3000)); await route.continue(); });
      const asked: string[] = [];
      const note = (r: { method(): string; url(): string }) => { const u = new URL(r.url()); if (r.method() === "GET" && u.pathname.startsWith("/api/sends/")) asked.push(u.pathname); };
      ann.page.on("request", note);
      await removeErin.click();
      await dlg.locator('[role="status"]', { hasText: t.combo.removed(ERIN) }).waitFor({ timeout: 1500 });
      await ann.page.waitForTimeout(3500);
      ann.page.off("request", note);
      assert.deepEqual([...new Set(asked)], ["/api/sends/people"], "afterwards only the remembered addresses are asked for again, not the status or what would be sent");
      await ann.page.unroute(people);
      await ann.page.keyboard.press("Escape");
    });

    await scenario("F7: a browser alert for something sent opens its card, as the bell does", async () => {
      const cleo = await newPerson(browser, CLEO, () => {
        class FakeNotification {
          static permission = "granted";
          static async requestPermission() { return "granted"; }
          onclick: (() => void) | null = null;
          title: string;
          options: unknown;
          constructor(title: string, options?: unknown) { this.title = title; this.options = options; ((window as unknown as { __alerts?: unknown[] }).__alerts ??= []).push(this); }
          close() { /* nothing to close */ }
        }
        Object.defineProperty(window, "Notification", { value: FakeNotification, configurable: true });
      });
      await cleo.page.evaluate(async () => {
        const session = await (await fetch("/api/session")).json();
        const prefs = await (await fetch("/api/preferences")).json();
        await fetch("/api/preferences", { method: "PATCH", headers: { "content-type": "application/json", "x-purss-csrf": session.csrf }, body: JSON.stringify({ notifications: { ...prefs.notifications, mode: "browser" } }) });
      });
      await cleo.page.reload();
      await cleo.page.getByRole("button", { name: /^Notifications/ }).waitFor();
      await shareItem(ann.page, seed.sourceId, seed.itemTitle);
      await openSend(ann.page);
      await sendTo(ann.page, CLEO, null);
      await cleo.page.waitForFunction(() => ((window as unknown as { __alerts?: unknown[] }).__alerts ?? []).length > 0, undefined, { timeout: 20_000 });
      const alerts = () => cleo.page.evaluate(() => (window as unknown as { __alerts: { title: string; options?: { body?: string } }[] }).__alerts.map((a) => [a.title, a.options?.body ?? null]));
      assert.deepEqual((await alerts())[0], [t.alert.anonymous, null], "with previews off the alert says only that something was sent: nothing of the sender or the thing");
      await cleo.page.evaluate(() => (window as unknown as { __alerts: { onclick: () => void }[] }).__alerts[0]!.onclick());
      const opened = dialogNamed(cleo.page, t.received.title);
      await opened.waitFor({ timeout: 5000 });
      await opened.getByText("Ann Archer").waitFor();
      await cleo.page.keyboard.press("Escape");
      // With previews on it is the bell's own words: who sent what, and the full title.
      await cleo.page.evaluate(async () => {
        const session = await (await fetch("/api/session")).json();
        const prefs = await (await fetch("/api/preferences")).json();
        await fetch("/api/preferences", { method: "PATCH", headers: { "content-type": "application/json", "x-purss-csrf": session.csrf }, body: JSON.stringify({ notifications: { ...prefs.notifications, previews: true } }) });
      });
      await cleo.page.reload();
      await cleo.page.getByRole("button", { name: /^Notifications/ }).waitFor();
      await shareItem(ann.page, seed.sourceId, seed.itemTitle);
      await openSend(ann.page);
      await sendTo(ann.page, CLEO, null);
      await cleo.page.waitForFunction(() => ((window as unknown as { __alerts?: unknown[] }).__alerts ?? []).length > 0, undefined, { timeout: 20_000 });
      assert.deepEqual((await alerts()).at(-1), [serverCopy.send.notification.title("Ann Archer", "article"), "Tidal flats part 1"], "with previews on: who sent what, and the full title");
      await cleo.context.close();
    });

    /**
     * Another tab of the same browser signs in as someone else (the sessions of people already signed in elsewhere in this journey, so no sign-in attempt is
     * spent), and asks who is signed in, which is what tells the first tab.
     */
    const cookiesOf = { ann: await ann.context.cookies(), ben: await ben.context.cookies() };
    const switchTo = async (ctx: BrowserContext, tabB: Page, who: keyof typeof cookiesOf): Promise<void> => {
      await ctx.clearCookies();
      await ctx.addCookies(cookiesOf[who]);
      await tabB.goto(`${origin}/app/`);
    };
    const inContextOf = async (who: keyof typeof cookiesOf): Promise<{ ctx: BrowserContext; tabA: Page; tabB: Page }> => {
      const ctx = await quietContext();
      await ctx.addCookies(cookiesOf[who]);
      const tabA = await ctx.newPage();
      const tabB = await ctx.newPage();
      opened.push(tabA, tabB);
      for (const tab of [tabA, tabB]) {
        await tab.goto(`${origin}/app/`);
        await tab.getByRole("button", { name: new RegExp(esc(copy.words.addSource)) }).first().waitFor();
      }
      return { ctx, tabA, tabB };
    };
    const postSend = (page: Page, address: string): Promise<number> => page.evaluate(async (a) => {
      const session = await (await fetch("/api/session")).json();
      const mine = await (await fetch(`/api/items?scope=all&filter=all_with_ignored&sort=newest`)).json() as { items: { id: string; title: string }[] };
      const item = mine.items.find((i) => i.title === "Tidal flats part 1")!;
      const id = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return (await fetch("/api/sends", { method: "POST", headers: { "content-type": "application/json", "x-purss-csrf": session.csrf }, body: JSON.stringify({ requestId: id, kind: "item", targetId: item.id, address: a, note: null }) })).status;
    }, address);
    const entryHolds = (page: Page) => page.evaluate(() => { const st = history.state as Record<string, unknown> | null; return !!st && ("purssSentToken" in st || "purssSentSession" in st); });

    await scenario("H1: another tab signing in as someone else takes the token and the card from the page a link opened, and a reload or Back does not bring them back", async () => {
      const problems: string[] = [];
      const previews: number[] = [];
      const count = (tab: Page) => tab.on("request", (r) => { if (r.url().includes("/api/sends/preview")) previews.push(Date.now()); });
      const { ctx, tabA, tabB } = await inContextOf("ben");
      count(tabA);
      const benId = (await getJson(tabA, "/api/session")).account.id as string;
      await tabA.goto(`${origin}/app/sent#${token}`);
      await tabA.getByText(ENGLISH_NOTE).waitFor();
      if ((await tabA.evaluate(() => (history.state as Record<string, unknown> | null)?.purssSentSession)) !== benId) problems.push("the entry doesn't name the session that saved it");
      // Keep goes on to Home, a new entry; the page's entry stays behind it, for Back.
      await tabA.getByRole("button", { name: t.page.keep, exact: true }).click();
      await dialogNamed(tabA, copy.words.keepThisPage).waitFor();
      const asked = previews.length;
      await switchTo(ctx, tabB, "ann");
      await dialogNamed(tabA, copy.words.keepThisPage).waitFor({ state: "hidden", timeout: 10_000 });
      await tabA.goBack();
      await tabA.getByText(t.page.noLink).waitFor({ timeout: 10_000 });
      assert.equal(await tabA.getByText(ENGLISH_NOTE).count(), 0, "Back to the entry Ben's session saved shows nothing of his card to Ann");
      assert.equal(previews.length, asked, "and the preview was not asked for again");
      assert.equal(await entryHolds(tabA), false, "the entry no longer holds the token");
      await tabA.reload();
      await tabA.getByText(t.page.noLink).waitFor();
      assert.equal(previews.length, asked, "a reload doesn't bring it back");
      await shoot(tabA, "28-sent-page-other-account");

      // The page open when the other tab switches: its card and token go, in memory and in the entry, and a reload shows nothing.
      await tabA.goto(`${origin}/app/sent#${token}`);
      await tabA.getByText(ENGLISH_NOTE).waitFor();
      const seen = previews.length;
      await switchTo(ctx, tabB, "ben");
      await tabA.getByText(ENGLISH_NOTE).waitFor({ state: "detached", timeout: 10_000 });
      await tabA.getByText(t.page.noLink).waitFor();
      assert.equal(await entryHolds(tabA), false, "the current entry holds neither the token nor its session");
      await tabA.reload();
      await tabA.getByText(t.page.noLink).waitFor();
      assert.equal(await tabA.getByText(ENGLISH_NOTE).count(), 0);
      assert.equal(previews.length, seen, "nothing is asked for again");
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("H2: a delayed Remove in Settings across another tab's sign-in says nothing and shows nothing of the old account, and the account's own toast is gone", async () => {
      const problems: string[] = [];
      const { ctx, tabA, tabB } = await inContextOf("ann");
      // An account-bound toast, with Undo.
      await tabA.goto(`${origin}/app/s/${seed.sourceId}`);
      await tabA.getByRole("button", { name: /^Ignore: Tidal flats part 2/ }).click({ force: true });
      await tabA.locator("#toasts .toast .undo").waitFor();
      await tabA.getByRole("button", { name: copy.words.settings, exact: true }).first().click();
      const dlg = dialogNamed(tabA, copy.words.settings);
      await dlg.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
      const list = dlg.getByRole("list", { name: t.settings.addresses });
      await list.getByText(DAVE).waitFor();
      // What is announced anywhere on the page is recorded from now on.
      await tabA.evaluate((needle) => {
        const heard: string[] = [];
        (window as unknown as { __heard: string[] }).__heard = heard;
        const read = () => [...document.querySelectorAll("#toasts, .sr[aria-live]")].map((e) => e.textContent ?? "").join(" | ");
        new MutationObserver(() => { const text = read(); if (text.includes(needle)) heard.push(text); }).observe(document.body, { subtree: true, childList: true, characterData: true });
      }, DAVE);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      // The server answers at once, as the first account; the page is given the answer only when the gate opens.
      await tabA.route("**/api/sends/people/*", async (route) => {
        if (route.request().method() !== "DELETE") { await route.continue(); return; }
        const answer = await route.fetch({ url: route.request().url().replace(origin, local) });
        await gate;
        await route.fulfill({ response: answer });
      });
      try {
        await list.getByRole("button", { name: t.combo.removeOne(DAVE) }).click();
        await switchTo(ctx, tabB, "ben");
        await dlg.waitFor({ state: "hidden", timeout: 10_000 });
        if ((await tabA.locator("#toasts .toast").count()) !== 0) problems.push("the old account's toast, with its Undo, is still shown after the change");
        const answered = tabA.waitForResponse((r) => r.request().method() === "DELETE" && r.url().includes("/api/sends/people/"));
        release();
        await answered;
        await tabA.waitForTimeout(1200);
        const heard = await tabA.evaluate(() => (window as unknown as { __heard: string[] }).__heard);
        if (heard.length) problems.push(`the removed address was announced or toasted on the new account's page: ${JSON.stringify(heard[0])}`);
      } finally { release(); await tabA.unroute("**/api/sends/people/*"); }
      assert.equal(((await getJson(ann.page, "/api/sends/people")).people as { address: string }[]).some((p) => p.address === DAVE), false, "the removal itself went through");
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("H2: the same for Remove in the Send dialog: a delayed answer across another tab's sign-in announces and toasts nothing on the new account's page", async () => {
      const problems: string[] = [];
      const { ctx, tabA, tabB } = await inContextOf("ann");
      await shareItem(tabA, seed.sourceId, seed.itemTitle);
      await openSend(tabA);
      const dlg = dialogNamed(tabA, t.dialog.title);
      await dlg.getByRole("combobox").fill("cle");
      const remove = tabA.getByRole("grid", { name: t.combo.listLabel }).getByRole("button", { name: t.combo.removeOne(CLEO) });
      await remove.waitFor();
      await tabA.evaluate((needle) => {
        const heard: string[] = [];
        (window as unknown as { __heard: string[] }).__heard = heard;
        const read = () => [...document.querySelectorAll("#toasts, .sr[aria-live]")].map((e) => e.textContent ?? "").join(" | ");
        new MutationObserver(() => { const text = read(); if (text.includes(needle)) heard.push(text); }).observe(document.body, { subtree: true, childList: true, characterData: true });
      }, CLEO);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await tabA.route("**/api/sends/people/*", async (route) => {
        if (route.request().method() !== "DELETE") { await route.continue(); return; }
        const answer = await route.fetch({ url: route.request().url().replace(origin, local) });
        await gate;
        await route.fulfill({ response: answer });
      });
      try {
        await remove.click();
        await switchTo(ctx, tabB, "ben");
        await dlg.waitFor({ state: "hidden", timeout: 10_000 });
        const answered = tabA.waitForResponse((r) => r.request().method() === "DELETE" && r.url().includes("/api/sends/people/"));
        release();
        await answered;
        await tabA.waitForTimeout(1200);
        const heard = await tabA.evaluate(() => (window as unknown as { __heard: string[] }).__heard);
        if (heard.length) problems.push(`announced or toasted on the new account's page: ${JSON.stringify(heard[0])}`);
        if ((await tabA.locator("#toasts .toast").count()) !== 0) problems.push("a toast is showing");
      } finally { release(); await tabA.unroute("**/api/sends/people/*"); }
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("H4: a removed address leaves the rows at once, in the dialog and in Settings, even when asking for the list again fails", async () => {
      for (const a of ["h4one@example.test", "h4two@example.test"]) assert.equal(await postSend(ann.page, a), 200);
      const lose = "**/api/sends/people";
      try {
        await shareItem(ann.page, seed.sourceId, seed.itemTitle);
        await openSend(ann.page);
        const dlg = dialogNamed(ann.page, t.dialog.title);
        await dlg.getByRole("combobox").fill("h4one");
        const rows = ann.page.getByRole("grid", { name: t.combo.listLabel });
        const remove = rows.getByRole("button", { name: t.combo.removeOne("h4one@example.test") });
        await remove.waitFor();
        await ann.page.route(lose, (route) => (route.request().method() === "GET" ? route.abort() : route.continue()));
        await remove.click();
        await rows.waitFor({ state: "hidden", timeout: 5000 });
        await ann.page.waitForTimeout(1500);
        assert.equal(await rows.count(), 0, "it stays gone though the list could not be fetched again");
        await ann.page.unroute(lose);
        await ann.page.keyboard.press("Escape");

        await ann.page.goto(`${origin}/app/?dialog=settings`);
        const settingsH4 = dialogNamed(ann.page, copy.words.settings);
        await settingsH4.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
        const listH4 = settingsH4.getByRole("list", { name: t.settings.addresses });
        await listH4.getByText("h4two@example.test").waitFor();
        await ann.page.route(lose, (route) => (route.request().method() === "GET" ? route.abort() : route.continue()));
        await listH4.getByRole("button", { name: t.combo.removeOne("h4two@example.test") }).click();
        await listH4.getByText("h4two@example.test").waitFor({ state: "hidden", timeout: 5000 });
        await ann.page.waitForTimeout(1500);
        assert.equal(await listH4.getByText("h4two@example.test").count(), 0, "and in Settings too");
      } finally { await ann.page.unroute(lose).catch(() => undefined); }
    });

    await scenario("H5: the highlighted address stays the same address when the list is fetched again without a row above it", async () => {
      for (const a of ["h5a@example.test", "h5b@example.test", "h5c@example.test"]) assert.equal(await postSend(ann.page, a), 200);
      const refetched = "**/api/sends/people";
      try {
        await shareItem(ann.page, seed.sourceId, seed.itemTitle);
        await openSend(ann.page);
        const dlg = dialogNamed(ann.page, t.dialog.title);
        const field = dlg.getByRole("combobox");
        await field.fill("h5");
        const rows = ann.page.getByRole("grid", { name: t.combo.listLabel });
        await rows.getByRole("row").nth(2).waitFor();
        const order = await rows.getByRole("gridcell").evaluateAll((cells) => cells.map((c) => (c as HTMLElement).innerText.trim()).filter((x) => x.includes("@")));
        assert.equal(order.length, 3);
        await ann.page.keyboard.press("ArrowDown");
        await ann.page.keyboard.press("ArrowDown");
        const active = () => ann.page.evaluate(() => { const el = document.getElementById(document.activeElement?.getAttribute("aria-activedescendant") ?? ""); return el ? el.textContent : null; });
        assert.equal(await active(), order[1], "the second row is highlighted");
        // The list is fetched again (as it is when the page is shown again after a while) and the first row is gone from it.
        await ann.page.route(refetched, async (route) => {
          if (route.request().method() !== "GET") { await route.continue(); return; }
          const answer = await route.fetch({ url: route.request().url().replace(origin, local) });
          const body = await answer.json() as { people: { address: string }[] };
          await route.fulfill({ response: answer, json: { ...body, people: body.people.filter((p) => p.address !== order[0]) } });
        });
        await ann.page.waitForTimeout(5500);
        await ann.page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await waitFor("the first row to go", async () => (await rows.getByRole("row").count()) === 2);
        assert.equal(await active(), order[1], "the highlight is still on the address it was on, now the first row");
        await ann.page.keyboard.press("Enter");
        assert.equal(await field.inputValue(), order[1], "Enter chooses that address, not the one that moved into its place");
        await ann.page.keyboard.press("Escape");
      } finally { await ann.page.unroute(refetched).catch(() => undefined); }
    });

    await scenario("J1: Back to an entry saved by another session, while the new session is still being asked for, asks for nothing and shows nothing; when it answers, the entry is refused", async () => {
      const problems: string[] = [];
      const previews: number[] = [];
      const { ctx, tabA, tabB } = await inContextOf("ben");
      tabA.on("request", (r) => { if (r.url().includes("/api/sends/preview")) previews.push(Date.now()); });
      await tabA.goto(`${origin}/app/sent#${token}`);
      await tabA.getByText(ENGLISH_NOTE).waitFor();
      await tabA.getByRole("button", { name: t.page.keep, exact: true }).click();
      await dialogNamed(tabA, copy.words.keepThisPage).waitFor();
      const asked = previews.length;
      // The server is slow to say who is signed in, from now on.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let held = 0;
      await tabA.route("**/api/session", async (route) => { if (route.request().method() === "GET") { held++; await gate; } await route.continue(); });
      try {
        await switchTo(ctx, tabB, "ann");
        await dialogNamed(tabA, copy.words.keepThisPage).waitFor({ state: "hidden", timeout: 10_000 });
        await waitFor("this tab to ask who is signed in", () => held > 0);
        await tabA.goBack();
        await tabA.waitForTimeout(1500);
        if (previews.length !== asked) problems.push("the preview was asked for while the new session was still unanswered, on the old one's say");
        if ((await tabA.getByText(ENGLISH_NOTE).count()) !== 0) problems.push("the old account's card was shown while the new session was unanswered");
        release();
        await tabA.getByText(t.page.noLink).waitFor({ timeout: 10_000 });
        if (previews.length !== asked) problems.push("the preview was asked for after all");
        if (await entryHolds(tabA)) problems.push("the entry still holds the token");
      } finally { release(); await tabA.unroute("**/api/session"); }
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("J3: a delayed save of a setting across another tab's sign-in changes nothing the new account shows", async () => {
      const problems: string[] = [];
      const { ctx, tabA, tabB } = await inContextOf("ann");
      await tabA.getByRole("button", { name: copy.words.settings, exact: true }).first().click();
      const dlg = dialogNamed(tabA, copy.words.settings);
      await dlg.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
      const receive = dlg.getByRole("checkbox", { name: t.settings.receive, exact: true });
      await receive.waitFor();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      // The server saves it at once, as the first account; the page is given the answer only when the gate opens.
      await tabA.route("**/api/preferences", async (route) => {
        if (route.request().method() !== "PATCH") { await route.continue(); return; }
        const answer = await route.fetch({ url: route.request().url().replace(origin, local) });
        await gate;
        await route.fulfill({ response: answer });
      });
      try {
        await dlg.locator("label.chk", { hasText: t.settings.receive }).click();
        await switchTo(ctx, tabB, "ben");
        await dlg.waitFor({ state: "hidden", timeout: 10_000 });
        const answered = tabA.waitForResponse((r) => r.request().method() === "PATCH" && r.url().includes("/api/preferences"));
        release();
        await answered;
        await tabA.waitForTimeout(800);
        // What the page now shows of Ben's settings is Ben's: he receives cards.
        await tabA.getByRole("button", { name: copy.words.settings, exact: true }).first().click();
        await dlg.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
        const mine = dlg.getByRole("checkbox", { name: t.settings.receive, exact: true });
        await mine.waitFor();
        if (!(await mine.isChecked())) problems.push("the new account's page shows the first account's saved setting");
        if ((await tabA.locator("#toasts .toast").count()) !== 0) problems.push("a message about the first account's save is showing");
      } finally { release(); await tabA.unroute("**/api/preferences"); }
      // The save itself went through, for the first account.
      assert.equal((await getJson(ann.page, "/api/preferences")).notifications.include.sent, false, "Ann's own setting was saved");
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("K1: a copy of the session saved on this device doesn't confirm it: after a switch, Back asks for no preview on its say, and a live answer later refuses the entry", async () => {
      const problems: string[] = [];
      const previews: number[] = [];
      const { ctx, tabA, tabB } = await inContextOf("ben");
      tabA.on("request", (r) => { if (r.url().includes("/api/sends/preview")) previews.push(Date.now()); });
      // Ben's answer, as the copy this device saved of it holds it.
      const benSession = await getJson(tabA, "/api/session");
      await tabA.goto(`${origin}/app/sent#${token}`);
      await tabA.getByText(ENGLISH_NOTE).waitFor();
      await tabA.getByRole("button", { name: t.page.keep, exact: true }).click();
      await dialogNamed(tabA, copy.words.keepThisPage).waitFor();
      const asked = previews.length;
      // PURSS is slow to answer, so the saved copy of the old session is what the page is given; the live answer comes later.
      let phase: "copy" | "hold" = "copy";
      let copies = 0;
      let holds = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await tabA.route("**/api/session", async (route) => {
        if (route.request().method() !== "GET") { await route.continue(); return; }
        if (phase === "copy") { copies++; await route.fulfill({ status: 200, contentType: "application/json", headers: { "x-purss-offline": new Date().toISOString() }, body: JSON.stringify(benSession) }); return; }
        holds++;
        await gate;
        await route.continue();
      });
      try {
        await switchTo(ctx, tabB, "ann");
        await dialogNamed(tabA, copy.words.keepThisPage).waitFor({ state: "hidden", timeout: 10_000 });
        await waitFor("the saved copy to be served", () => copies > 0);
        phase = "hold";
        await tabA.goBack();
        await waitFor("the page to ask again for the live answer", () => holds > 0);
        await tabA.waitForTimeout(1500);
        if (previews.length !== asked) problems.push("the preview was asked for on the say of a saved copy of the old session");
        if ((await tabA.getByText(ENGLISH_NOTE).count()) !== 0) problems.push("the old account's card was shown on the say of the saved copy");
        release();
        await tabA.getByText(t.page.noLink).waitFor({ timeout: 10_000 });
        if (previews.length !== asked) problems.push("the preview was asked for after all");
      } finally { release(); await tabA.unroute("**/api/session"); }
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("K2: after a refresh that failed, the next live session answer confirms the session, and a new link previews with no reload", async () => {
      const problems: string[] = [];
      const { ctx, tabA, tabB } = await inContextOf("ben");
      await tabA.goto(`${origin}/app/sent#${token}`);
      await tabA.getByText(ENGLISH_NOTE).waitFor();
      let failing = true;
      let refused = 0;
      await tabA.route("**/api/session", (route) => {
        if (route.request().method() === "GET" && failing) { refused++; return route.abort(); }
        return route.continue();
      });
      try {
        await switchTo(ctx, tabB, "ann");
        await tabA.getByText(ENGLISH_NOTE).waitFor({ state: "detached", timeout: 10_000 });
        await tabA.getByText(t.page.noLink).waitFor();
        // The refresh and the two tries the page makes after it all fail, so the refresh is over and failed before the server comes back.
        await waitFor("the refresh and its retries to fail", () => refused >= 3, 20_000);
        await tabA.waitForTimeout(500);
        failing = false;
        // A second link, in this tab, with no reload.
        await tabA.evaluate((next) => { location.hash = `#${next}`; }, token2);
        await tabA.getByText(ARABIC_NOTE).waitFor({ timeout: 10_000 }).catch(() => problems.push("the new link did not preview: the session stayed unconfirmed after the refresh failed"));
      } finally { failing = false; await tabA.unroute("**/api/session"); }
      await ctx.close();
      assert.equal(problems.join("; "), "");
    });

    await scenario("F6: the remembered addresses (in a scrollable box, each with ×), Forget all and Unblock stay in Settings when Send is off or email isn't set up", async () => {
      await stopApi();
      {
        const seeded = createApp(loadConfig(env as Record<string, string>));
        try {
          seeded.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES ('spl_f6_1', ?, 'one@example.test', '2026-12-01T10:00:00.000Z')", seed.ann.accountId);
          seeded.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES ('spl_f6_2', ?, 'two@example.test', '2026-12-01T09:00:00.000Z')", seed.ann.accountId);
          // Enough addresses that the box has to scroll.
          for (let n = 0; n < 12; n++) seeded.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES (?, ?, ?, '2026-11-01T09:00:00.000Z')", `spl_f6_more${n}`, seed.ann.accountId, `more${n}@example.test`);
          seeded.db.run("INSERT INTO send_blocks (id, account_id, sender_account_id, sender_name, sender_address, created_at) VALUES ('sbk_f6_1', ?, ?, 'Ann Archer', 'ann@example.test', '2026-12-01T10:00:00.000Z')", seed.ben.accountId, seed.ann.accountId);
        } finally { seeded.db.close(); }
      }
      const without = (...names: string[]) => Object.fromEntries(Object.entries(env).filter(([k]) => !names.includes(k)));
      const restart = async (e: NodeJS.ProcessEnv) => { await stopApi(); startApi(e); await waitFor("the API", async () => (await fetch(`${local}/api/session`)).ok, 30_000); };
      await restart({ ...env, PURSS_SEND: "off" });
      const openSettings = async (page: Page) => {
        await page.goto(`${origin}/app/?dialog=settings`);
        const dialog = dialogNamed(page, copy.words.settings);
        await dialog.getByRole("button", { name: copy.dialogs.settings.dialog.tabs.notifications, exact: true }).click();
        return dialog;
      };
      const annSettings = await openSettings(ann.page);
      const addresses = annSettings.getByRole("list", { name: t.settings.addresses });
      await addresses.getByText("one@example.test").waitFor();
      assert.equal(await annSettings.getByText(t.settings.receive).count(), 0, "the switches that only Send needs are not shown");
      await addresses.scrollIntoViewIfNeeded();
      const box = await addresses.evaluate((el) => { const c = getComputedStyle(el); return { maxHeight: c.maxHeight, overflowY: c.overflowY, scrolls: el.scrollHeight > el.clientHeight, height: el.clientHeight }; });
      assert.deepEqual([box.maxHeight, box.overflowY, box.scrolls], ["240px", "auto", true], "fourteen addresses sit in a box that scrolls past 240px");
      assert.ok(box.height <= 240);
      assert.deepEqual(await addresses.getByRole("button").first().innerText(), t.combo.remove, "each row ends in a small ×");
      await visible(annSettings.locator("fieldset").filter({ hasText: t.settings.addresses }).last(), "settings-send-off", [t.settings.title, t.settings.addresses, ...(await addresses.locator("li").evaluateAll((lis) => lis.flatMap((li) => (li as HTMLElement).innerText.split("\n").map((l) => l.trim()).filter(Boolean)))), t.settings.forgetAll]);
      await shoot(ann.page, "27-settings-send-off");
      await addresses.getByRole("button", { name: t.combo.removeOne("one@example.test") }).click();
      await addresses.getByText("one@example.test").waitFor({ state: "hidden" });
      await annSettings.getByRole("button", { name: t.settings.forgetAll }).click();
      await ann.page.getByText(t.settings.forgotAll).first().waitFor();
      const benSettings = await openSettings(ben.page);
      const blockedList = benSettings.getByRole("list", { name: t.settings.blocked });
      await blockedList.getByText("Ann Archer").waitFor();
      await blockedList.getByRole("button", { name: t.settings.unblockOne("Ann Archer") }).click();
      await ben.page.getByText(t.settings.unblocked).first().waitFor();
      // The same with no email set up at all.
      await stopApi();
      {
        const seeded = createApp(loadConfig(env as Record<string, string>));
        try { seeded.db.run("INSERT INTO send_people (id, account_id, address, last_sent_at) VALUES ('spl_f6_3', ?, 'three@example.test', '2026-12-01T08:00:00.000Z')", seed.ann.accountId); } finally { seeded.db.close(); }
      }
      await restart(without("PURSS_SMTP_HOST", "PURSS_SMTP_PORT", "PURSS_SMTP_SECURITY", "PURSS_MAIL_FROM"));
      const again = await openSettings(ann.page);
      await again.getByRole("list", { name: t.settings.addresses }).getByRole("button", { name: t.combo.removeOne("three@example.test") }).click();
      await again.getByText("three@example.test").waitFor({ state: "hidden" });
    });

    if (failures.length) throw new Error(`${failures.length} of the checks that came out of review failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  } catch (err) {
    // What the pages showed when it failed, for whoever reads the failure.
    const where = SHOTS ?? os.tmpdir();
    for (const [i, page] of opened.entries()) await page.screenshot({ path: path.join(where, `failure-${i}.png`) }).catch(() => undefined);
    console.error(`[api log]\n${apiLog.slice(-1500)}`);
    throw err;
  } finally {
    await browser.close().catch(() => undefined);
    stopping = true;
    await stopApi();
    await sink.close();
    rmSync(work, { recursive: true, force: true });
  }
}

main().then(() => { console.log("Send journey passed"); }, (err) => { console.error(err); process.exitCode = 1; });
