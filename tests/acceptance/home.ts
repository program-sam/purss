// Acceptance journey for Home's lists, reading progress and list filters, against the real API
// serving the built web app on a hosted installation (no FreshRSS, egress or worker: no podman and no network). Seeded like
// tests/acceptance/offline.ts: sources and items posted through the sync path the worker uses, written to the throwaway database before
// the API starts. The page's clock is Playwright's, running in step with real time: a wait that is the app's own timer (a pause before
// reading progress is saved, the twenty seconds an item that fits the screen must be on screen) is moved over by advancing the clock.
//
// Checks, in a desktop browser unless said: nothing in an open collection's sidebar source rows is drawn outside its row; reading progress counts only a person's own scrolling (a script's jump to the end and
// Tab moving focus to the bottom save nothing; the wheel does), reopening goes back to where the item was left, an item that fits
// the screen counts after twenty seconds; Home's rows above the boxes start closed and stay open once opened; To read lists what was put aside, a collection hidden on Home is left out of
// it, and the boxes below list only Undecided items, whether a row is open or closed; the filter menu's Short length and a collection's Sources drop-down narrow a list; a row
// action's tip shows on mouse hover and keyboard focus but not after a tap on a phone, where the undo toast says what happened; on a
// phone the open drawer's Settings and planUsage sit at its bottom.
// Keyboard focus never falls to the page: a row that leaves its list (Ignore, `r`) hands it to a row that stays or to the list's heading,
// with and without reduced motion; choosing a show in Add source, downloading an export and the open phone drawer move or keep it too (the
// drawer takes focus, makes the page behind inert, keeps Tab inside it, and gives focus back). Search's "Show more results" reaches past the first eight.
// A video put aside is in its own To watch row, not in To read, and a row with nothing in it is not shown (To listen here); a source followed from now
// has its backlog Ignored: off Home, and its own page says so ("Ignored items are hidden") and shows it on request, and search finds it.
// The queue is what was put aside and what was started: an article In progress is in Home's To read row, first and marked In progress, and on the
// "To read, watch and listen" page, whose In progress filter shows it; a Home row marked To read keeps focus on a row that stays, and Play here moves
// focus to the player; the account button, Sign out and the bell never sit on Customise, the page's tools or a row's buttons (desktop with a long
// name and Sign out on a shared computer, with the reading pane open, with larger text, and on a phone).
// On a touch screen, drawing the page down from its top asks PURSS again for what it shows: the mark comes down, turns, and goes; a short pull, a
// sideways drag or a pull from further down asks for nothing, and a refresh that fails says so.
// A hosted account on the Free plan at its collection limit (it has four of the five): when the server refuses a new collection after all
// (another tab took the last place), the reason shows and has focus; once the fifth exists, New collection says the plan's limit instead of
// asking for a name, with a link to the plan, and Add source's "New collection…" choice is unavailable with the same words under it.
// Run: node tests/acceptance/home.ts (after npm run build)
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { app as copy } from "@purss/translations/app";
import { common } from "@purss/translations/common";
import { server } from "@purss/translations/server";
import type { Principal } from "../../apps/api/src/app.ts";
import { claim, ensureClaimCode } from "../../apps/api/src/auth/accounts.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { createApp } from "../../apps/api/src/main.ts";
import { createCollection } from "../../apps/api/src/services/collections.ts";
import { applySyncBatch } from "../../apps/api/src/services/sync.ts";
import { changeState } from "../../apps/api/src/services/state.ts";
import { batch, entry, makeOwner, makeSource, testPassword } from "../../apps/api/src/testing.ts";
import { plural } from "../../apps/web/src/lib/format.ts";
import { Api, esc, escapeRe, failureShot, installation, journey, removeWork, signIn as signInTo, step, waitFor, workDir } from "./support.ts";

const work = workDir("home");
// Hosted, for the plan limit: the administrator who claimed the installation has no plan limits, the second account has the Free plan's.
const { origin, dataDir, env } = await installation(work, { copyWeb: true, env: { PURSS_MODE: "hosted" } });
const api = new Api();
const EMAIL = "reader@example.test";

// The words the page shows come from the translation files, so rewording one never breaks this journey.
const { workflow, filters, toReadTitle } = copy.lib.constants;
const { toRead, toWatch, toListen } = copy.words;
const listing = copy.pages.listing;
const basketForm = copy.dialogs.baskets.form;
const pageNav = copy.components.pageNav;
const palette = copy.dialogs.palette;
const addSourceCopy = copy.dialogs.addSource;
/** A catalogue message with values in it as a regular expression source, each value given as a pattern of its own. */
const source = (message: (...values: string[]) => string, ...values: string[]) => {
  const marks = values.map((_, i) => String.fromCharCode(0xe000 + i));
  return marks.reduce((text, mark, i) => text.replace(mark, values[i]!), esc(message(...marks)));
};
/** The sidebar's Add source button. */
const ADD_SOURCE = copy.words.addSource;
/** The sidebar's Settings button. */
const SETTINGS = copy.words.settings;

/** The page that was last signed in, for the screenshot kept when the journey fails. */
let current: Page | null = null;
const signIn = (page: Page, o: { shared?: boolean; email?: string } = {}): Promise<void> => { current = page; return signInTo(page, origin, o.email ?? EMAIL, o); };

type Seed = { ids: Record<string, string>; reading: string; almanac: string; focus: string; channel: string; limitedEmail: string };
const TITLES = ["Long essay", "Second essay", "Medium note", "Tiny abstract", "Night forecast", "Wire story 3"];

/** The throwaway library: a collection shown on Home with a long article, a medium one, a tiny abstract and a busy source; one hidden from Home. */
function prepare(): Seed {
  const config = loadConfig({ ...env, PURSS_DATA_DIR: dataDir } as Record<string, string>);
  const app = createApp(config);
  try {
    const code = ensureClaimCode(app);
    assert.ok(code, "a fresh installation has a setup code");
    const { accountId } = claim(app, code, EMAIL, "Reader", testPassword());
    const eu = app.db.get<{ id: string }>("SELECT id FROM engine_users WHERE account_id = ?", accountId)!.id;
    app.db.run("UPDATE engine_users SET status = 'ready' WHERE id = ?", eu);
    const p: Principal & { engineUserId: string } = { accountId, isAdmin: true, sessionId: "prep", csrf: "x", authAt: new Date().toISOString(), engineUserId: eu };
    const para = (n: number) => `<p>${Array.from({ length: 60 }, (_, i) => `word${(n * 7 + i) % 97}`).join(" ")}.</p>`;
    const paras = (count: number) => Array.from({ length: count }, (_, i) => para(i)).join("\n");
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const tidal = makeSource(app, p, "Tidal Notes", "feed/1");
    const radio = makeSource(app, p, "Slow Radio", "feed/2");
    const busy = makeSource(app, p, "Busy Wire", "feed/3");
    applySyncBatch(app, eu, batch([
      entry("feed/1", { title: "Long essay", contentHtml: paras(40), publishedAt: at(10), crawledAt: at(9) }),
      entry("feed/1", { title: "Second essay", contentHtml: paras(40), publishedAt: at(15), crawledAt: at(14) }),
      entry("feed/1", { title: "Medium note", categories: ["FIELD NOTES"], contentHtml: paras(14), publishedAt: at(20), crawledAt: at(19) }),
      entry("feed/1", { title: "Tiny abstract", categories: ["Field notes"], contentHtml: "<p>A very short abstract of three lines that fits the screen without any scrolling at all.</p>", publishedAt: at(30), crawledAt: at(29) }),
      entry("feed/1", { title: "Short film", summaryHtml: "<p>A film about low water.</p>", publishedAt: at(25), crawledAt: at(24) }),
      ...["Night forecast", "Crackle on long wave", "Numbers stations"].map((title, i) => entry("feed/2", { title, summaryHtml: `<p>${title}: an hour of quiet radio.</p>`, publishedAt: at(40 + i), crawledAt: at(39 + i) })),
      ...Array.from({ length: 14 }, (_, i) => entry("feed/3", { title: `Wire story ${i + 1}`, summaryHtml: `<p>Busy wire story ${i + 1}.</p>`, publishedAt: at(1 + i), crawledAt: at(i) })),
    ]));
    // A source followed from now: what its feed already had is stored as Ignored, and stays off Home.
    const almanac = makeSource(app, p, "Old Almanac", "feed/4", { settled: false, startFrom: "now" });
    applySyncBatch(app, eu, batch(["Yearbook 1913", "Yearbook 1921", "Yearbook 1934"].map((title, i) => entry("feed/4", { title, summaryHtml: `<p>${title}: tables of tides.</p>`, publishedAt: at((40 + i) * 1440), crawledAt: at(39 * 1440) }))));
    // A source to triage on without changing what Home says: its posts are not New, and its collection is not on Home.
    const focus = makeSource(app, p, "Focus Notes", "feed/6");
    applySyncBatch(app, eu, batch(["Focus note 1", "Focus note 2", "Focus note 3"].map((title, i) => entry("feed/6", { title, summaryHtml: `<p>${title}.</p>`, publishedAt: at(60 + i), crawledAt: at(59 + i) }))));
    app.db.run("UPDATE item_state SET is_new = 0 WHERE item_id IN (SELECT id FROM items WHERE source_id = ?)", focus);
    const focusBox = createCollection(app, p, { name: "Focus", emoji: null, mode: "sources", view: "list", sourceIds: [focus], query: null } as Parameters<typeof createCollection>[2]);
    app.db.run("UPDATE collections SET show_on_home = 0 WHERE id = ?", focusBox.id);
    // A channel with one video whose page YouTube can play in the reader (Play here).
    const channel = makeSource(app, p, "Art Channel", "feed/5", { kind: "youtube" });
    applySyncBatch(app, eu, batch([entry("feed/5", { title: "Escher at work", url: "https://www.youtube.com/watch?v=abcdefghijk", summaryHtml: "<p>A film about prints.</p>", publishedAt: at(50), crawledAt: at(49) })]));
    const reading = createCollection(app, p, { name: "Reading", emoji: null, mode: "sources", view: "list", sourceIds: [tidal, busy], query: null } as Parameters<typeof createCollection>[2]);
    const hidden = createCollection(app, p, { name: "Radio", emoji: null, mode: "sources", view: "list", sourceIds: [radio], query: null } as Parameters<typeof createCollection>[2]);
    app.db.run("UPDATE collections SET show_on_home = 0 WHERE id = ?", hidden.id);
    const id = (title: string) => app.db.get<{ id: string }>("SELECT id FROM items WHERE title = ?", title)!.id;
    const rev = (itemId: string) => app.db.get<{ revision: number }>("SELECT revision FROM item_state WHERE item_id = ?", itemId)!.revision;
    changeState(app, p, id("Night forecast"), { workflow: "inprogress", expectedRevision: rev(id("Night forecast")) });
    changeState(app, p, id("Medium note"), { progress: 0.4, expectedRevision: rev(id("Medium note")) });
    changeState(app, p, id("Medium note"), { workflow: "toread", expectedRevision: rev(id("Medium note")) });
    app.db.run("UPDATE items SET kind = 'video' WHERE title = 'Short film'");
    changeState(app, p, id("Short film"), { workflow: "toread", expectedRevision: rev(id("Short film")) });
    // A person on the Free plan (the installation is hosted and this one is not an administrator) with four of its five collections.
    const limited = makeOwner(app, { admin: false });
    for (const name of ["Reading", "Radio", "Friends", "Recipes"]) createCollection(app, limited, { name, emoji: null, mode: "sources", view: "list", sourceIds: [], query: null } as Parameters<typeof createCollection>[2]);
    const limitedEmail = app.db.get<{ email: string }>("SELECT email FROM accounts WHERE id = ?", limited.accountId)!.email;
    return { ids: Object.fromEntries(TITLES.map((t) => [t, id(t)])), reading: reading.id, almanac, focus, channel, limitedEmail };
  } finally {
    app.db.close();
  }
}

