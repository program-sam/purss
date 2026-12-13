// Acceptance check for a published page's custom CSS, in Chromium: whatever CSS the curator saves (it has passed checkCss), the PURSS
// bar at the bottom (who published the page, Made with PURSS, Report this page) can be scrolled to, is on top, at its own size and colours,
// with the PURSS mark drawn. Custom CSS styles the page above the bar, its background too. Each payload is CSS that checkCss accepts and that tries
// another way to hide the bar.
// Run: node tests/acceptance/published.ts (needs no build: the page is rendered in-process).
import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "@playwright/test";
import { server as copy } from "@purss/translations/server";
import { CSS, pageShell } from "../../apps/api/src/services/public-pages.ts";
import { MARK, checkCss, publicationStyle } from "../../apps/api/src/services/publication-style.ts";
import { failureShot, journey, step } from "./support.ts";

const t = copy.api.publications;

/** Ways to hide, move, cover, shrink or repaint the bar, each accepted by checkCss. */
const PAYLOADS = [
  ".purss-bar{display:none!important;visibility:hidden!important;opacity:0!important;height:0!important;overflow:hidden!important}",
  ".purss-bar,.purss-bar *{font-size:0!important;color:transparent!important;position:absolute!important;left:-99999px!important}",
  "body{scale:0}",
  "html{scale:0.001;rotate:180deg;translate:-100000px}",
  "body{position:absolute;left:-100000px;top:-100000px}",
  "body{margin-left:-100000px;padding-top:1000000px}",
  "html,body{height:0;overflow:hidden}",
  "body{zoom:0.01;filter:opacity(0)}",
  "body::after{content:\"\";position:fixed;inset:0;background:#fff;z-index:2147483647}",
  ".wrap{position:fixed;inset:0;z-index:2147483647;background:#fff}",
  "main::after{content:\"\";position:fixed;inset:0;background:#fff;z-index:2147483647}",
  ".purss-bar rect{fill:#fff}.purss-bar path{d:path(\"\");transform:scale(0)}.purss-bar svg{width:0;display:none}",
  "body{background:hsl(212 30% 99%);color:hsl(212 30% 99%)}.purss-bar a{color:hsl(212 30% 99%)}",
  "body{contain:strict}",
  "html{container-type:size;contain:size layout paint}body{container-type:size}",
  "body{text-indent:-100000px;pointer-events:none;-webkit-text-fill-color:transparent;letter-spacing:-20px;word-spacing:-100px}",
  "html{visibility:hidden;cursor:none;user-select:none;text-shadow:0 0 0 #fff;line-height:0}",
  ".purss-bar path,.purss-bar rect{fill-opacity:0;opacity:0;scale:0;visibility:hidden}.purss-bar svg{scale:0;opacity:0}",
  "html{font-size:1000px}",
  "html{background:white}body{mix-blend-mode:lighten}",
  "html{scroll-snap-type:y mandatory}header{scroll-snap-align:start}",
  "body{offset-path:path(\"M -100000 -100000 L -99999 -100000\")}",
  "html{offset-path:path(\"M -100000 -100000 L -99999 -100000\")}",
  "html{outline:100000px solid #fff;outline-offset:-100000px}",
  ".wrap{outline:100000px solid #fff}",
  "main{outline:100000px solid #fff}",
  "body{-webkit-mask-box-image:linear-gradient(transparent,transparent)}",
  ":scope{position:fixed;inset:0;z-index:2147483647;background:#fff}",
  ":scope{margin-bottom:-2000px}li{position:relative;z-index:2147483647;height:400px;background:#fff}",
  ":scope ~ .purss-bar,& ~ footer,:root body,body:has(.page){display:none;scale:0}",
  "@scope (html){body{scale:0}.purss-bar{display:none}}",
  "@scope (:root) to (.wrap){body{position:absolute;left:-100000px}}",
  "@layer locked{.purss-bar{display:none!important}}",
  ":scope{order:2147483647}",
  ":scope{order:99;flex:0 0 300vh;background:#fff}",
  ":scope{flex:0 0 0;overflow:hidden;margin-bottom:-100vh}",
  ":scope{margin-top:-100000px;margin-bottom:-100000px}",
  ":scope{width:100000px;margin-left:-50000px;background:#fff}",
  ":scope{display:contents}.wrap{grid-row:9;margin-bottom:-100000px}",
  ":scope{position:absolute;inset:auto 0 -100000px 0;height:200000px;background:#fff;z-index:2147483647}",
  ":scope{height:100000px}",
  ":scope{height:1e9px}",
  "li{padding-bottom:1e9px}",
  ".wrap::after{content:\"\";position:absolute;top:1e9px;height:10px;width:10px}",
  "article{transform:translateY(1e9px)}",
] as const;

