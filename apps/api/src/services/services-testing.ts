import assert from "node:assert/strict";
import type { AiJudgeResult, ItemListQuery, LeasedJob } from "@purss/domain";
import type { App, Principal } from "../app.ts";
import { completeLeasedJob, leaseJobs } from "./jobs.ts";
import { listItems } from "./items.ts";

/*
 * TEST ONLY: helpers the service tests share.
 */

/** Every item id a list gives, page after page, as the list asks for them. */
export function pageAll(app: App, p: Principal, q: ItemListQuery): string[] {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 200; n++) {
    const page = listItems(app, p, { ...q, cursor });
    out.push(...page.items.map((i) => i.id));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

/** Home's one feed, with Only new off: New items first, then what is left undecided or put aside. */
export const homeFeed = (app: App, p: Principal): Set<string> => new Set(pageAll(app, p, { scope: "home", limit: 10, mix: "home", filter: "undecided" }));

const pendingCaptureRows = (app: App, sourceId: string) => app.db.all<{ id: string; title: string }>(
  "SELECT i.id, i.title FROM captures c JOIN items i ON i.id = c.item_id WHERE i.source_id = ? AND c.status = 'pending' ORDER BY i.title", sourceId);
/** The ids of a source's items whose readable copy is waiting to be fetched, by title. */
export const pendingCaptureIds = (app: App, sourceId: string): string[] => pendingCaptureRows(app, sourceId).map((r) => r.id);
/** The titles of a source's items whose readable copy is waiting to be fetched. */
export const pendingCaptureTitles = (app: App, sourceId: string): string[] => pendingCaptureRows(app, sourceId).map((r) => r.title);

/** The most judging jobs a test lets one drain run: a fault that keeps queueing them fails the test instead of hanging it. */
const MOST_JUDGE_JOBS = 200;

/**
 * Run the waiting filter.judge jobs as the worker does: lease each, let `judge` say what it found, and report that. Returns how many
 * ran. Jobs queued while it runs are run too.
 */
export async function drainJudgeJobs(app: App, judge: (job: LeasedJob) => AiJudgeResult | Promise<AiJudgeResult>): Promise<number> {
  let ran = 0;
  for (;;) {
    const job = leaseJobs(app, ["filter.judge"], 1)[0];
    if (!job) return ran;
    assert.ok(++ran <= MOST_JUDGE_JOBS, "judging jobs keep queueing more");
    assert.equal(completeLeasedJob(app, job.id, job.leaseId, await judge(job)), true);
  }
}
