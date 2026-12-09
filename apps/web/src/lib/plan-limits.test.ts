import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlanUsage } from "@purss/domain";
import { planUsageOf, collectionLimitNote } from "./plan-limits.ts";

const cap = (plan: PlanUsage["plan"], used: number, limit: number | null): PlanUsage => ({
  plan, sources: { used: 3, limit: null }, collections: { used, limit }, storage: { used: 0, limit: null },
});

test("a Free account with all its collections, or over its limit after moving to a smaller plan, is told so before it starts another", () => {
  const full = collectionLimitNote(cap("free", 5, 5));
  const over = collectionLimitNote(cap("free", 7, 5));
  assert.ok(full && over);
  assert.ok(over.includes("7") && !full.includes("7"), "the note says how many collections the account has");
  assert.ok(full.endsWith("Move to More for a higher limit."));
});

test("More at 25 collections is pointed to Even More; Even More at 50 is told only its limit", () => {
  assert.ok(collectionLimitNote(cap("more", 25, 25))!.endsWith("Move to Even More for a higher limit."));
  const pro = collectionLimitNote(cap("even_more", 50, 50))!;
  assert.ok(pro.includes("50") && !pro.includes("higher limit"));
});

test("there is nothing to say while there is room, without a limit, or on a self-hosted PURSS", () => {
  assert.equal(collectionLimitNote(cap("free", 4, 5)), null);
  assert.equal(collectionLimitNote(cap("more", 24, 25)), null);
  assert.equal(collectionLimitNote(cap("unlimited", 400, null)), null);
  assert.equal(collectionLimitNote(cap(null, 40, null)), null, "self-hosted: no plan");
  assert.equal(collectionLimitNote(null), null, "a copy saved offline by an earlier version has no planUsage");
});

test("planUsage is read from the account when it carries it", () => {
  const c = cap("free", 5, 5);
  assert.equal(planUsageOf({ planUsage: c }), c);
  assert.equal(planUsageOf({}), null);
});
