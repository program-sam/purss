import type { ItemDTO, WorkflowState } from "@purss/domain";
import type { Sender } from "./outbox.ts";
import type { StateRequests, Written } from "./item-writer.ts";

/** A failure as the API client throws it. */
export type Fail = { status: number; code: string; message: string };
export const offline: Fail = { status: 0, code: "offline", message: "Can't reach PURSS right now." };
export const conflict: Fail = { status: 409, code: "conflict", message: "This item changed in another tab or device." };
export const notFound: Fail = { status: 404, code: "not_found", message: "That item wasn't found." };

export function itemDto(over: Partial<ItemDTO> = {}): ItemDTO {
  return {
    id: "itm_a", number: 1, sourceId: "src_a", sourceTitle: "S", keptByHand: false, kind: "article", title: "T", url: null, author: null, excerpt: null, imageUrl: null,
    durationSeconds: null, readMinutes: null, doi: null, publishedAt: null, discoveredAt: "2026-11-03T08:00:00Z", listedAt: "2026-11-03T08:00:00Z", workflow: "undecided",
    revision: 5, workflowRevision: 0, playbackWorkflowSessionId: null, stateVersion: 4, isNew: true, progress: 0, opened: false, basketIds: [], curatorNote: null, media: null, annotatedAt: null, ...over,
  };
}

export type Row = { workflow: WorkflowState; revision: number; workflowRevision: number; session: string | null; baskets: Set<string>; isNew: boolean; stateVersion: number; progress: number; opened: boolean };

/**
 * PURSS in a box, with the rules of apps/api/src/services/state.ts (`changeState`, `keepWithUndo`, the bulk clear): a workflow that differs
 * moves the workflow and the revision, and a stale revision is refused; the workflow an item already has moves nothing; entering or leaving
 * a basket, reading progress and opening count as doing something with the item (the New marker goes and the state version moves), and
 * only workflow and progress move the revision. Items are New and at revision 5 when they start. api-contract.test.ts holds this class to
 * the real API, scenario by scenario.
 *
 * What the real thing cannot give on demand, this adds for the tests: a log of the requests it received, a lost connection, requests held
 * back, failures for the next matching request (with the change carried out when only the answer is lost), and a hook in front of reads.
 */
export class FakePurss {
  rows = new Map<string, Row>();
  /** Every request received, as `workflow <id> <state> @<revision>`, `keep <id> <basket>`, `get <id>`, `clearNew <ids>`... */
  log: string[] = [];
  down = false;
  /** Requests held back until the promise is answered, by their first two words: `workflow itm_a`, `keep itm_a`, `state itm_a`. */
  holds = new Map<string, Promise<void>>();
  /**
   * Failures to throw, in order, for the next request that matches `when` (a prefix, or a test on the request's log line). With `applied`
   * the request is carried out first and only its answer is lost.
   */
  failures: { when: string | ((call: string) => boolean); error: Fail; applied?: boolean }[] = [];
  /** Runs when an item is read, before the request is answered: a test holds the read open here, or makes it fail. */
  beforeRead?: (id: string) => Promise<void>;

  /** Item ids, all Undecided; or ids with the workflow each one is in. */
  constructor(items: readonly string[] | Record<string, WorkflowState> = []) {
    const states = Array.isArray(items) ? items.map((id) => [id, "undecided"] as const) : Object.entries(items as Record<string, WorkflowState>);
    for (const [id, workflow] of states) this.rows.set(id, { workflow, revision: 5, workflowRevision: 0, session: null, baskets: new Set(), isNew: true, stateVersion: 4, progress: 0, opened: false });
  }

  dto(id: string): ItemDTO {
    const r = this.rows.get(id)!;
    return itemDto({ id, workflow: r.workflow, revision: r.revision, workflowRevision: r.workflowRevision, playbackWorkflowSessionId: r.session, stateVersion: r.stateVersion, isNew: r.isNew, progress: r.progress, opened: r.opened, basketIds: [...r.baskets] });
  }

