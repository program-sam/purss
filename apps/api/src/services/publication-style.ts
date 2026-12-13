import { MAX_CUSTOM_CSS } from "@purss/domain";
import { server } from "@purss/translations/server";

/*
 * A published page's stylesheet: the page's own rules, the curator's custom CSS, and the locked rules of the PURSS bar at the bottom
 * (who published it, where it was made, how to report it).
 *
 * Custom CSS styles the page above the bar: it sits in `@scope (.page)`, the box that fills the screen above the bar, so its rules
 * reach that box (its background too) and what is in it, never the page's root boxes or the bar after it. The box sits in one of
 * the page's own (.screen), which no margin of the box can shrink below nothing and which clips it at a million pixels, well short of
 * the height browsers stop scrolling at, so the bar always comes after it, in reach. The three sit in cascade
 * layers declared `locked, page, curator`: a later layer wins for ordinary rules, so custom CSS overrides the page's; the earliest
 * wins for !important ones, so the bar's locked rules are a second guard. Custom CSS can't leave its scope or layer (its braces must
 * balance, outside strings and comments) and can't load anything: the page's Content-Security-Policy allows no fonts or styles from
 * elsewhere and only https pictures, which a stylesheet could use to track visitors, so `url(` and the like are refused outright.
 */

const t = server.api.publications;

const PAIR: Record<string, string> = { "}": "{", ")": "(", "]": "[" };

/** Why the curator's CSS can't be used, or null when it can. */
export function checkCss(css: string): string | null {
  if (css.length > MAX_CUSTOM_CSS) return t.cssTooLong(MAX_CUSTOM_CSS);
  // `</` could end the page's <style> element; a backslash could spell a refused word in escapes.
  if (css.includes("</") || css.includes("\\")) return t.cssCantContain;
  // One pass, as a browser reads it: comments, strings (which end at their quote or a newline), and brackets of every kind, which
  // must pair up: an open ( or [ would swallow the rest of the stylesheet, the scope's end and the locked rules too.
  let plain = "";
  const open: string[] = [];
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (ch === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2);
      if (close < 0) return t.cssCommentOpen;
      i = close + 1;
      plain += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== ch && !"\n\r\f".includes(css[j]!)) j++;
      if (css[j] !== ch) return t.cssStringOpen;
      plain += css.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") open.push(ch);
    else if (ch === "}" || ch === ")" || ch === "]") { if (open.pop() !== PAIR[ch]) return t.cssBrackets; }
    plain += ch;
  }
  if (open.length) return t.cssBrackets;
  const loads = /\b(?:url|image-set|image|cross-fade|element|src|expression)\s*\(|@(?:import|font-face|namespace|charset)\b|-moz-binding|behavior\s*:/i.exec(plain);
  if (loads) return t.cssCantLoad(loads[0]);
  // These reach past the page's scope: @property re-registers the page's own variables, @page adds to every printed page.
  const global = /@(?:property|page)\b/i.exec(plain);
  return global ? t.cssCantUse(global[0]) : null;
}

const MARK_PATH = "M9.35 4.7a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0zM11.65 4.7a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0zM4.29 7Q12 4.35 19.71 7a.95.95 0 0 1-.62 1.8Q12 6.25 4.91 8.8a.95.95 0 0 1-.62-1.8zM5.2 9.6Q12 7.9 18.8 9.6L20.5 15.4Q21.2 20.4 16 20.6H8Q2.8 20.4 3.5 15.4z";
/** The PURSS mark, drawn inline (the page loads nothing). */
export const MARK = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="6" fill="#1260ba"/><path transform="translate(12 12) scale(.78) translate(-12 -12)" d="${MARK_PATH}" fill="#fff"/></svg>`;

// Fixed colours, not the page's variables, and all:initial, so the bar takes nothing from the page around it.
const LOCKED = `.purss-bar{all:initial!important;display:block!important;position:relative!important;z-index:2147483647!important;margin:0!important;padding:20px 16px 40px!important;border-top:1px solid hsl(212 24% 89%)!important;background:hsl(212 30% 99%)!important;color:hsl(212 14% 39%)!important;font:14px/22px "Nunito",ui-rounded,"SF Pro Rounded","Segoe UI",system-ui,sans-serif!important;text-align:center!important}
.purss-bar :not(svg *),.purss-bar :not(svg *)::before,.purss-bar :not(svg *)::after,.purss-bar::before,.purss-bar::after{all:revert!important;font:inherit!important;color:inherit!important}
.purss-bar p{display:block!important;margin:5px auto!important;max-width:736px!important}
.purss-bar a{color:hsl(212 72% 29%)!important;text-decoration:underline!important}
.purss-bar svg{display:inline-block!important;width:16px!important;height:16px!important;margin:0 5px 0 0!important;vertical-align:-3px!important}
.purss-bar svg *{all:initial!important;display:inline!important}
.purss-bar rect{fill:#1260ba!important;x:0!important;y:0!important;width:24px!important;height:24px!important;rx:6px!important;transform:none!important}
.purss-bar path{fill:#fff!important;transform:translate(12px,12px) scale(.78) translate(-12px,-12px)!important;d:path("${MARK_PATH}")!important}
@media (prefers-color-scheme:dark){.purss-bar{border-top-color:hsl(212 12% 21%)!important;background:hsl(212 16% 11%)!important;color:hsl(212 10% 65%)!important}.purss-bar a{color:hsl(212 92% 79%)!important}}`;

/** The stylesheet of a published page: its own rules, then the curator's CSS, when it can be used, scoped to the page above the bar. */
export function publicationStyle(pageCss: string, customCss: string | null): string {
  const custom = customCss && !checkCss(customCss) ? customCss : "";
  return `@layer locked, page, curator;\n@layer page{${pageCss}}\n@layer curator{@scope (.page){${custom}}}\n@layer locked{${LOCKED}}`;
}
