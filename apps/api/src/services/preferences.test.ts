import test from "node:test";
import assert from "node:assert/strict";
import { makeOwner, makeTestApp } from "../testing.ts";
import { getPreferences, preferencesPatchSchema, setPreferences } from "./preferences.ts";

test("time zone: unset for a new account until a browser reports one", (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  assert.equal(getPreferences(app, p.accountId).timezone, null);
  // Saving another preference first must not pin the zone to a default.
  setPreferences(app, p.accountId, { density: "compact" });
  assert.equal(getPreferences(app, p.accountId).timezone, null);
  setPreferences(app, p.accountId, { timezone: "Europe/Brussels" });
  assert.equal(getPreferences(app, p.accountId).timezone, "Europe/Brussels");
});

test("time zone: an exported unset zone imports cleanly; unknown zones are refused", () => {
  assert.equal(preferencesPatchSchema.safeParse({ timezone: null, density: "compact" }).success, true);
  assert.equal(preferencesPatchSchema.safeParse({ timezone: "Mars/Olympus" }).success, false);
});

test("a preference this version does not have is left out of what is saved, not refused", (t) => {
  const { app, cleanup } = makeTestApp();
  t.after(cleanup);
  const p = makeOwner(app);
  const parsed = preferencesPatchSchema.safeParse({ density: "compact", retiredSetting: [{ text: "one", until: null }] });
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data, { density: "compact" });
  setPreferences(app, p.accountId, parsed.data);
  assert.equal(getPreferences(app, p.accountId).density, "compact");
  assert.ok(!("retiredSetting" in getPreferences(app, p.accountId)));
});