// ---------- waiting for what the page does, not for time to pass

/** The page has drawn `n` frames: what it was just told to do is laid out and its scroll and resize events have been delivered. */
const frames = (page: Page, n = 2): Promise<void> => page.evaluate((count) => new Promise<void>((resolve) => {
  const next = (left: number) => requestAnimationFrame(() => (left <= 1 ? resolve() : next(left - 1)));
  next(count);
}), n);
/** The element has stopped moving: its box is the same for three frames in a row (or, if it never settles, after five seconds of frames). */
const settledBox = (page: Page, selector: string): Promise<void> => page.evaluate((sel) => new Promise<void>((resolve) => {
  const read = () => { const r = document.querySelector(sel)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].join() : ""; };
  let last = read(), same = 0, ticks = 0;
  const tick = () => {
    const now = read();
    same = now !== "" && now === last ? same + 1 : 0;
    last = now;
    if (same >= 3 || ++ticks > 300) resolve(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}), selector);
/** The element has stopped scrolling: its position is the same for four frames in a row (a wheel or a key may scroll for a moment). */
const scrollIdle = (page: Page, selector: string): Promise<void> => page.evaluate((sel) => new Promise<void>((resolve) => {
  const el = document.querySelector<HTMLElement>(sel)!;
  let last = -1, same = 0, ticks = 0;
  const tick = () => {
    same = el.scrollTop === last ? same + 1 : 0;
    last = el.scrollTop;
    if (same >= 4 || ++ticks > 300) resolve(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}), selector);
/** Time passes on the page: its timers that are due run, and what they asked for has been sent. */
async function later(page: Page, ms: number): Promise<void> {
  await page.clock.fastForward(ms);
  await frames(page);
}
/** The titles in `selector`, once they are `expected` (a list takes a moment to follow a filter); says what it was if they never are. */
async function titlesAre(page: Page, selector: string, expected: string[], why: string, o: { sorted?: boolean } = {}): Promise<void> {
  let seen: string[] = [];
  await waitFor(why, async () => {
    seen = await homeTitles(page, selector);
    if (o.sorted) seen.sort();
    return JSON.stringify(seen) === JSON.stringify(expected);
  }, 10_000, 100).catch(() => undefined);
  assert.deepEqual(seen, expected, why);
}

const progressOf = (page: Page, id: string) => page.evaluate(async (i) => (await (await fetch(`/api/items/${i}`, { cache: "no-store" })).json()).progress as number, id);
const scrollState = (page: Page) => page.evaluate(() => { const el = document.getElementById("panel-body")!; return { top: el.scrollTop, range: el.scrollHeight - el.clientHeight }; });
const row = (page: Page, title: string) => page.locator("main .irow").filter({ has: page.locator(".title", { hasText: new RegExp(`^${title}$`) }) }).first();
const homeTitles = (page: Page, selector: string) => page.locator(selector).evaluateAll((els) => els.map((e) => (e.textContent ?? "").trim().replace(/^New\.\s*/, "")));

async function checkAccountMenu(page: Page): Promise<void> {
  const account = page.getByRole("button", { name: "Account menu for Reader" });
  await account.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Account" });
  await menu.waitFor({ state: "visible" });
  await menu.getByRole("menuitem", { name: copy.words.settings, exact: true }).waitFor();
  const signOut = menu.getByRole("menuitem", { name: copy.words.signOut, exact: true });
  await signOut.waitFor();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction((label) => document.activeElement?.textContent?.trim() === label, copy.words.signOut);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Account menu for Reader");
  assert.equal(await account.evaluate((el) => el === document.activeElement), true, "Escape restores focus to the named account button");
}

async function openItem(page: Page, title: string): Promise<void> {
  await row(page, title).click();
  await page.locator("#panel-in .p-title", { hasText: title }).waitFor();
  await page.locator("#panel-in .prose").first().waitFor();
  await settledBox(page, "#panel-body");
}
const closeItem = async (page: Page) => {
  await page.getByRole("button", { name: "Close details" }).click();
  await page.locator("aside.panel").waitFor({ state: "hidden" });
};

/**
 * Reading progress counts only a person's own scrolling. The page's clock runs in step with real time and is moved forward where the app waits on
 * its own timers; what the page asked the server to keep is counted from its requests, so "nothing was saved" is seen, not waited for.
 */
async function checkReadingProgress(browser: Browser, seed: Seed): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.clock.install();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const saves: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PATCH" && /^\/api\/items\/[^/]+\/state$/.test(new URL(r.url()).pathname) && (r.postData() ?? "").includes('"progress"')) saves.push(r.postData()!);
  });
  /** Nothing was saved: the page asked for nothing, and the server holds none. */
  const nothingSaved = async (id: string, why: string) => {
    assert.deepEqual(saves, [], why);
    assert.equal(await progressOf(page, id), 0, why);
  };
  const savedAtLeast = async (id: string, least: number, why: string) => {
    let seen = 0;
    await waitFor(why, async () => { seen = await progressOf(page, id); return seen >= least; }, 10_000, 100).catch(() => undefined);
    assert.ok(seen >= least, `${why} (${seen} is under ${least})`);
    return seen;
  };
  await signIn(page);
  await checkAccountMenu(page);
  step("the desktop account menu has Settings and Sign out, works by keyboard and returns focus");
  // Another screen's stylesheet must not reach the sidebar's source rows: everything in an open collection's rows stays inside its row.
  const readingToggle = page.getByRole("button", { name: `Reading, ${plural(2, "source")}` });
  await readingToggle.click();
  await page.locator(".side .srcs .srow").first().waitFor();
  const spills = await page.locator(".side .srcs .srow").evaluateAll((rows) => rows.flatMap((row) => {
    const box = row.getBoundingClientRect();
    return Array.from(row.querySelectorAll("*")).filter((part) => {
      const r = part.getBoundingClientRect();
      return r.height > 0 && (r.top < box.top - 1 || r.bottom > box.bottom + 1 || r.left < box.left - 1 || r.right > box.right + 1);
    }).map((part) => `${row.textContent}: <${part.tagName.toLowerCase()} class="${part.className}">`);
  }));
  assert.deepEqual(spills, [], "nothing in an open collection's source rows is drawn outside its row");
  await readingToggle.click();
  step("an open collection's source rows draw nothing outside themselves");
  await page.getByText("Reading", { exact: true }).first().click();
  await page.locator("main .irow").first().waitFor();
  // A collection with new items opens on them; opened items stop being new, so read from everything.
  const show = page.locator("main").getByRole("button", { name: /^Filter: / }).first();
  assert.equal(await show.getAttribute("aria-label"), `Filter: ${filters.new}`, "a collection with new items opens on New");
  await show.click();
  await page.getByRole("menuitemradio", { name: filters.all, exact: true }).click();
  await page.waitForURL(/filter=all/);

  const long = seed.ids["Long essay"]!;
  const panel = "#panel-body";
  const jump = async (to: "top" | "end") => {
    await page.evaluate((o) => { const el = document.querySelector<HTMLElement>(o.sel)!; el.scrollTo({ top: o.to === "end" ? el.scrollHeight : 0 }); }, { sel: panel, to });
    await scrollIdle(page, panel);
  };
  await openItem(page, "Long essay");
  await later(page, 3000);
  await nothingSaved(long, "opening an article and leaving it alone is not reading it");
  await jump("end");
  await later(page, 3200);
  await nothingSaved(long, "a script moving the page to the end is not a person scrolling");
  await jump("top");
  for (let i = 0; i < 8; i++) await page.keyboard.press("Tab");
  await scrollIdle(page, panel);
  await later(page, 3000);
  await nothingSaved(long, "Tab moving focus down the page is not reading it");
  // A press somewhere else on the page does not make the next jump the person's: only a press in the reader does.
  await jump("top");
  const where = (await page.locator(panel).boundingBox())!;
  await page.mouse.click(where.x + 5, 4);
  await jump("end");
  await later(page, 3200);
  await nothingSaved(long, "a press outside the reader, then the page moving itself, is not reading");
  await jump("top");
  step("opening, a script's jump to the end, Tab through the page and a press elsewhere save no reading progress");

  const box = (await page.locator(panel).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const before = await scrollState(page);
  while ((await scrollState(page)).top < before.range * 0.5) { await page.mouse.wheel(0, 200); await scrollIdle(page, panel); }
  await later(page, 1600);
  const saved = await savedAtLeast(long, 0.5, "scrolling with the wheel to half-way saves about half");
  assert.ok(saved < 0.56, `scrolling with the wheel to half-way saves about half (${saved})`);
  /** The reader is back at `fraction` of its length (it is put back as the text settles). */
  const placeIs = async (fraction: number, why: string) => {
    let seen = await scrollState(page);
    await waitFor(why, async () => { seen = await scrollState(page); return Math.abs(seen.top / seen.range - fraction) < 0.03; }, 10_000, 100).catch(() => undefined);
    assert.ok(Math.abs(seen.top / seen.range - fraction) < 0.03, `${why} (at ${seen.top / seen.range}, not ${fraction})`);
  };
  await closeItem(page);
  await openItem(page, "Long essay");
  await placeIs(saved, "reopening goes back to where it was left");
  await closeItem(page);
  await openItem(page, "Medium note");
  await placeIs(0.4, "so does an item whose progress was saved before");
  await closeItem(page);
  step("wheel scrolling saves progress, and reopening goes back to the saved place");

  // Keys after one click in the text: focus can be on the page rather than in the reader, yet PageDown and Space still scroll the
  // reader (the browser scrolls what was last pressed).
  const keyed = seed.ids["Second essay"]!;
  await openItem(page, "Second essay");
  const beforeKeys = await progressOf(page, keyed);
  await page.locator("#panel-in .prose p").nth(2).click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true, "focus is on the page");
  await later(page, 3200); // longer than a press counts for on its own
  const keyedFrom = await scrollState(page);
  for (const key of ["PageDown", "PageDown", "Space", "PageDown"]) { await page.keyboard.press(key); await scrollIdle(page, panel); }
  await later(page, 1600);
  const keyedTo = await scrollState(page);
  assert.ok(keyedTo.top > keyedFrom.top + 500, "the keys scrolled the reader");
  await savedAtLeast(keyed, Math.max(beforeKeys, keyedFrom.top / keyedFrom.range) + 0.1, `PageDown and Space after a click in the text are reading (${beforeKeys} before)`);
  await closeItem(page);
  step("keys that scroll the reader count after one click in the text, whether focus is on the page or the reader");

  const tiny = seed.ids["Tiny abstract"]!;
  saves.length = 0;
  await openItem(page, "Tiny abstract");
  await later(page, 5000);
  await nothingSaved(tiny, "an item that fits the screen is not read in a glance");
  await later(page, 16_000);
  await savedAtLeast(tiny, 1, "after twenty seconds on screen an item that fits the screen is read");
  await closeItem(page);
  step("an item that fits the screen counts as read after twenty seconds");
  assert.deepEqual(errors, [], "no page errors");

  // Home and the filters, in the same session.
  await checkHomeAndFilters(page, seed);
  await context.close();
}

