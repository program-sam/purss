import { test } from "node:test";
import assert from "node:assert/strict";
import type { ItemDTO, WorkflowState } from "@purss/domain";
import { MemoryStore } from "./store.ts";
import { Outbox } from "./outbox.ts";
import type { Outcome } from "./outbox.ts";
import type { Change } from "./entries.ts";
import { showChange } from "./item-writer.ts";
import { itemDto } from "./fake-purss.ts";
import { fakeTarget, realTarget } from "./purss-target.ts";
import type { Seen, Target } from "./purss-target.ts";

/*
 * The outbox and the item writer are written against what PURSS does with a change: when it moves the revision, when it refuses a
 * stale one, what it answers. The other tests run them against a fake of PURSS (fake-purss.ts). These run the same scenarios against the
 * real API (a real database, served over HTTP, reached through the web app's own requests) and against the fake, and both must give the
 * answer written here. Revisions are counted from where the item started: the real database and the fake start at different ones.
 */

const run = async (make: () => Promise<Target> | Target, scenario: (t: Target) => Promise<unknown>) => {
  const target = await make();
  try { return await scenario(target); } finally { await target.close(); }
};
const targets = [{ name: "the real API", make: () => realTarget(9) }, { name: "the fake", make: () => fakeTarget(9) }];

function outboxOn(target: Target) {
  let clock = 1_000_000;
  const outbox = new Outbox({ store: new MemoryStore(), sender: target.sender, installation: "https://purss.test", now: () => clock, schedule: () => () => undefined });
  outbox.setAccount("acc_1");
  const outcomes: Outcome[] = [];
  outbox.onOutcome((o) => outcomes.push(o));
  return { outbox, outcomes, advance: (ms: number) => { clock += ms; } };
}

const workflowChange = (itemId: string, from: WorkflowState, to: WorkflowState, revision: number, playback?: Extract<Change, { kind: "workflow" }>["playback"]): Change => ({ kind: "workflow", itemId, from, to, revision, ...(playback ? { playback } : {}) });

/** How an item and a change's end read, with revisions counted from `start` and baskets named by their order. */
function words(t: Target) {
  const basket = (id: string) => (id === t.baskets[0] ? "one" : "two");
  const item = (it: Pick<Seen, "workflow" | "revision" | "workflowRevision" | "session" | "isNew" | "baskets">, start: Seen) =>
    `${it.workflow} r+${it.revision - start.revision} w+${it.workflowRevision - start.workflowRevision} ${it.isNew ? "New" : "seen"}${it.session ? ` by ${it.session}` : ""}${it.baskets.length ? ` in ${it.baskets.map(basket).sort().join("+")}` : ""}`;
  const dto = (it: ItemDTO): Seen => ({ workflow: it.workflow, revision: it.revision, workflowRevision: it.workflowRevision, session: it.playbackWorkflowSessionId, isNew: it.isNew, baskets: [...it.basketIds] });
  const ended = (out: Outcome, start: Seen): string => {
    if (out.status === "deferred") return "kept for later";
    if (out.status === "dropped") return `dropped as ${out.reason}${out.late ? " (late)" : ""}`;
    const r = out.result;
    const late = out.late ? " (late)" : "";
    switch (r.kind) {
      case "workflow": return r.item ? `sent: ${item(dto(r.item), start)}${r.undoToken ? ", undoable" : ""}${late}` : `done: PURSS already had it${late}`;
      case "keep": return `sent: ${item(dto(r.item), start)}${r.undoToken ? ", undoable" : ""}${late}`;
      case "clearNew": return `sent: ${r.changed} cleared${r.undoToken ? ", undoable" : ""}${late}`;
      case "undoWorkflow": return `sent: undo${late}`;
    }
  };
  return { item, ended, read: async (id: string, start: Seen) => item(await t.read(id), start) };
}

type Scenario = { name: string; run: (t: Target) => Promise<unknown>; expect: unknown };

