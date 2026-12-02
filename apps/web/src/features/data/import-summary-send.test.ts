import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImportResult } from "@purss/domain";
import { app } from "@purss/translations/app";
import { plural } from "../../lib/format.ts";
import { resultLines } from "./import-summary.ts";

const t = app.data.importSummary;
const base: ImportResult = {
  created: { sources: 0, collections: 0, baskets: 0, items: 0, keptPins: 0, captures: 0, publications: 0, annotations: 0, reminders: 0, filters: 0, sendPeople: 0, sendCards: 0 },
  alreadyPresent: { items: 0, sources: 0 }, leftOut: { sendPeople: 0, sendCards: 0 }, following: 0, reconnectRequired: 0,
};

test("an import says what it brought back for Send, and what it left out", () => {
  assert.deepEqual(resultLines(base), [t.nothingNew], "nothing about Send when the file had none");
  const lines = resultLines({ ...base, created: { ...base.created, sendPeople: 3, sendCards: 1 }, leftOut: { sendPeople: 0, sendCards: 2 } });
  assert.ok(lines.includes(t.sendRestored(`${plural(3, t.sendAddress, t.sendAddresses)}, ${plural(1, t.sendCard, t.sendCards)}`)));
  assert.ok(lines.includes(t.sendLeftOut(plural(2, t.sendCard, t.sendCards))));
  assert.match(t.sendRestored("x"), /Nothing is emailed/, "an import never sends anything, and says so");
});
