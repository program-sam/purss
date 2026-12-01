import { app } from "@purss/translations/app";
import type { ItemMedia, PlaybackPosition, WorkflowState } from "@purss/domain";
import type { BackendState, PlayerBackend } from "./backend.ts";
import { IDLE_STATE } from "./backend.ts";
import type { LateStore } from "../lib/late-writes.ts";
import { IN_PROGRESS_AFTER_SECONDS, RATES, SKIP_BACK_SECONDS, SKIP_FORWARD_SECONDS, canPlaybackMove, canPlaybackStart, resumePoint, shouldSave } from "./logic.ts";
import { PlaybackTally } from "./tally.ts";
import { newPlaybackSessionId } from "../outbox/entries.ts";
import type { PlaybackWorkflow } from "../outbox/entries.ts";
import { onManualWorkflowChange } from "../state/workflow-intent.ts";

/**
 * The player controller: what is playing, from where, at what speed, and keeping its position on
 * the server. It talks to a PlayerBackend only, so the same controller drives the web element
 * and the apps' native player.
 *
 * Positions played without a connection: every position is first kept on the device (`pending`,
 * with the time it was recorded) and removed once the server has it. What is still there is sent
 * again, with its recording time, when the connection is back (`sendPending`); the server keeps
 * whichever position was recorded last. Opening an item resumes from the newer of the server's
 * position and one kept here.
 */

/** `imageUrl` is for players outside the page (a publisher's https picture or the show's art); `art` is what the player's own bar shows. */
export type PlayableItem = { id: string; title: string; sourceTitle: string; imageUrl: string | null; art?: string | null; media: ItemMedia; playback: PlaybackPosition | null; workflow: WorkflowState; workflowRevision: number };

/** Where it plays from: the publisher's file, or a download on this device (the apps). The server keeps no media files. */
export type NowPlaying = { itemId: string; title: string; sourceTitle: string; imageUrl: string | null; art?: string | null; kind: "audio" | "video"; from: "publisher" | "device" };

/** `sleepAt`: when the sleep timer pauses playback (ms since the epoch, this device's clock), or null. */
export type PlayerSnapshot = { now: NowPlaying | null; state: BackendState; rate: number; error: string | null; sleepAt: number | null };

/** A position recorded on this device that the server may not have yet. `recordedAt`: ISO time on this device. */
export type PendingPosition = { positionSeconds: number; durationSeconds: number | null; recordedAt: string };

type WorkflowSession = {
  itemId: string;
  sessionId: string;
  workflow: WorkflowState;
  expectedWorkflowRevision: number;
  startedWorkflowRevision: number;
  tally: PlaybackTally;
  cancelled: boolean;
  stopManualWatch: () => void;
};

export type PlayerDeps = {
  backend: PlayerBackend;
  /** PUT /api/items/:id/playback. `keepalive` is set when the page is going away; `recordedAt` when the position is sent late. */
  savePosition: (itemId: string, positionSeconds: number, durationSeconds: number | null, opts: { keepalive: boolean; recordedAt?: string }) => Promise<void>;
  /** Whether a failed save is worth sending again later (no connection, busy server); otherwise it is dropped. */
  worthRetrying?: (err: unknown) => boolean;
  /** A copy downloaded to this device (the apps): its address for the backend, or null. Played first, with or without a connection. */
  deviceCopy?: (itemId: string) => Promise<string | null>;
  /** An item of the queue as it is now, for playing it next; null when it has nothing to play. */
  nextItem?: (itemId: string) => Promise<PlayableItem | null>;
  /** A backend that keeps the place recorded a position, and later: the server has it. Of any account of this device. */
  positionKept?: (accountId: string, itemId: string, p: PendingPosition) => void;
  positionSent?: (accountId: string, itemId: string, p: PendingPosition) => void;
  /** Speed is a choice for this device. */
  rateStore?: { get(): number | null; set(rate: number): void };
  /** Moves an item's workflow for the player: shown at once, kept on this device and sent like any state change, without a message. `applied` is false when the person or another device changed the workflow first. */
  setPlaybackWorkflow?: (itemId: string, from: WorkflowState, to: "inprogress" | "finished", playback: PlaybackWorkflow) => Promise<{ applied: boolean; workflowRevision: number }>;
  /** A monotonic clock in milliseconds, for counting the time actually spent playing. */
  playbackNow?: () => number;
  now?: () => number;
};

