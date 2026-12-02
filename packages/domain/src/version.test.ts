import assert from "node:assert/strict";
import { test } from "node:test";
import { dottedVersion, parseVersion, plainVersion, versionDay, versionOf } from "./version.ts";

test("year, day of the year and that day's commit, at fixed width; a day has room for 99 commits", () => {
  const rows: [string, Date, number, string][] = [
    ["a November day", new Date("2026-11-08T10:00:00Z"), 14, "2631214"],
    ["the first day of the year", new Date("2026-01-01T00:00:00Z"), 1, "2600101"],
    ["a leap year has 366 days", new Date("2028-12-31T23:59:59Z"), 3, "2836603"],
    ["a UTC offset of zero", new Date("2026-11-08T23:30:00+00:00"), 2, "2631202"],
    ["the day is UTC's", new Date("2026-11-09T00:30:00+01:00"), 2, "2631202"],
    ["later commits of a day share 99", new Date("2026-11-08T12:00:00Z"), 120, "2631299"],
  ];
  for (const [name, at, nth, version] of rows) assert.equal(versionOf(at, nth), version, name);
});

test("versions only grow, also where the unpadded date would not (Nov 8 #14, then Nov 10 #1)", () => {
  const a = versionOf(new Date("2026-11-08T12:00:00Z"), 14);
  const b = versionOf(new Date("2026-11-10T08:00:00Z"), 1);
  const c = versionOf(new Date("2027-01-01T08:00:00Z"), 1);
  assert.ok(Number(a) < Number(b) && Number(b) < Number(c));
  assert.notEqual(versionOf(new Date("2026-01-18T12:00:00Z"), 14), a);
});

test("a version reads back as its day and in the dotted form the stores take, and a store's spelling reads back as the plain version", () => {
  assert.deepEqual(parseVersion("2631214"), { year: 2026, day: 312, nth: 14 });
  assert.equal(versionDay("2631214")?.toISOString(), "2026-11-08T00:00:00.000Z");
  for (const [plain, dotted] of [["2631214", "26.312.14"], ["2600101", "26.1.1"]] as const) {
    assert.equal(dottedVersion(plain), dotted);
    assert.equal(plainVersion(dotted), plain);
  }
  assert.equal(plainVersion("2631214"), "2631214");
  for (const unreadable of ["26312", "2600014"]) assert.equal(parseVersion(unreadable), null, unreadable);
  for (const unreadable of ["1.0", "0.1.0"]) assert.equal(plainVersion(unreadable), null, unreadable);
});