/** Home's rows and boxes, the queue, a source followed from now, the filter menu, the collection's Sources drop-down and a Basic filter. */
async function checkHomeAndFilters(page: Page, seed: Seed): Promise<void> {
  await page.goto(`${origin}/app/`);
  await page.getByRole("heading", { name: copy.words.home }).waitFor();
  const rowToggle = (name: string) => page.locator(`.wb h2:has(:text(${JSON.stringify(name)})) button`);
  const rowItems = (name: string) => `.wb:has(h2 :text(${JSON.stringify(name)})) .irow`;
  await rowToggle(toRead).waitFor();
  assert.equal(await rowToggle(toRead).getAttribute("aria-expanded"), "false", "To read starts closed");
  assert.equal(await page.locator(".wb .irow").count(), 0, "a closed row shows no items");
  await rowToggle(toRead).click();
  await page.reload();
  await page.locator(rowItems(toRead)).first().waitFor();
  assert.equal(await rowToggle(toRead).getAttribute("aria-expanded"), "true", "a row the user opened stays open");
  step("Home's To read starts closed; once opened it stays open");
  assert.equal(await page.locator(".ccard").count(), 0, "Home has no Continue row");
  const queued = await homeTitles(page, `${rowItems(toRead)} .title`);
  assert.deepEqual(queued, ["Night forecast", "Medium note"], "To read lists what was started first, then what was put aside");
  assert.deepEqual(await page.locator(`${rowItems(toRead)} .wf`).evaluateAll((els) => els.map((e) => e.textContent)), [workflow.inprogress, workflow.toread], "each row says whether it was started");
  const boxes = await homeTitles(page, ".mod:not(.wb) .irow .title");
  for (const title of queued) assert.ok(!boxes.includes(title), `${title} was put aside or started, so it is not in the boxes`);
  for (const title of ["Night forecast", "Crackle on long wave", "Numbers stations"]) assert.ok(!boxes.includes(title), `${title} (a collection hidden on Home) is not on Home`);
  step("To read lists what was started, then what was put aside, from any collection; the boxes list only Undecided items");

  // To read is articles; a video put aside is in To watch, and a row with nothing in it (To listen) is not there.
  await rowToggle(toWatch).waitFor();
  assert.equal(await rowToggle(toWatch).getAttribute("aria-expanded"), "false", "To watch starts closed like the other rows");
  assert.ok(!(await homeTitles(page, ".mod:not(.wb) .irow .title")).includes("Short film"), "the boxes list only Undecided items: a video put aside is not there, with its row closed");
  await rowToggle(toWatch).click();
  await page.locator(rowItems(toWatch)).first().waitFor();
  assert.deepEqual(await homeTitles(page, `${rowItems(toWatch)} .title`), ["Short film"], "To watch lists the video put aside");
  assert.equal(await rowToggle(toListen).count(), 0, "no podcast was put aside: no To listen row");
  step("a video put aside is in its own To watch row; a row with nothing in it is not shown");

  // The page behind "Show all" and the sidebar's To read: the same queue, with its In progress filter showing what was started.
  await page.goto(`${origin}/app/r/toread`);
  await page.getByRole("heading", { name: toReadTitle }).waitFor();
  await page.locator("main .irow").first().waitFor();
  assert.deepEqual(await homeTitles(page, "main .irow .title"), ["Night forecast", "Medium note", "Short film"], "the queue page lists what was started first, then what was put aside, newest first");
  await page.getByRole("button", { name: /^Filter: / }).click();
  assert.equal(await page.getByRole("menuitemcheckbox", { name: copy.words.showIgnoredItems }).count(), 0, "the queue never holds ignored items, so it does not offer them");
  assert.deepEqual((await page.getByRole("menuitemradio").evaluateAll((els) => els.map((e) => e.textContent?.trim()))).slice(0, 4), [filters.all, filters.new, copy.words.toRead, copy.words.inProgress], "the page offers the filters that can show something");
  await page.getByRole("menuitemradio", { name: copy.words.inProgress, exact: true }).click();
  await page.waitForURL(/filter=inprogress/);
  await titlesAre(page, "main .irow .title", ["Night forecast"], "In progress shows what was started, which an episode half heard is");
  await page.getByRole("button", { name: /^Filter: / }).click();
  await page.getByRole("menuitemradio", { name: copy.words.toRead, exact: true }).click();
  await page.waitForURL(/filter=toread/);
  await titlesAre(page, "main .irow .title", ["Medium note", "Short film"], "To read what was not started", { sorted: true });
  // Its tabs pick the type, and the title, the tab's own title and the crumb say which.
  const tabs = page.getByRole("group", { name: copy.words.type });
  await tabs.getByRole("button", { name: new RegExp(`^${esc(copy.words.toWatch)}`) }).click();
  await page.waitForURL(/type=videos/);
  await page.getByRole("heading", { name: copy.words.toWatch, exact: true }).waitFor();
  await titlesAre(page, "main .irow .title", ["Short film"], "To watch lists the video only, still with the To read filter");
  assert.match(await page.title(), new RegExp(`^${esc(copy.words.toWatch)}`), "the browser tab is titled To watch");
  assert.equal(await tabs.getByRole("button", { pressed: true }).count(), 1, "one tab is chosen");
  await tabs.getByRole("button", { name: new RegExp(`^${esc(filters.all)}`) }).click();
  await page.getByRole("heading", { name: toReadTitle }).waitFor();
  assert.ok(!page.url().includes("type="), "All takes the type out of the address");
  await page.goto(`${origin}/app/`);
  await page.getByRole("heading", { name: copy.words.home }).waitFor();
  step("the To read, watch and listen page holds what was started as well, first, its In progress filter shows it, and its tabs pick the type");

  // A source followed from now: its backlog is Ignored, so it is not on Home, in a collection list or in the counts; search finds it, and its own page says so and shows it on request.
  const almanac = ["Yearbook 1913", "Yearbook 1921", "Yearbook 1934"];
  const onHome = await homeTitles(page, "main .irow .title");
  for (const title of almanac) assert.ok(!onHome.includes(title), `${title} (backlog of a source followed from now) is not on Home`);
  assert.match(await page.locator(".home-sum").innerText(), new RegExp(`${esc(copy.pages.welcomeBack.newIn.trim())}|${source(copy.lib.returning.sinceWithCount, ".*", ".*", ".*")}`), "Home still says what is New");
  await page.goto(`${origin}/app/s/${seed.almanac}`);
  await page.getByRole("heading", { name: listing.noNewItems }).waitFor();
  assert.equal(await page.locator("main .irow").count(), 0, "the source's own page hides what is Ignored, like every list");
  assert.match(await page.locator("main").innerText(), new RegExp(`${esc(listing.ignoredHidden.trim())}\\s*${esc(listing.showIgnored)}`), "and says so, with the way to see it, when everything the source has is Ignored");
  assert.equal(await page.getByText(listing.nothingHere).count(), 0, "it does not say there is nothing");
  await page.getByRole("button", { name: listing.showIgnored }).click();
  await page.locator("main .irow").first().waitFor();
  assert.deepEqual((await homeTitles(page, "main .irow .title")).sort(), almanac, "Show ignored has all of it");
  const found = await page.evaluate(async () => ((await (await fetch("/api/items?scope=all&filter=all_with_ignored&q=tides&limit=20", { headers: { accept: "application/json" } })).json()) as { items: { title: string }[] }).items.map((i) => i.title).sort());
  assert.deepEqual(found, almanac, "and a search finds it");
  const held = await page.evaluate(async (id) => ((await (await fetch(`/api/sources/${id}`, { headers: { accept: "application/json" } })).json()) as { itemCount: number }).itemCount, seed.almanac);
  assert.equal(held, 3, "the source counts what it holds");
  await page.goto(`${origin}/app/`);
  await page.getByRole("heading", { name: copy.words.home }).waitFor();
  step("a source followed from now has its backlog Ignored: off Home and out of the counts, found by search, and shown on its own page on request");

  // ---------- filters ----------
  await page.goto(`${origin}/app/c/${seed.reading}?filter=all`);
  await page.locator("main .irow").first().waitFor();
  await page.getByRole("button", { name: `Sources: ${copy.shell.sourceFilter.all}` }).click();
  await page.getByRole("menuitemcheckbox", { name: /Busy Wire/ }).click();
  await page.waitForURL(/[?&](without|source)=/); // whichever list is shorter: the sources left out, or the ones still on
  await page.getByRole("menuitemcheckbox", { name: /Busy Wire/, checked: false }).waitFor(); // the list stays open
  await page.keyboard.press("Escape");
  const listed = () => homeTitles(page, "main .irow .title");
  let without: string[] = [];
  await waitFor("Busy Wire to be left out", async () => { without = await listed(); return without.length >= 3 && without.every((t) => !t.startsWith("Wire story")); }, 10_000, 100).catch(() => undefined);
  assert.ok(without.length >= 3 && without.every((t) => !t.startsWith("Wire story")), `switching Busy Wire off leaves that source out (${without.join(", ")})`);
  await page.getByRole("button", { name: /^Sources: / }).click();
  await page.getByRole("menuitemradio", { name: copy.shell.sourceFilter.all }).click();
  await page.waitForURL((u) => !/[?&](without|source)=/.test(u.search));
  await page.getByRole("button", { name: /^Filter:/ }).click();
  await page.getByRole("menuitemradio", { name: copy.lib.listFilters.lengths.short }).click();
  await page.waitForURL(/length=short/);
  let short: string[] = [];
  await waitFor("the Short filter to narrow the list", async () => { short = await listed(); return short.includes("Medium note") && !short.includes("Long essay"); }, 10_000, 100).catch(() => undefined);
  assert.ok(short.includes("Medium note") && !short.includes("Long essay"), `Short keeps what takes up to five minutes (${short.join(", ")})`);
  step("switching a source off in a collection's Sources drop-down and the filter menu's Short length narrow its list");

  // ---------- a Basic filter ----------
  const bf = copy.dialogs.basicFilter;
  const openBasic = async () => {
    await page.goto(`${origin}/app/c/${seed.reading}?filter=all`);
    await page.locator("main .irow").first().waitFor();
    await page.getByRole("button", { name: "More for this collection" }).click();
    await page.getByRole("menuitem", { name: copy.words.basicFilter }).click();
    return page.getByRole("dialog");
  };
  let dialog = await openBasic();
  const group = (label: string) => dialog.getByRole("group", { name: label });
  await group(bf.dropLabel).getByLabel(bf.field).selectOption("category");
  await group(bf.dropLabel).getByRole("combobox", { name: `${bf.dropLabel}: ${bf.fields.category}` }).click();
  const value = group(bf.dropLabel).getByRole("listbox", { name: bf.fields.category }).getByRole("option");
  assert.equal(await value.count(), 1, "spellings that differ only in case are one category");
  assert.equal((await value.innerText()).replace(/\s+/g, " "), "Field Notes 2");
  await value.click();
  assert.equal(await value.getAttribute("aria-selected"), "true", "a picked category stays in the open list, marked");
  await page.keyboard.press("Escape");
  await group(bf.dropLabel).getByRole("listbox").waitFor({ state: "detached" });
  assert.equal(await dialog.count(), 1, "Esc closes the list and not the dialog");
  await group(bf.keepLabel).getByRole("textbox").fill("tides");
  await group(bf.keepLabel).getByRole("button", { name: copy.words.add }).click();
  for (const condition of ["Field Notes", "tides"]) await dialog.getByRole("button", { name: bf.removeCondition(condition) }).click({ trial: true });
  await dialog.getByRole("button", { name: copy.words.tryOnLatest(20) }).click();
  await dialog.getByRole("list", { name: copy.words.whatTheFilterWouldDo }).waitFor();
  await dialog.getByRole("button", { name: copy.words.turnOn }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("img", { name: copy.shell.sidebar.basicFilterOn }).waitFor();
  dialog = await openBasic();
  for (const condition of ["Field Notes", "tides"]) await dialog.getByRole("button", { name: bf.removeCondition(condition) }).click({ trial: true });
  await dialog.getByRole("button", { name: bf.removeFilter }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("img", { name: copy.shell.sidebar.basicFilterOn }).waitFor({ state: "detached" });
  step("a Basic filter is made of a category and a word, tried, turned on, shown in the sidebar and removed");
}

/** The e-ink display's Page down button counts as reading, however it is pressed. */
async function checkEinkPaging(browser: Browser, seed: Seed): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.clock.install();
  const reader = await context.newPage();
  await signIn(reader);
  await reader.getByRole("button", { name: SETTINGS }).first().click();
  await reader.getByRole("dialog").waitFor();
  await reader.locator("label.chk", { hasText: copy.words.eInkDisplay }).click();
  await reader.keyboard.press("Escape");
  await reader.goto(`${origin}/app/c/${seed.reading}?filter=all`);
  await reader.locator("main .irow").first().waitFor();
  await openItem(reader, "Medium note");
  const medium = seed.ids["Medium note"]!;
  const before = await progressOf(reader, medium);
  const down = reader.getByRole("group", { name: "Page through the article" }).getByRole("button", { name: pageNav.down });
  await down.focus();
  for (let i = 0; i < 3; i++) { await reader.keyboard.press("Enter"); await scrollIdle(reader, "#panel-body"); }
  await later(reader, 1600);
  let afterKeys = before;
  await waitFor("Page down to save progress", async () => { afterKeys = await progressOf(reader, medium); return afterKeys > before; }, 10_000, 100).catch(() => undefined);
  assert.ok(afterKeys > before, `Enter on Page down is paging the article (${before} to ${afterKeys})`);
  await down.evaluate((b) => (b as HTMLButtonElement).click());
  await down.evaluate((b) => (b as HTMLButtonElement).click());
  await scrollIdle(reader, "#panel-body");
  await later(reader, 1600);
  let afterClicks = afterKeys;
  await waitFor("a script's click on Page down to save progress", async () => { afterClicks = await progressOf(reader, medium); return afterClicks > afterKeys; }, 10_000, 100).catch(() => undefined);
  assert.ok(afterClicks > afterKeys, "so is a click a script or a screen reader makes");
  step("the e-ink Page down button counts as reading however it is pressed");
  await context.close();
}

/** Row action tips, the phone's drawer and the focus around it. */
async function checkTipsAndDrawer(browser: Browser, seed: Seed): Promise<void> {
  // Mouse hover and keyboard focus show a row action's name; a tap on a phone does not.
  const desk = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const deskPage = await desk.newPage();
  await signIn(deskPage);
  await deskPage.goto(`${origin}/app/c/${seed.reading}?filter=all`);
  const deskIgnore = deskPage.locator("main .irow").first().getByRole("button", { name: /^Ignore: / });
  await deskIgnore.hover();
  await deskPage.locator(".tip", { hasText: copy.words.ignore }).waitFor();
  await deskPage.mouse.move(0, 0);
  await deskPage.locator(".tip").waitFor({ state: "detached" });
  await deskIgnore.focus();
  await deskPage.keyboard.press("Shift+Tab");
  await deskPage.keyboard.press("Tab");
  await deskPage.locator(".tip", { hasText: copy.words.ignore }).waitFor();
  await desk.close();
  const phone = await browser.newContext({ viewport: { width: 412, height: 900 }, hasTouch: true, isMobile: true });
  await phone.clock.install();
  const phonePage = await phone.newPage();
  await signIn(phonePage);
  await checkAccountMenu(phonePage);
  await phonePage.goto(`${origin}/app/c/${seed.reading}?filter=all`);
  await phonePage.locator("main .irow").first().getByRole("button", { name: /^Ignore: / }).tap();
  await phonePage.getByText(copy.words.ignored, { exact: true }).waitFor();
  await later(phonePage, 1000); // whatever delay a tip waits for has passed
  assert.equal(await phonePage.locator(".tip").count(), 0, "a tap shows no tip next to the button: the undo toast says what happened");
  step("hover and keyboard focus name a row action in a tip; a tap on a phone leaves only the undo toast");
  // The open drawer covers the tab bar, so its foot (planUsage and Settings) sits at the drawer's bottom with no gap kept for the bar.
  await phonePage.getByRole("navigation", { name: "Main" }).getByRole("button", { name: copy.words.collections }).tap();
  await phonePage.locator(".side-foot .set").waitFor({ state: "visible" });
  await settledBox(phonePage, ".side");
  const foot = await phonePage.evaluate(() => {
    const side = document.querySelector(".side")!.getBoundingClientRect(), set = document.querySelector(".side-foot .set")!.getBoundingClientRect();
    return { gap: side.bottom - set.bottom };
  });
  assert.ok(foot.gap <= 20, `Settings sits at the bottom of the phone drawer (gap ${foot.gap}px)`);
  step("on a phone the drawer's Settings and planUsage sit at its bottom");
  // The phone drawer starts with Add source: the app's name and who is signed in sit in Home's top bar instead.
  assert.equal(await phonePage.locator("#side .brand").count(), 0, "the phone drawer has no logo row");
  assert.equal(await phonePage.locator("#side").getByText("Reader", { exact: true }).count(), 0, "the phone drawer does not repeat the account name");
  // The drawer takes focus, the page behind it can't be reached, Tab stays inside, and closing gives focus back to the tab that opened it.
  const inDrawer = () => phonePage.evaluate(() => !!document.activeElement?.closest("#side"));
  await phonePage.waitForFunction(() => !!document.activeElement?.closest("#side"));
  assert.equal(await phonePage.evaluate(() => document.activeElement?.getAttribute("data-fk")), "add", "the drawer opens with focus on Add source");
  for (const behind of [".stage", ".tabbar"]) assert.equal(await phonePage.locator(behind).evaluate((el) => (el as HTMLElement).inert), true, `${behind} is out of reach while the drawer is open`);
  for (let i = 0; i < 45; i++) { await phonePage.keyboard.press("Tab"); assert.equal(await inDrawer(), true, `Tab ${i + 1} stays in the drawer`); }
  for (let i = 0; i < 3; i++) { await phonePage.keyboard.press("Shift+Tab"); assert.equal(await inDrawer(), true, "Shift+Tab stays in the drawer"); }
  await phonePage.keyboard.press("Escape");
  await phonePage.locator('[data-drawer="open"]').waitFor({ state: "detached" });
  assert.equal(await phonePage.evaluate(() => (document.activeElement?.textContent ?? "").trim()), copy.words.collections, "closing the drawer gives focus back to the tab that opened it");
  for (const behind of [".stage", ".tabbar"]) assert.equal(await phonePage.locator(behind).evaluate((el) => (el as HTMLElement).inert), false, `${behind} works again`);
  await phonePage.getByRole("navigation", { name: "Main" }).getByRole("button", { name: copy.words.collections }).tap();
  await phonePage.getByRole("button", { name: "Close sidebar" }).tap();
  await phonePage.waitForFunction(() => !document.querySelector('[data-drawer="open"]'));
  assert.equal(await phonePage.evaluate(() => (document.activeElement?.textContent ?? "").trim()), copy.words.collections, "the drawer's Close button gives focus back the same way");
  step("on a phone the open drawer takes focus, shuts the page out, keeps Tab inside, and gives focus back when it closes");
  await phonePage.goto(`${origin}/app/`);
  await phonePage.locator(".bar .brand .who", { hasText: "Reader" }).waitFor({ state: "visible" });
  step("on a phone Home's top bar names the app and who is signed in, and the drawer leaves both out");
  await phone.close();
}

/** Drawing a page down on a touch screen refreshes it. The answers are the server's, with one title changed on the way to stand for news. */
async function checkPullToRefresh(browser: Browser, seed: Seed): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 412, height: 480 }, hasTouch: true, isMobile: true, serviceWorkers: "block" });
  await context.clock.install();
  const page = await context.newPage();
  await signIn(page);
  let asked = 0, revised = false, failing = false;
  let hold: Promise<void> | null = null;
  await page.route("**/api/items?**", async (route) => {
    asked++;
    if (hold) await hold;
    if (failing) return route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "Not now" } } });
    const res = await route.fetch();
    const text = await res.text();
    return route.fulfill({ response: res, body: revised ? text.replaceAll('"Medium note"', '"Medium note, revised"') : text });
  });
  const cdp = await context.newCDPSession(page);
  const drag = async (from: [number, number], to: [number, number], release = true) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from[0], y: from[1] }] });
    for (let i = 1; i <= 12; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / 12, y: from[1] + (to[1] - from[1]) * i / 12 }] });
    if (release) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const phase = () => page.locator(".ptr").getAttribute("data-phase");
  // A flung page coasts on after the finger is gone; back at the top means staying there.
  const toTop = () => waitFor("the page at rest at its top", async () => {
    await page.locator("#main").evaluate((el) => { el.scrollTop = 0; });
    await scrollIdle(page, "#main");
    return (await page.locator("#main").evaluate((el) => el.scrollTop)) === 0;
  }, 10_000, 100);
  const nothingAsked = async (what: string) => { const before = asked; await later(page, 500); assert.equal(asked, before, `${what} asks for nothing`); assert.notEqual(await phase(), "refreshing", what); };
  for (const [name, address] of [["Home", "/app/"], ["a collection", `/app/c/${seed.reading}?filter=all`]] as const) {
    revised = false;
    await page.goto(`${origin}${address}`);
    await page.locator("main .irow").first().waitFor();
    await settledBox(page, "#main");
    await drag([200, 120], [200, 180]); await nothingAsked(`${name}: a short pull`);
    await drag([300, 200], [60, 230]); await nothingAsked(`${name}: a sideways drag`);
    await drag([200, 120], [200, 380], false);
    assert.equal(await phase(), "ready", `${name}: the mark is down while the finger holds it`);
    revised = true;
    let release = () => {};
    hold = new Promise((r) => { release = r; });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.locator('.ptr[data-phase="refreshing"] .ptr-mark').waitFor();
    await later(page, 1500);
    assert.equal(await phase(), "refreshing", `${name}: the mark turns until the answer is there`);
    release(); hold = null;
    await page.locator('.ptr[data-phase="done"]').waitFor({ state: "attached" });
    if (name !== "Home") await page.getByText("Medium note, revised").first().waitFor();
    // Further down the page the same drag scrolls.
    await page.locator("#main").evaluate((el) => { el.scrollTop = 150; });
    await scrollIdle(page, "#main");
    assert.ok(await page.locator("#main").evaluate((el) => el.scrollTop) > 100, `${name} is long enough to scroll`);
    await drag([200, 120], [200, 240]); await nothingAsked(`${name}: a drag from further down`);
    await scrollIdle(page, "#main");
    assert.ok(await page.locator("#main").evaluate((el) => el.scrollTop) < 150, `${name}: it scrolls the page back up`);
    // Reading on still scrolls from the top.
    await toTop();
    await drag([200, 380], [200, 130]);
    await scrollIdle(page, "#main");
    assert.ok(await page.locator("#main").evaluate((el) => el.scrollTop) > 100, `${name}: a drag up from the top scrolls`);
  }
  await toTop();
  failing = true;
  await drag([200, 120], [200, 380]);
  await page.getByText("Not now").first().waitFor();
  await page.locator('.ptr[data-phase="idle"]').waitFor({ state: "attached" });
  assert.ok(await page.locator("main .irow").count() > 0, "a refresh that fails leaves the list as it was");
  failing = false;
  await page.route("**/api/bootstrap", (route) => route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "No PURSS now" } } }));
  await drag([200, 120], [200, 380]);
  await page.getByText("No PURSS now").first().waitFor();
  await page.locator('.ptr[data-phase="idle"]').waitFor({ state: "attached" });
  assert.ok(await page.locator("main .irow").count() > 0, "nor does one that can't read the PURSS itself take the app away");
  // The next page of a long list that fails leaves the list, and is not asked for over and over.
  await page.unroute("**/api/bootstrap");
  let pages = 0;
  await page.route("**/api/items?**", async (route) => {
    if (new URL(route.request().url()).searchParams.has("cursor")) { pages++; return route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "Not now" } } }); }
    const res = await route.fetch();
    return route.fulfill({ response: res, json: { ...await res.json() as object, nextCursor: "more" } });
  });
  await page.goto(`${origin}/app/c/${seed.reading}?filter=all`);
  await page.locator("main .irow").first().waitFor();
  await page.locator("#main").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await waitFor("the next page", () => pages > 0, 10_000, 100);
  await later(page, 5000);
  assert.equal(pages, 1, "a next page that failed waits for Show more");
  assert.ok(await page.locator("main .irow").count() > 0, "a next page that fails leaves the list");
  await page.getByRole("button", { name: copy.words.showMore }).click();
  await waitFor("Show more asking again", () => pages === 2, 10_000, 100);
  await context.close();
  step("on a touch screen, drawing Home or a collection down refreshes it; short, sideways and scrolled drags don't, and a failure says so");
}