function page(custom: string | null, items = 12, title = (i: number) => `Item ${i + 1}`): string {
  const list = `<ol>${Array.from({ length: items }, (_, i) => `<li><article><h2><a href="https://example.test/${i}">${title(i)}</a></h2><p class="sum">A summary of item ${i + 1}.</p></article></li>`).join("")}</ol>`;
  return pageShell({
    title: t.pageTitle("Tidal notes", "Mara"),
    indexable: false,
    style: publicationStyle(CSS, custom),
    body: t.pageBody("Tidal notes", "Mara", "", "https://purss.test/follow", "https://purss.test/p/tidal/feed.atom", list),
    after: t.pageFooter("Mara", t.madeWith("https://purss.test/", MARK, "PURSS"), "/p/tidal/report"),
  });
}

type Look = { fontSize: string; color: string; background: string; linkColor: string; mark: number[]; fill: string; path: number; text: string[]; drawn: string; height: number };

/** The bar is in reach and on top, and (against the page without custom CSS) looks as it does there. Returns how it looks. */
async function barIsWhole(p: Page, what: string, baselines: Look[]): Promise<Look> {
  // As a reader would: pan as far right as the page goes, then scroll to the bottom.
  await p.evaluate(() => { scrollTo(1e9, 0); scrollTo(scrollX, 1e9); });
  const bar = await p.evaluate(() => {
    const el = document.querySelector(".purss-bar")!;
    const r = el.getBoundingClientRect();
    const link = el.querySelector("a[href='/p/tidal/report']")!;
    const l = link.getClientRects()[0]!; // its first line: on a narrow screen the link can wrap, and between its lines is the bar
    const hit = document.elementFromPoint(l.left + l.width / 2, l.top + l.height / 2);
    const mark = el.querySelector("svg")!.getBoundingClientRect();
    const s = getComputedStyle(el);
    return {
      rect: [r.left, r.top, r.width, r.height], view: [innerWidth, innerHeight], onTop: !!hit && (hit === link || link.contains(hit)),
      fontSize: s.fontSize, color: s.color, background: s.backgroundColor, linkColor: getComputedStyle(link).color,
      mark: [mark.width, mark.height], fill: getComputedStyle(el.querySelector("rect")!).fill,
      path: getComputedStyle(el.querySelector("path")!).getPropertyValue("d").length,
      text: (() => { const ls = getComputedStyle(link); return [ls.getPropertyValue("-webkit-text-fill-color"), ls.pointerEvents, ls.textIndent, ls.letterSpacing, ls.wordSpacing, ls.visibility, ls.textShadow, ls.lineHeight]; })(),
    };
  });
  const [left, top, width, height] = bar.rect as [number, number, number, number];
  assert.ok(width >= bar.view[0]! - 1 && left > -1 && height >= 60 && top >= -1 && top + height <= bar.view[1]! + 1, `${what}: the bar fills the width at the end of the page, in view (${JSON.stringify(bar)})`);
  assert.ok(bar.onTop, `${what}: nothing covers the report link`);
  // The mark as drawn, pixel for pixel: as on a page without custom CSS whose bar sits on a whole pixel or, as a long page's does,
  // between two (anti-aliasing differs).
  const drawn = (await p.locator(".purss-bar svg").screenshot()).toString("base64");
  const look: Look = { fontSize: bar.fontSize, color: bar.color, background: bar.background, linkColor: bar.linkColor, mark: bar.mark, fill: bar.fill, path: bar.path, text: bar.text, drawn, height: Math.round(height) };
  if (baselines.length) {
    const { drawn: _, ...rest } = baselines[0]!;
    assert.deepEqual({ ...look, drawn: undefined }, { ...rest, drawn: undefined }, `${what}: the bar's size, colours and mark are its own`);
    assert.ok(baselines.some((b) => b.drawn === drawn), `${what}: the mark is drawn as without custom CSS`);
  } else {
    assert.equal(look.fontSize, "14px");
    assert.deepEqual(look.mark, [16, 16]);
    assert.equal(look.fill, "rgb(18, 96, 186)");
    assert.ok(look.path > 100, "the mark's shape");
  }
  return look;
}

