import { useCallback, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Preferences } from "@purss/domain";
import { patch } from "../api/client.ts";
import type { PreferencePatch } from "./prefs-save.ts";
import { savePreferences } from "./prefs-save.ts";
import { sameSession } from "./session-change.ts";
import { useToasts } from "./toasts.tsx";
import { writeVisualHint } from "./ui-store.ts";
import { useDisplayMode } from "../lib/display.ts";

/** The page background in each theme (packages/ui tokens), for the browser's title bar. Keep in step with index.html and the manifest. */
const THEME_COLOR = { light: "#fcfcfd", dark: "#181c21", eink: "#ffffff" };

export type { PreferencePatch } from "./prefs-save.ts";

/** Save preferences on the account; see `savePreferences`. */
export function useSavePreferences() {
  const qc = useQueryClient();
  const { toast } = useToasts();
  return useCallback((change: PreferencePatch) => {
    const sameAccount = sameSession();
    return savePreferences(qc, change, { patch: (c) => patch<Preferences>("/api/preferences", c), toast: (message) => toast(message, { tone: "error" }), sameSession: sameAccount });
  }, [qc, toast]);
}

/** Reflect theme, skin, density and the fresh/count switches on the document. An e-ink display is always light. */
export function useApplyAppearance(prefs: Preferences): void {
  const eink = useDisplayMode() === "eink";
  useEffect(() => {
    const root = document.documentElement;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = !eink && (prefs.theme === "dark" || (prefs.theme === "system" && mq.matches));
      root.dataset.theme = dark ? "dark" : "light";
      // The browser's or the installed app's title bar follows the chosen theme, not just the device's.
      for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = eink ? THEME_COLOR.eink : dark ? THEME_COLOR.dark : THEME_COLOR.light;
    };
    apply();
    root.dataset.skin = prefs.skin;
    root.dataset.density = prefs.density;
    root.dataset.isNew = prefs.newMarkers ? "on" : "off";
    root.dataset.counts = prefs.showCounts ? "on" : "off";
    writeVisualHint({ theme: prefs.theme, skin: prefs.skin, density: prefs.density });
    if (prefs.theme !== "system" || eink) return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [prefs.theme, prefs.skin, prefs.density, prefs.newMarkers, prefs.showCounts, eink]);
}
