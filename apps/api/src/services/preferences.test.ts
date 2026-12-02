import test from "node:test";
import assert from "node:assert/strict";
import { makeOwner, makeTestApp } from "../testing.ts";
import { getPreferences, setPreferences } from "./preferences.ts";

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