const scenarios: Scenario[] = [
  {
    name: "a workflow that differs moves the workflow and the revision by one, the one it has moves nothing, and a stale revision is refused",
    async run(t) {
      const w = words(t);
      const [a] = t.items as [string];
      const start = await t.read(a);
      const { outbox } = outboxOn(t);
      const first = await outbox.submit(workflowChange(a, "undecided", "toread", start.revision));
      const second = await outbox.submit(workflowChange(a, "toread", "toread", start.revision + 1));
      const stale = await outbox.submit(workflowChange(a, "toread", "finished", start.revision));
      return { first: w.ended(first, start), second: w.ended(second, start), stale: w.ended(stale, start), final: await w.read(a, start), pending: outbox.pendingCount() };
    },
    expect: { first: "sent: toread r+1 w+1 seen, undoable", second: "sent: toread r+1 w+1 seen, undoable", stale: "dropped as conflict", final: "toread r+1 w+1 seen", pending: 0 },
  },
  {
    name: "a refused change is judged by reading the item: done when it already has the workflow, dropped otherwise, even after a round trip elsewhere",
    async run(t) {
      const w = words(t);
      const [a, b, c] = t.items as [string, string, string];
      const [startA, startB, startC] = [await t.read(a), await t.read(b), await t.read(c)];
      const { outbox } = outboxOn(t);
      await t.elsewhere(a, "finished");
      const finishedElsewhere = await outbox.submit(workflowChange(a, "undecided", "toread", startA.revision));
      await t.elsewhere(b, "toread");
      const sameTarget = await outbox.submit(workflowChange(b, "undecided", "toread", startB.revision));
      await t.elsewhere(c, "toread");
      await t.elsewhere(c, "undecided");
      const roundTrip = await outbox.submit(workflowChange(c, "undecided", "toread", startC.revision));
      return {
        finishedElsewhere: w.ended(finishedElsewhere, startA), sameTarget: w.ended(sameTarget, startB), roundTrip: w.ended(roundTrip, startC),
        a: await w.read(a, startA), b: await w.read(b, startB), c: await w.read(c, startC),
      };
    },
    expect: {
      finishedElsewhere: "dropped as conflict", sameTarget: "done: PURSS already had it", roundTrip: "dropped as conflict",
      a: "finished r+1 w+1 seen", b: "toread r+1 w+1 seen", c: "undecided r+2 w+2 seen",
    },
  },
  {
    name: "a change whose answer was lost is sent again, found already made, and counted as done without a second change",
    async run(t) {
      const w = words(t);
      const [a] = t.items as [string];
      const start = await t.read(a);
      const { outbox, outcomes } = outboxOn(t);
      t.loseNextAnswer("workflow");
      const first = await outbox.submit(workflowChange(a, "undecided", "toread", start.revision));
      await outbox.settled();
      const kept = await w.read(a, start);
      outbox.resume();
      await outbox.drain();
      return { first: w.ended(first, start), kept, later: outcomes.map((o) => w.ended(o, start)), final: await w.read(a, start), pending: outbox.pendingCount() };
    },
    expect: { first: "kept for later", kept: "toread r+1 w+1 seen", later: ["done: PURSS already had it (late)"], final: "toread r+1 w+1 seen", pending: 0 },
  },
  {
    name: "a server fault holds the change back, and it is sent once the wait is over",
    async run(t) {
      const w = words(t);
      const [a] = t.items as [string];
      const start = await t.read(a);
      const { outbox, outcomes, advance } = outboxOn(t);
      t.failNext("workflow", 503);
      const first = await outbox.submit(workflowChange(a, "undecided", "toread", start.revision));
      await outbox.settled();
      const held = await w.read(a, start);
      advance(10 * 60_000);
      await outbox.drain();
      return { first: w.ended(first, start), held, later: outcomes.map((o) => w.ended(o, start)), final: await w.read(a, start) };
    },
    expect: { first: "kept for later", held: "undecided r+0 w+0 New", later: ["sent: toread r+1 w+1 seen, undoable (late)"], final: "toread r+1 w+1 seen" },
  },
  {
    name: "keeping and taking out are repeated safely: the item is seen, the revision stays",
    async run(t) {
      const w = words(t);
      const [a] = t.items as [string];
      const [one, two] = t.baskets;
      const start = await t.read(a);
      const { outbox } = outboxOn(t);
      const steps: string[] = [];
      for (const [basketId, on] of [[one, true], [one, true], [two, true], [one, false], [one, false]] as const) {
        steps.push(w.ended(await outbox.submit({ kind: "keep", itemId: a, basketId, on }), start));
      }
      return { steps, final: await w.read(a, start) };
    },
    expect: {
      steps: ["sent: undecided r+0 w+0 seen in one, undoable", "sent: undecided r+0 w+0 seen in one, undoable", "sent: undecided r+0 w+0 seen in one+two, undoable", "sent: undecided r+0 w+0 seen in two, undoable", "sent: undecided r+0 w+0 seen in two, undoable"],
      final: "undecided r+0 w+0 seen in two",
    },
  },
  {
    name: "clearing the New marker changes only what is New, and leaves the revision",
    async run(t) {
      const w = words(t);
      const [a, b] = t.items as [string, string];
      const start = await t.read(a);
      const { outbox } = outboxOn(t);
      await t.elsewhere(b, "toread"); // seen already
      const first = await outbox.submit({ kind: "clearNew", itemIds: [a, b] });
      const again = await outbox.submit({ kind: "clearNew", itemIds: [a, b] });
      return { first: w.ended(first, start), again: w.ended(again, start), a: await w.read(a, start) };
    },
    expect: { first: "sent: 1 cleared, undoable", again: "sent: 0 cleared, undoable", a: "undecided r+0 w+0 seen" },
  },
  {
    name: "an item that is not there is refused for good, whichever the change",
    async run(t) {
      const w = words(t);
      const start = await t.read(t.items[0]!);
      const { outbox } = outboxOn(t);
      const workflow = await outbox.submit(workflowChange("itm_missing", "undecided", "toread", 0));
      const keep = await outbox.submit({ kind: "keep", itemId: "itm_missing", basketId: t.baskets[0], on: true });
      return { workflow: w.ended(workflow, start), keep: w.ended(keep, start) };
    },
    expect: { workflow: "dropped as rejected", keep: "dropped as rejected" },
  },
  {
    name: "the player's changes follow its session, never overtake what was chosen by hand, and only move forward",
    async run(t) {
      const w = words(t);
      const [a, b, c] = t.items as [string, string, string];
      const [startA, startB, startC] = [await t.read(a), await t.read(b), await t.read(c)];
      const { outbox } = outboxOn(t);
      const session = (start: Seen, steps = 0) => ({ sessionId: "play-1", expectedWorkflowRevision: start.workflowRevision + steps, startedWorkflowRevision: start.workflowRevision });
      const begins = await outbox.submit(workflowChange(a, "undecided", "inprogress", startA.revision, session(startA)));
      const finishes = await outbox.submit(workflowChange(a, "inprogress", "finished", startA.revision + 1, session(startA, 1)));
      await t.elsewhere(b, "toread"); // chosen by hand since playback was set up
      const byHand = await outbox.submit(workflowChange(b, "undecided", "inprogress", startB.revision, session(startB)));
      await t.elsewhere(c, "finished");
      const afterC = await t.read(c);
      const backwards = await outbox.submit(workflowChange(c, "finished", "inprogress", afterC.revision, session(afterC)));
      return {
        begins: w.ended(begins, startA), finishes: w.ended(finishes, startA), byHand: w.ended(byHand, startB), backwards: w.ended(backwards, startC),
        a: await w.read(a, startA), b: await w.read(b, startB), c: await w.read(c, startC),
      };
    },
    expect: {
      begins: "sent: inprogress r+1 w+1 seen by play-1, undoable", finishes: "sent: finished r+2 w+2 seen by play-1, undoable", byHand: "dropped as conflict", backwards: "dropped as conflict",
      a: "finished r+2 w+2 seen by play-1", b: "toread r+1 w+1 seen", c: "finished r+1 w+1 seen",
    },
  },
];

