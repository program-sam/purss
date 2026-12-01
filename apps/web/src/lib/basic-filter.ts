import { caselessKey } from "@purss/domain";
import type { BasicFilterCondition, BasicFilterRule, FilterValue } from "@purss/domain";

export type Side = "keep" | "drop";

const isWords = (c: BasicFilterCondition) => c.field === "text" || c.field === "title";

/** Whether two conditions look for the same thing in the same place. */
export function sameCondition(a: BasicFilterCondition, b: BasicFilterCondition): boolean {
  if (a.field !== b.field || caselessKey(a.value) !== caselessKey(b.value)) return false;
  return !isWords(a) || (a.wholeWords === b.wholeWords && a.matchCase === b.matchCase && (!a.matchCase || a.value === b.value));
}

/** The rule with the condition in one of its lists, and out of the other: it can't be both. */
export function withCondition(rule: BasicFilterRule, side: Side, c: BasicFilterCondition): BasicFilterRule {
  const without = withoutCondition(rule, c);
  return { ...without, [side]: [...without[side], c] };
}

export function withoutCondition(rule: BasicFilterRule, c: BasicFilterCondition): BasicFilterRule {
  const others = (list: BasicFilterCondition[]) => list.filter((x) => !sameCondition(x, c));
  return { keep: others(rule.keep), drop: others(rule.drop) };
}

/** The values that hold what was typed, and whether it is itself one of them. */
export function findValues(values: readonly FilterValue[], typed: string): { found: readonly FilterValue[]; exact: boolean } {
  const key = caselessKey(typed);
  return { found: key ? values.filter((v) => caselessKey(v.name).includes(key)) : values, exact: values.some((v) => caselessKey(v.name) === key) };
}