  /** Logs the request, and either fails it or carries it out (after any hold on it). */
  private async gate<T>(call: string, carryOut: () => T): Promise<T> {
    this.log.push(call);
    if (this.down) throw offline;
    const i = this.failures.findIndex((f) => (typeof f.when === "string" ? call.startsWith(f.when) : f.when(call)));
    if (i >= 0) {
      const [failure] = this.failures.splice(i, 1);
      if (failure!.applied) carryOut(); // reached PURSS; a refusal of its own is what comes back
      throw failure!.error;
    }
    await this.holds.get(call.split(" ").slice(0, 2).join(" "));
    return carryOut();
  }
  private row(id: string): Row {
    const r = this.rows.get(id);
    if (!r) throw notFound;
    return r;
  }
  private seen(r: Row): void { r.isNew = false; r.stateVersion += 1; }

  sender: Sender = {
    workflow: (id, workflow, expectedRevision, playback) => this.gate(`workflow ${id} ${workflow} @${expectedRevision}`, () => {
      const r = this.row(id);
      if (playback) {
        // PURSS's rule for the player's own changes: only if nothing moved the workflow since playback started or since the session's last step.
        const chain = r.workflowRevision === playback.expectedWorkflowRevision && (r.workflowRevision === playback.startedWorkflowRevision || r.session === playback.sessionId);
        const forward = workflow === "inprogress" ? r.workflow === "undecided" || r.workflow === "toread" : r.workflow === "undecided" || r.workflow === "toread" || r.workflow === "inprogress";
        if (!chain || !forward) throw conflict;
      } else if (r.revision !== expectedRevision) throw conflict;
      if (r.workflow !== workflow) { r.workflow = workflow; r.workflowRevision += 1; r.session = playback?.sessionId ?? null; r.revision += 1; this.seen(r); }
      return { item: this.dto(id), undoToken: `und_workflow_${id}_${r.revision}` };
    }),
    keep: (id, basketId, on) => this.gate(`${on ? "keep" : "unkeep"} ${id} ${basketId}`, () => {
      const r = this.row(id);
      if (on !== r.baskets.has(basketId)) { if (on) r.baskets.add(basketId); else r.baskets.delete(basketId); this.seen(r); }
      return { item: this.dto(id), undoToken: `und_keep_${id}`, captureNote: null };
    }),
    clearNew: (ids) => this.gate(`clearNew ${ids.join(",")}`, () => {
      let changed = 0;
      for (const id of ids) { const r = this.rows.get(id); if (r?.isNew) { this.seen(r); changed++; } }
      return { changed, undoToken: "und_fresh" }; // PURSS keeps an Undo even for a clear that found nothing New
    }),
    workflowOf: async (id) => {
      await this.beforeRead?.(id);
      return this.gate(`get ${id}`, () => {
        const r = this.row(id);
        return { workflow: r.workflow, revision: r.revision, workflowRevision: r.workflowRevision, playbackWorkflowSessionId: r.session };
      });
    },
  };

  requests: StateRequests = {
    state: (id, body): Promise<Written> => this.gate("progress" in body ? `state ${id} progress=${body.progress} @${body.expectedRevision}` : `state ${id} opened @${body.expectedRevision}`, () => {
      const r = this.row(id);
      if (r.revision !== body.expectedRevision) throw conflict;
      if ("progress" in body) { r.progress = body.progress; r.revision += 1; this.seen(r); }
      else if (!r.opened) { r.opened = true; if (r.isNew) this.seen(r); else r.stateVersion += 1; }
      return { item: this.dto(id), undoToken: `und_state_${id}_${r.stateVersion}` };
    }),
    undo: async (token) => { this.log.push(`undo ${token}`); },
    clearNew: async (scope) => { this.log.push(`clearNew scope ${scope}`); if (this.down) throw offline; return { changed: 2, undoToken: "und_scope" }; },
  };
}
