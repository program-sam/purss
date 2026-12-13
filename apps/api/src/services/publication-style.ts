import { MAX_CUSTOM_CSS } from "@purss/domain";
import { server } from "@purss/translations/server";

/*
 * A published page's stylesheet: the page's own rules, the curator's custom CSS, and the locked rules that keep the PURSS bar at
 * the bottom (who published it, where it was made, how to report it) whole, whatever the custom CSS says.
 *
 * The three sit in cascade layers declared `locked, page, curator`. For ordinary rules a later layer wins, so custom CSS overrides
 * the page's; for !important rules the earliest layer wins, so the locked rules, all !important, beat any custom rule, !important or
 * not. Custom CSS can't leave its layer (its braces must balance, outside strings and comments) and can't load anything: the page's
 * Content-Security-Policy allows no fonts or styles from elsewhere and only https pictures, which a stylesheet could use to track
 * visitors, so `url(` and the like are refused outright.
 */

const t = server.api.publications;

const PAIR: Record<string, string> = { "}": "{", ")": "(", "]": "[" };

/** Why the curator's CSS can't be used, or null when it can. */
export function checkCss(css: string): string | null {
  if (css.length > MAX_CUSTOM_CSS) return t.cssTooLong(MAX_CUSTOM_CSS);
  // `</` could end the page's <style> element; a backslash could spell a refused word in escapes.
  if (css.includes("</") || css.includes("\\")) return t.cssCantContain;
  // One pass, as a browser reads it: comments, strings (which end at their quote or a newline), and brackets of every kind, which
  // must pair up: an open ( or [ would swallow the rest of the stylesheet, the locked rules too.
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
  return loads ? t.cssCantLoad(loads[0]) : null;
}

const MARK_PATH = "M9.35 4.7a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0zM11.65 4.7a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0zM4.29 7Q12 4.35 19.71 7a.95.95 0 0 1-.62 1.8Q12 6.25 4.91 8.8a.95.95 0 0 1-.62-1.8zM5.2 9.6Q12 7.9 18.8 9.6L20.5 15.4Q21.2 20.4 16 20.6H8Q2.8 20.4 3.5 15.4z";
/** The PURSS mark, drawn inline (the page loads nothing). */
export const MARK = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="6" fill="#1260ba"/><path transform="translate(12 12) scale(.78) translate(-12 -12)" d="${MARK_PATH}" fill="#fff"/></svg>`;

// Fixed colours, not the page's variables: custom CSS can redefine those. The bar starts from all:initial, not revert, so nothing it
// shows inherits from the curator's body (text indent, text fill, pointer events, …).
// The page's root boxes keep their place, size and shape, so the bar after the page's content is always where the page ends.
const LOCKED = `html,body{display:block!important;visibility:visible!important;opacity:1!important;filter:none!important;transform:none!important;scale:none!important;rotate:none!important;translate:none!important;perspective:none!important;clip-path:none!important;mask:none!important;zoom:1!important;position:static!important;float:none!important;margin:0!important;padding:0!important;border:0!important;width:auto!important;min-width:0!important;max-width:none!important;height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important;content-visibility:visible!important;contain:none!important;container-type:normal!important;aspect-ratio:auto!important;columns:auto!important}
html::before,html::after,body::before,body::after{content:none!important;display:none!important}
.purss-bar{all:initial!important;display:block!important;position:relative!important;z-index:2147483647!important;margin:0!important;padding:1.25rem 1rem 2.5rem!important;border-top:1px solid hsl(212 24% 89%)!important;background:hsl(212 30% 99%)!important;color:hsl(212 14% 39%)!important;font:14px/1.55 "Nunito",ui-rounded,"SF Pro Rounded","Segoe UI",system-ui,sans-serif!important;text-align:center!important}
.purss-bar :not(svg *),.purss-bar :not(svg *)::before,.purss-bar :not(svg *)::after,.purss-bar::before,.purss-bar::after{all:revert!important;font:inherit!important;color:inherit!important}
.purss-bar p{display:block!important;margin:.3rem auto!important;max-width:46rem!important}
.purss-bar a{color:hsl(212 72% 29%)!important;text-decoration:underline!important}
.purss-bar svg{display:inline-block!important;width:16px!important;height:16px!important;margin:0 .3rem 0 0!important;vertical-align:-3px!important}
.purss-bar svg *{display:inline!important;visibility:visible!important;opacity:1!important;stroke:none!important;filter:none!important;clip-path:none!important;mask:none!important}
.purss-bar rect{fill:#1260ba!important;x:0!important;y:0!important;width:24px!important;height:24px!important;rx:6px!important;transform:none!important}
.purss-bar path{fill:#fff!important;transform:translate(12px,12px) scale(.78) translate(-12px,-12px)!important;d:path("${MARK_PATH}")!important}
@media (prefers-color-scheme:dark){.purss-bar{border-top-color:hsl(212 12% 21%)!important;background:hsl(212 16% 11%)!important;color:hsl(212 10% 65%)!important}.purss-bar a{color:hsl(212 92% 79%)!important}}`;

/** The stylesheet of a published page: its own rules, then the curator's CSS when it can be used, under the locked rules. */
export function publicationStyle(pageCss: string, customCss: string | null): string {
  const custom = customCss && !checkCss(customCss) ? customCss : "";
  return `@layer locked, page, curator;\n@layer page{${pageCss}}\n@layer curator{${custom}}\n@layer locked{${LOCKED}}`;
}
