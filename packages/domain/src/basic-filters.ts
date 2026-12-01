import { z } from "zod";
import { BASIC_FILTER_CONDITIONS_MAX, BASIC_FILTER_VALUE_MAX } from "./ai-limits.ts";
import type { AiFilterScope } from "./ai-filters.ts";

/*
 * Basic filters: a person lists words, authors or categories, and new posts of a source or collection that don't pass are marked
 * Ignored. Nothing is asked of an AI model and every plan has them.
 */

export const BASIC_FILTER_FIELDS = ["text", "title", "author", "category"] as const;
export type BasicFilterField = (typeof BASIC_FILTER_FIELDS)[number];

const conditionSchema = z.object({
  /** "text" is the title or the text the feed gave. */
  field: z.enum(BASIC_FILTER_FIELDS),
  value: z.string().trim().min(1).max(BASIC_FILTER_VALUE_MAX),
  /** Title and text only. */
  wholeWords: z.boolean().default(true),
  matchCase: z.boolean().default(false),
});
export type BasicFilterCondition = z.infer<typeof conditionSchema>;

const conditions = z.array(conditionSchema).max(BASIC_FILTER_CONDITIONS_MAX).default([]);

/** A post is dropped when a `drop` condition matches it, or when there are `keep` conditions and none does. */
export const basicFilterRuleSchema = z.object({ keep: conditions, drop: conditions });
export type BasicFilterRule = z.infer<typeof basicFilterRuleSchema>;

export const isEmptyRule = (r: BasicFilterRule) => r.keep.length + r.drop.length === 0;

export const basicFilterSaveSchema = basicFilterRuleSchema.extend({ enabled: z.boolean().default(true) });

export type BasicFilterDTO = BasicFilterRule & {
  id: string;
  scope: AiFilterScope;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  /** Posts this filter has marked Ignored that are still Ignored. */
  droppedCount: number;
  judgedCount: number;
};

/** A value posts of a source or collection carry, and how many of its posts do. */
export type FilterValue = { name: string; count: number };
export type BasicFilterValues = { categories: FilterValue[]; authors: FilterValue[] };

export type BasicFilterPreview = { posts: { itemId: string; title: string; sourceTitle: string | null; publishedAt: string | null; dropped: boolean }[] };
