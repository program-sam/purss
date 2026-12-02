import { test } from "node:test";
import assert from "node:assert/strict";
import { inQuietHours } from "./quiet-hours.ts";

test("quiet hours: same-day windows, windows across midnight, the chosen zone, daylight saving, and no window", () => {
  const rows: [string, string, string | null, string | null, string, boolean][] = [
    // a same-day window starts at its first minute and ends before its last
    ["a same-day window, inside", "2026-11-03T13:00:00Z", "12:00", "14:00", "UTC", true],
    ["a same-day window, at its end", "2026-11-03T14:00:00Z", "12:00", "14:00", "UTC", false],
    ["a same-day window, a minute before it", "2026-11-03T11:59:00Z", "12:00", "14:00", "UTC", false],
    ["a same-day window, at its start", "2026-11-03T12:00:00Z", "12:00", "14:00", "UTC", true],
    // a window that crosses midnight
    ["across midnight, before it", "2026-11-03T23:30:00Z", "22:00", "07:00", "UTC", true],
    ["across midnight, after it", "2026-11-03T03:00:00Z", "22:00", "07:00", "UTC", true],
    ["across midnight, by day", "2026-11-03T12:00:00Z", "22:00", "07:00", "UTC", false],
    // the window is read in the chosen time zone: 22:30 UTC is 07:30 the next morning in Tokyo
    ["read in Tokyo", "2026-11-03T22:30:00Z", "22:00", "07:00", "Asia/Tokyo", false],
    ["read in UTC", "2026-11-03T22:30:00Z", "22:00", "07:00", "UTC", true],
    // daylight saving: Amsterdam's clocks went forward at 01:00 UTC on 29 March and back at 01:00 UTC on 25 October
    ["Amsterdam the evening before clocks go forward", "2026-03-28T21:30:00Z", "22:00", "07:00", "Europe/Amsterdam", true],
    ["Amsterdam the morning clocks went forward: 07:30 local, not 06:30", "2026-03-29T05:30:00Z", "22:00", "07:00", "Europe/Amsterdam", false],
    ["Amsterdam the morning clocks went back: 06:30 local, not 07:30", "2026-10-25T05:30:00Z", "22:00", "07:00", "Europe/Amsterdam", true],
    ["Amsterdam in summer, 07:30 local", "2026-07-01T05:30:00Z", "22:00", "07:00", "Europe/Amsterdam", false],
    // no window, equal ends and bad times mean never quiet
    ["no window", "2026-11-03T12:00:00Z", null, null, "UTC", false],
    ["equal ends", "2026-11-03T12:00:00Z", "08:00", "08:00", "UTC", false],
    ["a time that is not a time of day", "2026-11-03T12:00:00Z", "25:00", "07:00", "UTC", false],
  ];
  for (const [name, at, start, end, zone, quiet] of rows) assert.equal(inQuietHours(new Date(at), start, end, zone), quiet, name);
});