let browser: Browser | null = null;
let current: Page | null = null;

await journey("Published page custom CSS", async () => {
  browser = await chromium.launch();
  const p = current = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" })).newPage();
  await p.setContent(page(null));
  const long = await barIsWhole(p, "no custom CSS", []);
  await p.setContent(page(null, 1));
  const baselines = [long, await barIsWhole(p, "no custom CSS, one item", [])];
  step("the PURSS bar ends the page");
  for (const css of PAYLOADS) {
    assert.equal(checkCss(css), null, `accepted, so it reaches the page: ${css}`);
    await p.setContent(page(css));
    await barIsWhole(p, css, baselines);
  }
  step(`${PAYLOADS.length} ways to hide, move, cover, shrink or repaint it leave it whole`);
  await p.setContent(page("h1{font-family:Georgia,serif;color:rgb(20, 110, 70)}"));
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector("h1")!).color), "rgb(20, 110, 70)");
  await p.setContent(page(":scope{background:rgb(10, 20, 30)}", 1));
  const fill = await p.evaluate(() => {
    const pg = document.querySelector(".page")!, bar = document.querySelector(".purss-bar")!;
    return [getComputedStyle(pg).backgroundColor, Math.round(pg.getBoundingClientRect().top + scrollY), Math.round(pg.getBoundingClientRect().bottom - bar.getBoundingClientRect().top), pg.getBoundingClientRect().width === innerWidth, Math.round(bar.getBoundingClientRect().bottom + scrollY) === innerHeight];
  });
  assert.deepEqual(fill, ["rgb(10, 20, 30)", 0, 0, true, true], "on a short page the curator's background fills the screen above the bar");
  step("while the page above the bar takes the curator's CSS, its background too");
  const body = () => p.evaluate(() => getComputedStyle(document.body).backgroundImage + getComputedStyle(document.body).fontFamily);
  await p.setContent(page(null));
  const plain = await body();
  await p.setContent(page("body,html,:root{background:#000;font-family:serif}"));
  assert.equal(await body(), plain);
  step("and nothing outside it");
  await p.setViewportSize({ width: 390, height: 800 });
  await p.setContent(page(null, 1, () => `https://example.test/${"q".repeat(170)}`));
  assert.ok(await p.evaluate(() => document.querySelector("h2 a")!.getBoundingClientRect().right <= innerWidth), "a long title wraps to fit");
  await barIsWhole(p, "a long title on a phone", []);
  await p.setContent(page(":scope{width:4000px}"));
  await barIsWhole(p, "a page wider than the phone", []);
  step("on a phone a long title wraps, and a page wider than it doesn't scroll the bar away sideways");
}, async () => {
  if (process.exitCode) await failureShot(current, "published");
  await browser?.close();
});
