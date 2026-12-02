// Acceptance check for the e-ink display, against the real API serving the built web app (no FreshRSS,
// egress or worker, so no podman and no network): the standard look first, then E-ink display turned on
// in Settings marks the page, shows the page buttons, pages the list and the article one screen at a time,
// stays on after a reload and over a dark theme, and when turned off leaves the standard look exactly as it
// was, also on a phone-sized screen. Run: node tests/acceptance/eink.ts (after npm run build).
// Screenshots of the looks are saved to the system temp directory.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "@playwright/test";
import { app as copy } from "@purss/translations/app";
import type { Principal } from "../../apps/api/src/app.ts";
import { claim, ensureClaimCode } from "../../apps/api/src/auth/accounts.ts";
import { setPreferences } from "../../apps/api/src/services/preferences.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { createApp } from "../../apps/api/src/main.ts";
import { createCollection } from "../../apps/api/src/services/collections.ts";
import { applySyncBatch } from "../../apps/api/src/services/sync.ts";
import { batch, entry, makeSource, testPassword } from "../../apps/api/src/testing.ts";
import { Api, esc, failureShot, installation, journey, removeWork, signIn, step, workDir } from "./support.ts";

const work = workDir("eink");
const { origin, dataDir, env } = await installation(work);
const api = new Api();
const shots = os.tmpdir();
const EMAIL = "reader@example.test";

// The words the page shows come from the translation files, so rewording one never breaks this check.
const { general } = copy.dialogs.settings;
const { up, down } = copy.components.pageNav;

/** A library long enough to page through: one source with 40 posts, the first with a long article. */
function prepare(): { sourceId: string; longItemId: string } {
  const config = loadConfig({ ...env, PURSS_DATA_DIR: dataDir } as Record<string, string>);
  const app = createApp(config);
  try {
    const code = ensureClaimCode(app);
    assert.ok(code, "a fresh installation has a setup code");
    const { accountId } = claim(app, code, EMAIL, "Reader", testPassword());
    // The first-visit question has its own journey (run.ts); this one starts after it.
    setPreferences(app, accountId, { welcomeAsked: true });
    const eu = app.db.get<{ id: string }>("SELECT id FROM engine_users WHERE account_id = ?", accountId)!;
    app.db.run("UPDATE engine_users SET status = 'ready' WHERE id = ?", eu.id);
    const p: Principal = { accountId, isAdmin: true, sessionId: "prep", csrf: "x", authAt: new Date().toISOString() };
    const sourceId = makeSource(app, p, "Tidal Notes", "feed/1");
    const paragraph = (n: number) => `<p>Paragraph ${n}. The tide leaves thin layers of silt across the flats, and each layer tells the story of one storm. Walking out at low water, the surface is firm, ribbed, and cold underfoot.</p>`;
    const long = Array.from({ length: 60 }, (_, i) => paragraph(i + 1)).join("");
    const posts = [
      entry("feed/1", { title: "A very long walk across the flats", contentHtml: long, publishedAt: "2026-11-04T10:00:00Z" }),
      ...Array.from({ length: 39 }, (_, i) => entry("feed/1", { title: `Low water notes ${i + 1}`, summaryHtml: `<p>Short note ${i + 1}.</p>`, publishedAt: `2026-10-${String(1 + (i % 28)).padStart(2, "0")}T08:00:00Z` })),
    ];
    applySyncBatch(app, eu.id, batch(posts));
    createCollection(app, p, { name: "Reading", emoji: null, mode: "sources", view: "list", sourceIds: [sourceId], query: null } as Parameters<typeof createCollection>[2]);
    const longItemId = app.db.get<{ id: string }>("SELECT id FROM items WHERE title = 'A very long walk across the flats'")!.id;
    return { sourceId, longItemId };
  } finally {
    app.db.close();
  }
}

async function openSettings(page: Page): Promise<void> {
  // The older phone layout has a Settings button in the header; current layouts put it in the
  // account menu, with the sidebar as the fallback.
  const inHeader = page.locator("header").getByRole("button", { name: copy.words.settings, exact: true });
  if (await inHeader.isVisible()) await inHeader.click();
  else {
    const account = page.getByRole("button", { name: /^Account menu(?: for .+)?$/ });
    if (await account.isVisible()) {
      await account.click();
      await page.getByRole("menu", { name: "Account" }).getByRole("menuitem", { name: copy.words.settings, exact: true }).click();
    } else await page.getByRole("button", { name: copy.words.settings, exact: true }).click();
  }
  await page.getByRole("dialog").waitFor();
}
const einkBox = (page: Page) => page.getByRole("checkbox", { name: new RegExp(esc(copy.words.eInkDisplay)) });
async function setEink(page: Page, on: boolean): Promise<void> {
  await openSettings(page);
  if ((await einkBox(page).isChecked()) !== on) await page.locator("label.chk", { hasText: copy.words.eInkDisplay }).click();
  assert.equal(await einkBox(page).isChecked(), on);
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
}

/** What tells the two looks apart: the marker the app puts on the page, its theme, and whether the page buttons are there. */
async function look(page: Page) {
  return page.evaluate(() => ({
    display: document.documentElement.dataset.display ?? null,
    theme: document.documentElement.dataset.theme ?? null,
    pageNav: !!document.querySelector(".pagenav"),
  }));
}