for (const { name, make } of targets) {
  for (const scenario of scenarios) {
    test(`${name}: ${scenario.name}`, async () => {
      assert.deepEqual(await run(make, scenario.run), scenario.expect);
    });
  }
}

/** What the page shows at once for a change must be what PURSS answers: the item before the change, the change, and PURSS's own copy after. */
const shownCases: { name: string; before?: (t: Target, id: string) => Promise<unknown>; change: (id: string, revision: number, t: Target) => Change }[] = [
  { name: "workflow", change: (id, revision) => workflowChange(id, "undecided", "toread", revision) },
  { name: "the workflow it has", before: (t, id) => t.elsewhere(id, "toread"), change: (id, revision) => workflowChange(id, "toread", "toread", revision) },
  { name: "keep", change: (id, _r, t) => ({ kind: "keep", itemId: id, basketId: t.baskets[0], on: true }) },
  { name: "keep where it is kept", before: (t, id) => t.sender.keep(id, t.baskets[0], true), change: (id, _r, t) => ({ kind: "keep", itemId: id, basketId: t.baskets[0], on: true }) },
  { name: "take out", before: (t, id) => t.sender.keep(id, t.baskets[0], true), change: (id, _r, t) => ({ kind: "keep", itemId: id, basketId: t.baskets[0], on: false }) },
  { name: "take out where it is not kept", change: (id, _r, t) => ({ kind: "keep", itemId: id, basketId: t.baskets[0], on: false }) },
  { name: "clear New", change: (id) => ({ kind: "clearNew", itemIds: [id] }) },
  { name: "clear New of an item that is not New", before: (t, id) => t.sender.clearNew([id]), change: (id) => ({ kind: "clearNew", itemIds: [id] }) },
  { name: "an Undo that is waiting", before: (t, id) => t.elsewhere(id, "toread"), change: (id) => ({ kind: "undoWorkflow", itemId: id, applied: "toread", restore: "undecided" }) },
];

for (const { name, make } of targets) {
  test(`${name}: the copy shown at once is the copy PURSS answers, change by change`, async () => {
    await run(make, async (t) => {
      for (const [n, c] of shownCases.entries()) {
        const id = t.items[n]!;
        await c.before?.(t, id);
        const was = await t.read(id);
        const before = itemDto({ id, workflow: was.workflow, revision: was.revision, workflowRevision: was.workflowRevision, playbackWorkflowSessionId: was.session, isNew: was.isNew, basketIds: was.baskets });
        const change = c.change(id, was.revision, t);
        const shown = showChange(before, change);
        switch (change.kind) {
          case "workflow": await t.sender.workflow(id, change.to, change.revision); break;
          case "keep": await t.sender.keep(id, change.basketId, change.on); break;
          case "clearNew": await t.sender.clearNew(change.itemIds); break;
          case "undoWorkflow": await t.sender.workflow(id, change.restore, was.revision); break;
        }
        const answered = await t.read(id);
        const state = (it: { workflow: string; workflowRevision: number; isNew: boolean }, session: string | null, baskets: readonly string[]) => [it.workflow, it.workflowRevision, session, it.isNew, [...baskets].sort()];
        assert.deepEqual(state(shown, shown.playbackWorkflowSessionId, shown.basketIds), state(answered, answered.session, answered.baskets), c.name);
      }
    });
  });
}