/** Keyboard focus never falls to the page: after a row leaves its list, after Play here, a download, a chosen show and a basket made from Keep. */
async function checkFocus(browser: Browser, seed: Seed): Promise<void> {
  // ---------- focus after a row leaves its list, with reduced motion (rows leave at once) ----------
  const still = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const stillPage = await still.newPage();
  await signIn(stillPage);
  const activeRow = () => stillPage.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return { label: a?.getAttribute("aria-label") ?? null, inRow: !!a?.closest("main [data-item]"), tag: a?.tagName ?? null, inMain: !!a?.closest("main") && a !== document.body };
  });
  const rowItems = (name: string) => `.wb:has(h2 :text(${JSON.stringify(name)})) .irow`;
  await stillPage.goto(`${origin}/app/s/${seed.focus}`);
  await stillPage.locator("main .irow").first().waitFor();
  const ignoreOf = (title: string) => stillPage.locator("main .irow").getByRole("button", { name: `Ignore: ${title}`, exact: true });
  await ignoreOf("Focus note 2").focus();
  await stillPage.keyboard.press("Enter");
  await stillPage.waitForFunction(() => document.querySelectorAll("main .irow").length === 2);
  assert.deepEqual(await activeRow(), { label: "Ignore: Focus note 3", inRow: true, tag: "BUTTON", inMain: true }, "Ignore: focus moves to the same button on the next row");
  await ignoreOf("Focus note 3").focus();
  await stillPage.keyboard.press("Enter");
  await stillPage.waitForFunction(() => document.querySelectorAll("main .irow").length === 1);
  assert.deepEqual(await activeRow(), { label: "Ignore: Focus note 1", inRow: true, tag: "BUTTON", inMain: true }, "the last row leaving hands focus to the row before it");
  await ignoreOf("Focus note 1").focus();
  await stillPage.keyboard.press("Enter");
  await stillPage.waitForFunction(() => document.querySelectorAll("main .irow").length === 0);
  assert.equal((await activeRow()).tag, "H1", "the list emptied: focus is on its heading, not the page");
  step("with reduced motion, Ignore on a row keeps focus on a row that stays, or on the list's heading when none is left");
  await stillPage.goto(`${origin}/app/c/${seed.reading}?filter=new`);
  await stillPage.locator("main .irow").first().waitFor();
  const fresh = await stillPage.locator("main .irow").count();
  const first = stillPage.locator("main .irow").first();
  const firstTitle = (await first.locator(".title").innerText()).replace(/^New\.\s*/, "").trim();
  await first.locator("[data-act='open']").focus();
  await stillPage.keyboard.press("r");
  await stillPage.waitForFunction((n) => document.querySelectorAll("main .irow").length === n - 1, fresh);
  const afterR = await activeRow();
  assert.equal(afterR.inRow, true, `r on "${firstTitle}": focus is on a row that stays`);
  step("with reduced motion, the r shortcut on a row keeps focus on a row that stays");

  // A row on Home marked To read leaves its box for the To read row above (which then shows it): focus goes to a row that stays.
  await stillPage.goto(`${origin}/app/`);
  await stillPage.getByRole("heading", { name: copy.words.home }).waitFor();
  await stillPage.locator(`.wb h2:has(:text(${JSON.stringify(toRead)})) button`).click();
  await stillPage.locator(rowItems(toRead)).first().waitFor();
  const boxRow = stillPage.locator(".mod:not(.wb) .irow").filter({ has: stillPage.locator('button.tr[aria-pressed="false"]') }).first();
  const movedTitle = (await boxRow.locator(".title").innerText()).trim();
  await boxRow.getByRole("button", { name: `${workflow.toread}: ${movedTitle}`, exact: true }).focus();
  await stillPage.keyboard.press("Enter");
  await stillPage.waitForFunction((t) => ![...document.querySelectorAll(".mod:not(.wb) .irow .title")].some((e) => e.textContent?.trim() === t), movedTitle);
  const afterHome = await activeRow();
  assert.equal(afterHome.inMain, true, `To read on "${movedTitle}" in a Home box: focus is not on the page`);
  assert.equal(afterHome.inRow, true, "it is on a row that stays");
  await stillPage.waitForFunction(([t, row]) => [...document.querySelectorAll(".wb")].filter((w) => w.querySelector("h2")?.textContent?.includes(row))
    .some((w) => [...w.querySelectorAll(".irow .title")].some((e) => (e.textContent ?? "").trim().replace(/^New\.\s*/, "") === t)), [movedTitle, toRead] as const, { timeout: 5000 })
    .catch(() => assert.fail(`"${movedTitle}" did not appear in the To read row above`));
  step("a Home row marked To read leaves its box for the To read row above and focus goes to a row that stays");

  // Play here puts the platform's player where the button was, and focus goes with it.
  await stillPage.route("https://www.youtube-nocookie.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<p>player</p>" }));
  await stillPage.goto(`${origin}/app/s/${seed.channel}`);
  await stillPage.locator("main .irow").first().click();
  await stillPage.locator("#panel-in .p-title", { hasText: "Escher at work" }).waitFor();
  const playHere = stillPage.locator("#panel-in").getByRole("button", { name: "Play here: Escher at work" });
  await playHere.focus();
  await stillPage.keyboard.press("Enter");
  await stillPage.locator("#panel-in iframe").waitFor();
  await stillPage.waitForFunction(() => document.activeElement?.tagName === "IFRAME");
  assert.match(await stillPage.evaluate(() => document.activeElement?.getAttribute("title") ?? ""), new RegExp(esc(copy.components.videoEmbed.frameTitle("YouTube", copy.components.videoEmbed.player, "Escher at work"))), "Play here: focus is on the player, not the page");
  await stillPage.unroute("https://www.youtube-nocookie.com/**");
  step("after Play here focus moves to the player that replaced the button");
  await still.close();

  // ---------- search reaches past the first eight ----------
  const finder = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const findPage = await finder.newPage();
  await signIn(findPage);
  await findPage.keyboard.press("Control+k");
  const searchBox = findPage.getByRole("combobox");
  await searchBox.fill("wire");
  await findPage.getByRole("option", { name: new RegExp(esc(palette.showMore)) }).waitFor();
  assert.equal(await findPage.locator('.pal-list [role="option"][id^="po"]', { hasText: "Wire story" }).count(), 8, "the first answer is eight items");
  assert.match(await findPage.locator(".pal-foot").innerText(), new RegExp(`${esc(palette.count(7)).replace("7", "\\d+")}${esc(palette.soFar)}`), "the footer says there are more");
  for (let i = 0; i < 8; i++) await findPage.keyboard.press("ArrowDown");
  assert.equal(await findPage.getByRole("option", { name: new RegExp(esc(palette.showMore)) }).getAttribute("aria-selected"), "true", "the arrow keys reach Show more results");
  await findPage.keyboard.press("Enter");
  await findPage.waitForFunction(() => [...document.querySelectorAll('.pal-list [role="option"]')].filter((o) => o.textContent?.includes("Wire story")).length === 14);
  assert.equal(await findPage.locator('.pal-list [role="option"]', { hasText: "Wire story" }).count(), 14, "Enter loads the rest of the matches");
  assert.equal(await findPage.getByRole("option", { name: new RegExp(esc(palette.showMore)) }).count(), 0, "and there is nothing more to ask for");
  assert.equal(await findPage.evaluate(() => document.activeElement?.id), "pq", "the search box keeps focus");
  assert.equal(await findPage.getByRole("option", { name: /Wire story/ }).nth(8).getAttribute("aria-selected"), "true", "the highlight is on the first item that was added");
  step("search's Show more results is reached by the arrow keys, loads the rest by Enter, and leaves focus in the search box");
  await findPage.keyboard.press("Escape");

  // ---------- focus after a download, and after choosing a show in Add source ----------
  await findPage.goto(`${origin}/app/settings/data`);
  const download = findPage.waitForEvent("download");
  await findPage.getByRole("button", { name: copy.data.dataPage.exportSection.download }).click();
  await download;
  const savedExport = new RegExp(source(copy.data.dataPage.exportSection.saved, "purss-export\\S*", ".*"));
  await findPage.getByText(new RegExp(`^${savedExport.source}`)).waitFor();
  assert.notEqual(await findPage.evaluate(() => document.activeElement === document.body), true, "after the export is saved focus is not on the page");
  assert.match(await findPage.evaluate(() => document.activeElement?.textContent ?? ""), savedExport, "it is on what was saved, which is read out");
  await findPage.route("**/api/source-search/podcasts", (r) => r.fulfill({ json: { ok: true, query: "quiet harbour", hits: [{ name: "Quiet Harbour Radio", author: "Harbour Press", genre: "News", artworkUrl: null, feedUrl: "https://shows.example.test/quiet.xml" }] } }));
  await findPage.route("**/api/source-search/sites", (r) => r.fulfill({ json: { ok: true, query: "quiet harbour", hits: [{ name: "Quiet Harbour Press", description: "Harbour newspaper", address: "https://quietharbour.example.test/", site: "quietharbour.example.test", from: "wikidata" }] } }));
  await findPage.route("**/api/link-lookup", (r) => r.fulfill({ json: { ok: true, url: "https://shows.example.test/quiet.xml", candidates: [{ token: "tok_quiet", title: "Quiet Harbour Radio", kind: "feed", origin: "shows.example.test", via: "Posts feed", feedUrl: "https://shows.example.test/quiet.xml", siteUrl: null, cadence: "about 1 post a week", samples: [], summariesOnly: false, alreadyFollowingSourceId: null, privateWarning: null }] } }));
  // What the dialog says about how the person got to a lookup (the administrator's count of discovery routes by entry).
  const lookups: unknown[] = [];
  findPage.on("request", (req) => { if (req.method() === "POST" && new URL(req.url()).pathname === "/api/link-lookup") lookups.push(req.postDataJSON()); });
  await findPage.goto(`${origin}/app/`);
  await findPage.getByRole("button", { name: ADD_SOURCE }).first().click();
  await findPage.getByLabel(addSourceCopy.linkOrName).fill("quiet harbour");
  await findPage.getByRole("button", { name: addSourceCopy.search, exact: true }).click();
  await findPage.getByRole("button", { name: /Quiet Harbour Press/ }).waitFor();
  await findPage.getByRole("button", { name: /Quiet Harbour Radio/ }).click();
  await findPage.getByRole("radio", { name: /Quiet Harbour Radio/ }).waitFor();
  assert.deepEqual(lookups, [{ url: "https://shows.example.test/quiet.xml", entry: "podcast-search" }], "a show chosen from the name search is a lookup that says so");
  assert.equal(await findPage.evaluate(() => (document.activeElement as HTMLInputElement | null)?.type), "radio", "choosing a show puts focus on the feed that was found");
  step("after the export is saved and after a show is chosen in Add source (a name finds websites and shows), focus is on what the step shows");
  await findPage.keyboard.press("Escape");
  await findPage.unroute("**/api/link-lookup");
  await findPage.unroute("**/api/source-search/podcasts");
  await findPage.unroute("**/api/source-search/sites");

  // ---------- a basket made from an item's Keep menu: focus goes back to Keep, not to the page ----------
  await findPage.goto(`${origin}/app/c/${seed.reading}?filter=all`);
  await row(findPage, "Second essay").click();
  await findPage.locator("#panel-in .p-title", { hasText: "Second essay" }).waitFor();
  const panelKeep = findPage.locator("#panel-in").getByRole("button", { name: new RegExp(`^${esc(copy.words.keep)}`) }).first();
  await panelKeep.click();
  await findPage.getByRole("menuitem", { name: copy.words.newBasketMenu }).click();
  const basketDialog = findPage.getByRole("dialog", { name: copy.words.newBasket });
  await basketDialog.getByRole("textbox", { name: copy.words.name }).fill("Focus basket");
  await basketDialog.getByRole("button", { name: basketForm.create }).click();
  await basketDialog.waitFor({ state: "detached" });
  await findPage.waitForFunction(() => !!document.activeElement?.closest("#panel-in"));
  assert.equal(await findPage.evaluate(() => document.activeElement?.tagName), "BUTTON", "after the basket is made focus is back on the reader's Keep button");
  step("a basket made from an item's Keep menu returns focus to the Keep button");
  await finder.close();
}