const scrollOf = (page: Page, sel: string) => page.evaluate((s) => {
  const el = document.querySelector<HTMLElement>(s)!;
  return { top: el.scrollTop, height: el.clientHeight, max: el.scrollHeight - el.clientHeight };
}, sel);

let currentPage: Page | null = null;

async function main(): Promise<void> {
  const { sourceId, longItemId } = prepare();
  api.start(env);
  await api.ready(origin);
  step("API started on its own port and data with a 40-item library");

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    currentPage = page;
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await signIn(page, origin, EMAIL);
    await page.goto(`${origin}/app/s/${sourceId}`);
    await page.locator(".row-main").first().waitFor();
    const standard = await look(page);
    assert.equal(standard.display, null, "the standard look carries no e-ink marker");
    assert.equal(standard.pageNav, false, "no page buttons in the standard look");
    await page.screenshot({ path: path.join(shots, "purss-eink-standard.png") });
    step("the standard look: no e-ink marker, no page buttons");

    await setEink(page, true);
    const eink = await look(page);
    assert.equal(eink.display, "eink");
    assert.equal(eink.theme, "light");
    assert.equal(eink.pageNav, true);
    await page.screenshot({ path: path.join(shots, "purss-eink-on.png") });
    step("E-ink display: the page is marked, light, and has its page buttons");

    // The list moves one screen per press, at once.
    const before = await scrollOf(page, "#main");
    assert.equal(before.top, 0);
    assert.ok(before.max > before.height, "the list is longer than one screen");
    const listNav = page.getByRole("group", { name: "Page through the list" });
    assert.equal(await listNav.getByRole("button", { name: up }).isDisabled(), true, "nothing above the top");
    await listNav.getByRole("button", { name: down }).click();
    const after = await scrollOf(page, "#main");
    assert.equal(after.top, before.height - 40, "one screen down, keeping one line of the last one, with no smooth scroll");
    await listNav.getByRole("button", { name: up }).click();
    assert.equal((await scrollOf(page, "#main")).top, 0);
    step("Page down and Page up move the list exactly one screen at once");

    // The article pages the same way.
    await page.goto(`${origin}/app/s/${sourceId}?item=${longItemId}`);
    await page.locator("#panel-body .prose").waitFor();
    const articleNav = page.getByRole("group", { name: "Page through the article" });
    const a0 = await scrollOf(page, "#panel-body");
    await articleNav.getByRole("button", { name: down }).click();
    const a1 = await scrollOf(page, "#panel-body");
    assert.equal(a1.top, a0.height - 40, "the article moves one screen");
    await page.screenshot({ path: path.join(shots, "purss-eink-article.png") });
    // Close the article again: with the reader open a laptop's sidebar steps back to its rail, and the
    // looks below are compared with the list as it was at the start.
    await page.getByRole("button", { name: "Close details" }).click();
    await page.waitForURL((u) => !u.searchParams.has("item"));
    step("the article pages one screen at a time");

    // A dark theme on the account doesn't reach this device; a reload keeps the choice.
    await openSettings(page);
    await page.getByRole("button", { name: general.dark }).click();
    await page.getByText(general.einkNote).waitFor();
    await page.keyboard.press("Escape");
    await page.reload();
    await page.locator(".row-main").first().waitFor();
    const reloaded = await look(page);
    assert.equal(reloaded.display, "eink", "saved on this device");
    assert.equal(reloaded.theme, "light", "a dark account theme doesn't apply on an e-ink display");
    step("after a reload, still e-ink and still light although the account chose Dark");

    // Turning it off restores the account's own look; with Light again it matches the start exactly.
    await setEink(page, false);
    assert.equal((await look(page)).theme, "dark", "the account's dark theme returns");
    await openSettings(page);
    await page.getByRole("button", { name: general.light }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.goto(`${origin}/app/s/${sourceId}`);
    await page.locator(".row-main").first().waitFor();
    assert.deepEqual(await look(page), standard, "the standard look is exactly as before");
    step("turned off, the standard look is exactly as it was");

    // A phone-sized e-reader gets the same buttons.
    const phone = await browser.newContext({ viewport: { width: 412, height: 915 } });
    const small = await phone.newPage();
    currentPage = small;
    await signIn(small, origin, EMAIL);
    await setEink(small, true);
    await small.goto(`${origin}/app/s/${sourceId}`);
    await small.locator(".row-main").first().waitFor();
    await small.getByRole("group", { name: "Page through the list" }).getByRole("button", { name: down }).click();
    assert.ok((await scrollOf(small, "#main")).top > 0);
    await small.screenshot({ path: path.join(shots, "purss-eink-phone.png") });
    await phone.close();
    step("on a phone-sized screen the page buttons work too");

    assert.deepEqual(errors, [], "no uncaught page errors");
    console.log(`Screenshots: ${path.join(shots, "purss-eink-*.png")}`);
  } catch (err) {
    await failureShot(currentPage, "eink");
    throw err;
  } finally {
    await browser.close();
  }
}

await journey("E-ink check", main, async () => {
  await api.stop();
  removeWork(work);
});
