import { common } from "@purss/translations/common";

/**
 * Hosted plans: how many sources an account may follow and how many collections it may have.
 * Plans apply on hosted installs only; self-hosted installs have no such limits. Going over a
 * limit (after moving to a smaller plan) never removes anything: following and creating stop
 * until the account is back under it.
 */
export const PLAN_NAMES = ["free", "more", "even_more", "unlimited"] as const;
export type Plan = (typeof PLAN_NAMES)[number];

/** `null` is no limit. */
export type PlanLimits = { sources: number | null; collections: number | null };

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: { sources: 100, collections: 5 },
  more: { sources: 500, collections: 25 },
  even_more: { sources: 1500, collections: 50 },
  // For accounts the administrator exempts; administrators are unlimited whatever their plan.
  unlimited: { sources: null, collections: null },
};

export const PLAN_LABELS: Record<Plan, string> = { free: common.plans.free, more: common.plans.more, even_more: common.plans.evenMore, unlimited: common.plans.unlimited };

/** What the paid plans cost on the hosted service, in euros including VAT. */
export const PLAN_PRICES_EUR = { more: { month: 2.5, year: 24 }, even_more: { month: 5, year: 48 } } as const;

/** A euro amount as prices are written: €5, €2.50. */
export const euros = (n: number): string => `€${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** Publishing baskets and collections as public pages: More and up. */
export const planPublishing = (plan: Plan): boolean => plan !== "free";
/** Smart filters on the server's Jev key: Even More and Unlimited. */
export const planHasSmartFilters = (plan: Plan): boolean => plan === "even_more" || plan === "unlimited";

/** What an account uses of its plan: followed sources (saved links don't count) and collections. `plan` is null when self-hosted. */
export type PlanUsage = {
  plan: Plan | null;
  sources: { used: number; limit: number | null };
  collections: { used: number; limit: number | null };
  /** Bytes the account stores, and the storage allowance set for it (null: none, in any mode). */
  storage: { used: number; limit: number | null };
};