/**
 * The corner's buttons (the account menu, Sign out on a shared computer, the bell) sit clear of what the page puts beside them: Customise, a
 * list's tools and the top bar's own parts, and, with the reading pane open, of the rows' buttons. The name is a long one (the display name is
 * stood in for in the browser: the layout depends only on its text) and the computer is a shared one, so every button is there.
 */
async function checkCornerRoom(browser: Browser, seed: Seed): Promise<void> {
  const LONG = "Alexandria Papadopoulos-Karamanlis";
  const cases = [
    { name: "desktop", viewport: { width: 1366, height: 860 }, text: "100" },
    { name: "desktop with larger text", viewport: { width: 1366, height: 860 }, text: "130" },
    { name: "tablet", viewport: { width: 820, height: 1000 }, text: "100" },
    { name: "phone", viewport: { width: 412, height: 900 }, text: "100", touch: true },
    { name: "phone with larger text", viewport: { width: 412, height: 900 }, text: "130", touch: true },
  ];
  // One sign-in on a shared computer; every case is that session in a browser of its own size.
  const first = await browser.newContext({ viewport: cases[0]!.viewport });
  await signIn(await first.newPage(), { shared: true });
  const session = await first.storageState();
  await first.close();
  for (const c of cases) {
    // The page is told the long name by a stand-in for the session answer, which the app's own service worker would bypass.
    const context = await browser.newContext({ viewport: c.viewport, storageState: session, serviceWorkers: "block", ...(c.touch ? { hasTouch: true, isMobile: true } : {}) });
    await context.addInitScript((size) => localStorage.setItem("purss:text-size", size), c.text);
    const page = await context.newPage();
    await page.route("**/api/session", async (route) => {
      const res = await route.fetch();
      const body = await res.json() as { account?: { displayName: string | null } };
      if (body.account) body.account.displayName = LONG;
      await route.fulfill({ response: res, json: body });
    });
    await page.goto(`${origin}/app/`);
    const crowded = () => page.evaluate(() => {
      const box = document.querySelector<HTMLElement>(".cbtns");
      if (!box) return ["no corner"];
      const r = box.getBoundingClientRect();
      const names = [...box.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim() || b.getAttribute("aria-label") || "");
      const out: string[] = [];
      const mainBox = document.getElementById("main")!.getBoundingClientRect();
      for (const el of document.querySelectorAll<HTMLElement>(".home-top > *, .phead > *, .bar > *, .ltools > *, main .irow .racts > *")) {
        if (el.closest(".cbtns")) continue;
        let e = el.getBoundingClientRect();
        if (!e.width || !e.height) continue;
        if (el.closest("main")) {
          // What the page has scrolled out of view is clipped by the page, so only its visible part can be covered.
          e = new DOMRect(e.left, Math.max(e.top, mainBox.top), e.width, Math.min(e.bottom, mainBox.bottom) - Math.max(e.top, mainBox.top));
          if (e.height <= 0) continue;
        }
        if (e.left < r.right - 0.5 && e.right > r.left + 0.5 && e.top < r.bottom - 0.5 && e.bottom > r.top + 0.5) out.push(`${el.className || el.tagName} (${(el.textContent ?? "").trim().slice(0, 24)}) under ${names.join(" / ")}`);
      }
      return out;
    });
    const name = (await page.locator(".cbtns .bar-acct").first().getAttribute("aria-label")) ?? "";
    assert.match(name, /Alexandria Papadopoulos-Karamanlis/, `${c.name}: the account button carries the long name`);
    assert.equal(await page.locator(".cbtns").getByRole("button", { name: copy.words.signOut, exact: true }).count(), 1, `${c.name}: Sign out is offered on a shared computer`);
    // The page's own start: Home.
    await page.getByRole("heading", { name: copy.words.home }).waitFor();
    await page.locator(".mod").first().waitFor();
    await settledBox(page, "#main");
    assert.deepEqual(await crowded(), [], `${c.name}: Home's heading and Customise clear of the corner`);
    // A list page: its tools.
    await page.goto(`${origin}/app/c/${seed.reading}?filter=all`);
    await page.locator("main .irow").first().waitFor();
    await settledBox(page, "#main");
    assert.deepEqual(await crowded(), [], `${c.name}: a list's tools and rows clear of the corner`);
    if (c.viewport.width >= 1200) {
      // With the reading pane open the list column is narrow: scrolled or not, no row button is under the corner.
      await row(page, "Medium note").click();
      await page.locator("#panel-in .p-title", { hasText: "Medium note" }).waitFor();
      await settledBox(page, "#main");
      await settledBox(page, "aside.panel");
      assert.deepEqual(await crowded(), [], `${c.name}: with the reading pane open the corner covers no row`);
      await page.evaluate(() => { const m = document.getElementById("main")!; m.scrollTo({ top: 140 }); });
      await scrollIdle(page, "#main");
      assert.deepEqual(await crowded(), [], `${c.name}: and none after scrolling the list`);
      const strip = await page.evaluate(() => ({ corner: document.querySelector(".cbtns")!.getBoundingClientRect().bottom, main: document.getElementById("main")!.getBoundingClientRect().top }));
      assert.ok(strip.corner <= strip.main + 1, `${c.name}: the list starts below the corner's buttons (${strip.corner} <= ${strip.main})`);
    }
    await context.close();
    step(`${c.name}: the account button, Sign out and the bell clear the page's own controls`);
  }
}