export class Player {
  readonly backend: PlayerBackend;
  #deps: PlayerDeps;
  #now: () => number;
  #playbackNow: () => number;
  #listeners = new Set<() => void>();
  #current: NowPlaying | null = null;
  #rate: number;
  #error: string | null = null;
  #snapshot: PlayerSnapshot;
  #lastSaved: { at: number; position: number } | null = null;
  #wasPlaying = false;
  #opening = 0;
  /** What plays after the current item: the rest of the list it was started from. */
  #queue: string[] = [];
  #wasEnded = false;
  #lastState: BackendState = IDLE_STATE;
  /** Bumped by what must stop the next item from starting: another item opened, a pause, the sleep timer, closing. */
  #advance = 0;
  #pending: LateStore<PendingPosition> | null = null;
  #sending: Promise<void> | null = null;
  #sleepAt: number | null = null;
  #sleepTimer: ReturnType<typeof setTimeout> | null = null;
  #workflowSession: WorkflowSession | null = null;
  #workflowRunning = false;
  /** The check of the state under way, with the ones that wait for it. */
  #workflowRun: Promise<void> = Promise.resolve();
  #workflowCheckPending = false;

  constructor(deps: PlayerDeps) {
    this.#deps = deps;
    this.backend = deps.backend;
    this.#now = deps.now ?? Date.now;
    this.#playbackNow = deps.playbackNow ?? (() => typeof performance !== "undefined" ? performance.now() : Date.now());
    const stored = deps.rateStore?.get() ?? null;
    this.#rate = stored !== null && (RATES as readonly number[]).includes(stored) ? stored : 1;
    this.#snapshot = { now: null, state: IDLE_STATE, rate: this.#rate, error: null, sleepAt: null };
    deps.backend.subscribe(() => this.#onBackend());
    const keeper = deps.backend.keeper;
    keeper?.onPosition((p, sent) => {
      const position: PendingPosition = { positionSeconds: p.positionSeconds, durationSeconds: p.durationSeconds, recordedAt: p.recordedAt };
      if (sent) deps.positionSent?.(p.accountId, p.itemId, position);
      else deps.positionKept?.(p.accountId, p.itemId, position);
    });
    if (keeper) onManualWorkflowChange((itemId) => keeper.workflowChosen(itemId));
  }

  /** Whether the backend keeps the place of what plays now by itself. */
  #kept(): boolean { return !!this.#current && this.backend.keeper?.now()?.itemId === this.#current.itemId; }

  /** What the backend plays was not started here (a car, a headset, the next of a list, or before the page was): it is what plays now. */
  #follow(): void {
    const keeper = this.backend.keeper;
    if (!keeper) return;
    const now = keeper.now();
    if (!now) {
      if (this.#current?.kind === "audio") { this.#current = null; this.#error = null; }
      return;
    }
    if (this.#current?.itemId === now.itemId) return;
    this.#stopWorkflowSession();
    // A video it took the place of is kept where it last was.
    if (this.#current?.kind === "video") void this.#saveAs(this.#current.itemId, this.#lastState, true, false);
    this.#advance++;
    this.#queue = [];
    this.#error = null;
    this.#lastSaved = null;
    this.#wasPlaying = false;
    this.#current = { itemId: now.itemId, title: now.title, sourceTitle: now.sourceTitle, imageUrl: now.imageUrl, kind: "audio", from: now.from };
    if (now.rate !== this.#rate && (RATES as readonly number[]).includes(now.rate)) { this.#rate = now.rate; this.#deps.rateStore?.set(now.rate); }
    if (now.sleepAt !== this.#sleepAt) this.#setSleep(now.sleepAt);
  }

  getSnapshot = (): PlayerSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #emit(): void {
    this.#snapshot = { now: this.#current, state: this.#current ? this.backend.state() : IDLE_STATE, rate: this.#rate, error: this.#error, sleepAt: this.#sleepAt };
    for (const l of this.#listeners) l();
  }

  #onBackend(): void {
    // Timers may run late in the background, so every report from the backend also checks the sleep timer.
    this.#checkSleep();
    this.#follow();
    const s = this.backend.state();
    this.#lastState = s;
    this.#workflowSession?.tally.report(s, this.#playbackNow(), this.#rate);
    if (this.#current && s.failed && !this.#error) {
      this.#error = this.#current.from === "device"
        ? app.player.errors.deviceFailed
        : app.player.errors.publisherFailed;
    }
    // Pausing or reaching the end saves straight away; while playing, now and then.
    const stopped = this.#wasPlaying && !s.playing;
    this.#wasPlaying = s.playing;
    if (stopped) void this.flush();
    else if (s.playing) void this.#save(false, false);
    this.#requestWorkflowCheck();
    this.#emit();
    const ended = s.ended && !this.#wasEnded;
    this.#wasEnded = s.ended;
    if (ended && !this.#kept()) void this.#playNext();
  }

  /**
   * At the end of an item, the next one in its list: the first of the same kind (audio or video) that is not Finished or Ignored.
   * An item that can't be read now is passed over. Anything the person does meanwhile comes first.
   */
  async #playNext(): Promise<void> {
    const advance = this.#advance;
    const kind = this.#current?.kind;
    const moved = () => advance !== this.#advance || !this.backend.state().ended;
    // The finished item's last change of state is sent first: opening another item ends its session.
    await this.#workflowRun;
    const queue = [...this.#queue];
    while (!moved() && queue.length) {
      const id = queue.shift()!;
      const item = await this.#deps.nextItem?.(id).catch(() => null);
      if (moved()) return;
      if (!item || item.media.kind !== kind || item.workflow === "finished" || item.workflow === "ignored") continue;
      await this.open(item, { queue, next: true });
      return;
    }
  }

  async #runWorkflowCheck(): Promise<void> {
    try { await this.#advanceWorkflow(); } finally { this.#workflowRunning = false; }
    if (!this.#workflowCheckPending) return;
    this.#workflowCheckPending = false;
    this.#requestWorkflowCheck();
    await this.#workflowRun;
  }

  #requestWorkflowCheck(): void {
    if (!this.#deps.setPlaybackWorkflow) return;
    if (this.#workflowRunning) { this.#workflowCheckPending = true; return; }
    this.#workflowRunning = true;
    this.#workflowRun = this.#runWorkflowCheck();
  }

  /**
   * In progress after IN_PROGRESS_AFTER_SECONDS of real playing, Finished once playing has gone on in the end of the item (see
   * playbackFinishPoint and PlaybackTally). Each step is sent when it is reached and the next waits for its answer. A refusal,
   * which is how a state set by hand elsewhere shows up, ends the session: nothing more is changed by this playback.
   */
  async #advanceWorkflow(): Promise<void> {
    const session = this.#workflowSession;
    if (!session || session.cancelled || !this.#deps.setPlaybackWorkflow) return;
    for (;;) {
      if (this.#workflowSession !== session || session.cancelled) return;
      let target: "inprogress" | "finished" | null = null;
      if (session.tally.playedToTheEnd(this.backend.state())) target = "finished";
      else if (canPlaybackStart(session.workflow) && session.tally.played >= IN_PROGRESS_AFTER_SECONDS) target = "inprogress";
      if (!target) return;

      let result: { applied: boolean; workflowRevision: number };
      try {
        result = await this.#deps.setPlaybackWorkflow(session.itemId, session.workflow, target, {
          sessionId: session.sessionId,
          expectedWorkflowRevision: session.expectedWorkflowRevision,
          startedWorkflowRevision: session.startedWorkflowRevision,
        });
      } catch {
        if (this.#workflowSession === session) this.#stopWorkflowSession();
        return;
      }
      if (this.#workflowSession !== session || session.cancelled) return;
      if (!result.applied || target === "finished") { this.#stopWorkflowSession(); return; }
      session.workflow = target;
      session.expectedWorkflowRevision = result.workflowRevision;
    }
  }

  #stopWorkflowSession(): void {
    const session = this.#workflowSession;
    if (!session) return;
    session.cancelled = true;
    session.stopManualWatch();
    this.#workflowSession = null;
  }

  #startWorkflowSession(item: PlayableItem): void {
    this.#stopWorkflowSession();
    if (item.media.kind === "audio" && this.backend.keeper) return;
    if (!this.#deps.setPlaybackWorkflow || !canPlaybackMove(item.workflow)) return;
    const session: WorkflowSession = {
      itemId: item.id, sessionId: newPlaybackSessionId(), workflow: item.workflow,
      expectedWorkflowRevision: item.workflowRevision, startedWorkflowRevision: item.workflowRevision,
      tally: new PlaybackTally(), cancelled: false, stopManualWatch: () => {},
    };
    // Choosing a state by hand, here, ends the session; a state set on another device is caught by the server (see changeState).
    session.stopManualWatch = onManualWorkflowChange((itemId) => { if (itemId === session.itemId) this.#stopWorkflowSession(); });
    this.#workflowSession = session;
  }

  /** Where positions not yet on the server are kept: this device's store for the signed-in account. Sends what it holds. */
  setPendingStore(store: LateStore<PendingPosition> | null): void {
    this.#pending = store;
    void this.sendPending();
  }

  /** Whether positions recorded here are still waiting for the server. */
  hasPending(): boolean {
    return !!this.#pending && Object.keys(this.#pending.all()).length > 0;
  }

  /** An item's position: the server's, or one recorded on this device after it and not sent yet. */
  positionFor(itemId: string, server: PlaybackPosition | null): PlaybackPosition | null {
    const local = this.#pending?.all()[itemId];
    if (!local) return server;
    if (server && Date.parse(server.updatedAt) >= Date.parse(local.recordedAt)) return server;
    return { positionSeconds: local.positionSeconds, durationSeconds: local.durationSeconds ?? server?.durationSeconds ?? null, updatedAt: local.recordedAt };
  }

  /** Send the positions recorded here that the server doesn't have yet, oldest first; stops at the first that can't be sent. */
  sendPending(): Promise<void> {
    this.#sending ??= this.#sendPending().finally(() => { this.#sending = null; });
    return this.#sending;
  }

  async #sendPending(): Promise<void> {
    const store = this.#pending;
    if (!store) return;
    const waiting = Object.entries(store.all()).sort((a, b) => a[1].recordedAt.localeCompare(b[1].recordedAt));
    for (const [itemId, p] of waiting) {
      try {
        await this.#deps.savePosition(itemId, p.positionSeconds, p.durationSeconds, { keepalive: false, recordedAt: p.recordedAt });
        store.remove(itemId, p);
      } catch (err) {
        if (this.#deps.worthRetrying?.(err) ?? true) break;
        store.remove(itemId, p);
      }
    }
    this.#emit();
  }

  /** Is this item the one loaded in the player? */
  isCurrent(itemId: string): boolean {
    return this.#current?.itemId === itemId;
  }

  /** Load an item's media and play it from where it was left (on any device). `queue`: the items that play after it, in order; `next`: it plays by itself after another, unless something stops that. */
  async open(item: PlayableItem, opts: { autoplay?: boolean; queue?: readonly string[]; next?: boolean } = {}): Promise<void> {
    if (this.#current?.itemId === item.id) { if (opts.autoplay !== false) await this.backend.play(); return; }
    const advance = ++this.#advance;
    this.#stopWorkflowSession();
    await this.flush();
    const stopped = () => !!opts.next && advance !== this.#advance;
    if (stopped()) return;
    const token = ++this.#opening;
    const local = (await this.#deps.deviceCopy?.(item.id).catch(() => null)) ?? null;
    if (token !== this.#opening || stopped()) return;
    const from: NowPlaying["from"] = local ? "device" : "publisher";
    const url = local ?? item.media.url;
    this.#error = null;
    // A publisher's file only over a secure connection: the page's policy requires it, and the apps' native player follows suit.
    if (from === "publisher" && !/^https:\/\//i.test(url)) {
      this.#error = app.player.errors.notSecure;
      this.#emit();
      return;
    }
    this.#queue = [...(opts.queue ?? [])];
    this.#current = { itemId: item.id, title: item.title, sourceTitle: item.sourceTitle, imageUrl: item.imageUrl, ...(item.art !== undefined ? { art: item.art } : {}), kind: item.media.kind, from };
    this.#startWorkflowSession(item);
    const playback = this.positionFor(item.id, item.playback);
    const startAt = resumePoint(playback);
    // Counted as saved where playback starts, so opening and closing without playing doesn't move the position back.
    this.#lastSaved = playback ? { at: this.#now(), position: startAt } : null;
    this.#wasPlaying = false;
    this.#wasEnded = false;
    // The apps' own players fetch the picture themselves, with no session: only a publisher's https picture can reach them (the show's art
    // as this app serves it is for the page and its media controls, see `playerArtwork`).
    const artwork = item.imageUrl && /^https:\/\//.test(item.imageUrl) ? item.imageUrl : null;
    this.backend.load({
      url, kind: item.media.kind, type: item.media.type, title: item.title, artist: item.sourceTitle, artwork,
      item: { itemId: item.id, imageUrl: item.imageUrl, known: !!playback, workflow: item.workflow, workflowRevision: item.workflowRevision, queue: this.#queue },
    }, { startAt, rate: this.#rate, autoplay: opts.autoplay !== false });
    this.#emit();
  }

  play(): Promise<void> { return this.backend.play(); }
  pause(): void { this.#advance++; this.backend.pause(); }
  toggle(): void { if (this.backend.state().playing) this.pause(); else void this.play(); }
  seek(seconds: number): void { this.backend.seek(seconds); }
  skip(delta: number): void { this.backend.seek(this.backend.state().position + delta); }
  back(): void { this.skip(-SKIP_BACK_SECONDS); }
  forward(): void { this.skip(SKIP_FORWARD_SECONDS); }

  setRate(rate: number): void {
    this.#rate = rate;
    this.backend.setRate(rate);
    this.#deps.rateStore?.set(rate);
    this.#emit();
  }

  /**
   * Pause in `minutes` (counted on this device's clock, playing or not), or turn the timer off with null.
   * It carries over to the next episode and ends when the player closes.
   */
  setSleepTimer(minutes: number | null): void {
    this.#setSleep(minutes === null ? null : this.#now() + minutes * 60_000);
    this.backend.keeper?.setSleep(this.#sleepAt);
    this.#emit();
  }

  #setSleep(at: number | null): void {
    if (this.#sleepTimer) clearTimeout(this.#sleepTimer);
    this.#sleepTimer = at === null ? null : setTimeout(() => this.#checkSleep(), Math.max(0, at - this.#now()));
    this.#sleepAt = at;
  }

  #checkSleep(): void {
    if (this.#sleepAt === null || this.#now() < this.#sleepAt) return;
    this.setSleepTimer(null);
    // Always, so an episode still loading doesn't start playing afterwards (the backend drops its wish to play).
    // An item that ends as the timer runs out is the last one.
    this.#wasEnded = this.backend.state().ended;
    this.pause();
  }

  /** Stop, keep the position, and empty the player. */
  async close(): Promise<void> {
    this.#advance++;
    if (this.#sleepAt !== null) this.setSleepTimer(null);
    this.#stopWorkflowSession();
    await this.flush();
    this.#opening++;
    this.#queue = [];
    this.#current = null;
    this.#error = null;
    this.backend.unload();
    this.#emit();
  }

  /** Save the position now if it changed (on pause, close, and when the page goes away). */
  flush(opts: { keepalive?: boolean } = {}): Promise<void> {
    return this.#save(true, opts.keepalive ?? false);
  }

  async #save(force: boolean, keepalive: boolean): Promise<void> {
    const cur = this.#current;
    if (!cur || this.#kept()) return;
    await this.#saveAs(cur.itemId, this.backend.state(), force, keepalive);
  }

  async #saveAs(itemId: string, s: BackendState, force: boolean, keepalive: boolean): Promise<void> {
    const position = s.ended && s.duration !== null ? s.duration : s.position;
    const now = this.#now();
    if (!shouldSave(this.#lastSaved, position, now, force)) return;
    this.#lastSaved = { at: now, position };
    // Kept on the device first, so the position survives a failed request, the app closing, or the page going away.
    const kept: PendingPosition = { positionSeconds: position, durationSeconds: s.duration, recordedAt: new Date(now).toISOString() };
    this.#pending?.put(itemId, kept);
    try {
      await this.#deps.savePosition(itemId, position, s.duration, { keepalive });
      this.#pending?.remove(itemId, kept);
      // The connection works: send anything still waiting from before.
      if (this.hasPending()) void this.sendPending();
    } catch (err) {
      if (this.#deps.worthRetrying && !this.#deps.worthRetrying(err)) this.#pending?.remove(itemId, kept);
      // Offline or signed out: playback goes on; the position is sent when the connection is back, or by a later save.
      this.#lastSaved = { at: now, position: Number.NEGATIVE_INFINITY };
    }
  }
}
