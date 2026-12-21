import { server } from "@purss/translations/server";
import { escapeXml } from "./text.ts";

/*
 * Travellers followed on Polarsteps, which publishes no feed. The bridge router's Polarsteps backend asks for one
 * traveller's public profile, the same answer polarsteps.com shows anyone without an account, and it is turned into RSS
 * here. The profile lists every step of the traveller's public trips with its title, place, time and first photo, but
 * not the story told in it: an entry carries only those, so the step itself is read on Polarsteps. Pure functions:
 * every rule is tested on answers shaped like the live ones.
 */

export const POLARSTEPS_API = "https://api.polarsteps.com";
/**
 * The API version polarsteps.com's own web app sends (`Polarsteps-Api-Version`). The API answers an unversioned or
 * outdated request with a plain 404, so a Polarsteps change of minimum version shows in the bridge's failure log as
 * every traveller failing with `http_404` at once.
 */
export const POLARSTEPS_API_VERSION = "69";

/** Usernames: letters, digits, periods, hyphens and underscores; Polarsteps ignores case. */
export const POLARSTEPS_NAME = /^[a-z0-9_][a-z0-9_.-]{0,39}$/;

/** A traveller's public profile, with the steps of their public trips. */
export function polarstepsProfileUrl(username: string): string {
  return `${POLARSTEPS_API}/users/byusername/${encodeURIComponent(username)}`;
}

/** A traveller's page on polarsteps.com. */
export function polarstepsUserUrl(username: string): string {
  return `https://www.polarsteps.com/${encodeURIComponent(username)}`;
}

/** Entries per answer: a busy trip's last week or two, which is all the engine needs to see what is new. */
const MAX_STEPS = 50;

type Location = { locality?: unknown; full_detail?: unknown; name?: unknown; detail?: unknown };
type Media = { large_thumbnail_path?: unknown };
type Step = { id?: unknown; name?: unknown; start_time?: unknown; location?: Location | null; first_media_item?: Media | null };
type Trip = { id?: unknown; slug?: unknown; display_slug?: unknown; name?: unknown; display_name?: unknown; steps?: unknown };
type Profile = { username?: unknown; first_name?: unknown; last_name?: unknown; trips?: unknown };

const text = (v: unknown, max = 300): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const positiveId = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const slug = (v: unknown): string => (typeof v === "string" && /^[a-z0-9-]{1,120}$/i.test(v) ? v.toLowerCase() : "");

/** A step's place as Polarsteps shows it under the step's title ("Lake Frederick, Virginia, USA"). */
function placeOf(location: Location | null | undefined): string {
  if (!location) return "";
  const parts = [text(location.locality) || text(location.name), text(location.full_detail) || text(location.detail)].filter(Boolean);
  return [...new Set(parts)].join(", ");
}

/** The step's first photo as Polarsteps' own large thumbnail (a video's is its still; the video plays on the step's page). */
function photoOf(media: Media | null | undefined): string | null {
  if (!media) return null;
  const path = text(media.large_thumbnail_path, 2000);
  try {
    const u = new URL(path);
    return u.protocol === "https:" && /(?:^|\.)polarsteps\.com$|^polarsteps\.s3[.-]/.test(u.hostname) ? u.toString() : null;
  } catch { return null; }
}

/** A step's page: `/<username>/<trip id>-<trip slug>/<step id>`, the address polarsteps.com itself links a step by. */
export function polarstepsStepUrl(username: string, tripId: number, tripSlug: string, stepId: number): string {
  return `https://www.polarsteps.com/${encodeURIComponent(username)}/${tripId}${tripSlug ? `-${tripSlug}` : ""}/${stepId}`;
}

/**
 * A traveller's newest steps as RSS, newest first across all their public trips. Each entry is the step's title, its first
 * photo and its place, linked to the step on Polarsteps. The channel is named after the traveller as Polarsteps shows them.
 */
export function polarstepsProfileToRss(data: unknown, key: string): string {
  const profile = data as Profile | null;
  if (!profile || typeof profile !== "object" || !Array.isArray(profile.trips)) throw new Error("Polarsteps answered without a traveller's trips.");
  // The address keeps the traveller's own spelling, which their page uses.
  const username = text(profile.username, 40);
  const name = username.toLowerCase() === key ? username : key;
  const steps: { at: number; item: string }[] = [];
  for (const trip of profile.trips as Trip[]) {
    const tripId = positiveId(trip?.id);
    if (!tripId || !Array.isArray(trip.steps)) continue;
    const tripSlug = slug(trip.display_slug) || slug(trip.slug);
    const tripName = text(trip.display_name) || text(trip.name);
    for (const step of trip.steps as Step[]) {
      const stepId = positiveId(step?.id);
      const at = typeof step?.start_time === "string" ? Date.parse(step.start_time) : NaN;
      if (!stepId || Number.isNaN(at)) continue;
      const place = placeOf(step.location);
      const title = text(step.name) || place || tripName;
      const photo = photoOf(step.first_media_item);
      const body = [photo ? `<p><img src="${escapeXml(photo)}" alt=""></p>` : "", place ? `<p>${escapeXml(place)}</p>` : ""].join("");
      const parts = [
        `<title>${escapeXml(title)}</title>`,
        `<link>${escapeXml(polarstepsStepUrl(name, tripId, tripSlug, stepId))}</link>`,
        `<guid isPermaLink="false">polarsteps:step/${stepId}</guid>`,
        `<pubDate>${new Date(at).toUTCString()}</pubDate>`,
        body ? `<description>${escapeXml(body)}</description>` : "",
      ];
      steps.push({ at, item: `<item>${parts.join("")}</item>` });
    }
  }
  steps.sort((a, b) => b.at - a.at);
  const traveller = [text(profile.first_name, 100), text(profile.last_name, 100)].filter(Boolean).join(" ") || name;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0"><channel>',
    `<title>${escapeXml(traveller)}</title>`,
    `<link>${escapeXml(polarstepsUserUrl(name))}</link>`,
    `<description>${escapeXml(server.sources.connectors.polarsteps.description(name))}</description>`,
    ...steps.slice(0, MAX_STEPS).map((s) => s.item),
    "</channel></rss>",
  ].join("");
}