/** A hosted account on the Free plan with four of its five collections: what the page says at the limit. */
async function checkPlanLimit(browser: Browser, seed: Seed): Promise<void> {
  const newCollectionCopy = copy.dialogs.collections.newCollection;
  const settingsTitle = copy.words.settings;
  const yourPlanFree = copy.account.planTab.yourPlan(common.plans.free);
  /** What the Free plan says at 5 of 5 collections: before the form, and under Add source's choice. */
  const NOTE = copy.lib.planLimits.collectionLimit(common.plans.free, plural(5, copy.words.collectionLower), 5, copy.lib.planLimits.toMore);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await signIn(page, { email: seed.limitedEmail });

  // ---------- the server refuses after all: the reason is shown and has focus ----------
  const refused = server.api.plans.collectionsLimit("5", server.api.plans.toMore);
  await page.route("**/api/collections", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 403, json: { error: { code: "plan_limit", message: refused } } })
    : route.continue());
  await page.locator("#side").getByRole("button", { name: copy.words.newCollection }).click();
  const dialog = page.getByRole("dialog", { name: copy.words.newCollection });
  await dialog.getByRole("textbox", { name: copy.words.name }).fill("Fifth");
  await dialog.getByRole("button", { name: newCollectionCopy.create }).click();
  const alert = dialog.getByRole("alert");
  await alert.waitFor();
  assert.equal(await alert.innerText(), refused);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("role")), "alert", "the refusal has focus, so it is read out and in view");
  await page.keyboard.press("Escape");
  await page.unroute("**/api/collections");
  step("a refused new collection shows why, and focus is on the message rather than the page");

  // ---------- all five made: the limit is said before the form ----------
  await page.locator("#side").getByRole("button", { name: copy.words.newCollection }).click();
  await dialog.getByRole("textbox", { name: copy.words.name }).fill("Fifth");
  await dialog.getByRole("button", { name: newCollectionCopy.create }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator("#side").getByText("Fifth", { exact: true }).waitFor();
  await page.locator("#side").getByRole("button", { name: copy.words.newCollection }).click();
  await dialog.waitFor();
  assert.equal((await dialog.locator(".dlg-b").innerText()).replace(/\s+/g, " ").trim(), NOTE, "the plan's wording, instead of the form");
  assert.equal(await dialog.getByRole("textbox").count(), 0, "no name to fill in for a collection that can't be made");
  await dialog.getByRole("button", { name: copy.words.seePlans }).click();
  await page.getByRole("dialog", { name: settingsTitle }).getByText(yourPlanFree).waitFor();
  await page.keyboard.press("Escape");
  step("at the limit, New collection says so before asking for a name, and links to the plan");

  // ---------- Add source ----------
  await page.route("**/api/link-lookup", (route) => route.fulfill({ json: { ok: true, url: "https://shows.example.test/quiet.xml", candidates: [{ token: "tok_quiet", title: "Quiet Harbour Radio", kind: "feed", origin: "shows.example.test", via: "Posts feed", feedUrl: "https://shows.example.test/quiet.xml", siteUrl: null, cadence: "about 1 post a week", samples: [], summariesOnly: false, alreadyFollowingSourceId: null, privateWarning: null }] } }));
  await page.getByRole("button", { name: ADD_SOURCE }).first().click();
  await page.getByLabel(addSourceCopy.linkOrName).fill("https://shows.example.test/quiet.xml");
  await page.getByRole("button", { name: addSourceCopy.find, exact: true }).click();
  const choice = page.locator("#as-col");
  await choice.waitFor();
  assert.equal(await choice.locator("option", { hasText: copy.words.newCollectionMenu }).isDisabled(), true, "a new collection can't be chosen");
  assert.match(await choice.locator("option", { hasText: copy.words.newCollectionMenu }).innerText(), new RegExp(escapeRe(addSourceCopy.limitReached.trim())));
  assert.ok(await page.getByRole("dialog", { name: copy.words.addSource }).getByText(NOTE).isVisible(), "the plan's words are under the choice");
  await page.getByRole("dialog", { name: copy.words.addSource }).getByRole("button", { name: copy.words.seePlans }).click();
  await page.getByRole("dialog", { name: settingsTitle }).getByText(yourPlanFree).waitFor();
  step("at the limit, Add source's New collection… choice is unavailable, with the plan's words and a link under it");
  await context.close();
}

async function main(): Promise<void> {
  const seed = prepare();
  api.start(env);
  await api.ready(origin);
  step("API started on its own port and data with a seeded library");

  const browser = await chromium.launch();
  try {
    await checkReadingProgress(browser, seed);
    await checkEinkPaging(browser, seed);
    await checkTipsAndDrawer(browser, seed);
    await checkPullToRefresh(browser, seed);
    await checkFocus(browser, seed);
    await checkCornerRoom(browser, seed);
    await checkPlanLimit(browser, seed);
  } catch (err) {
    await failureShot(current, "home");
    console.error(`[api log]\n${api.log.slice(-1500)}`);
    throw err;
  } finally {
    await browser.close();
  }
}

await journey("Home journey", main, async () => {
  await api.stop();
  removeWork(work);
});
