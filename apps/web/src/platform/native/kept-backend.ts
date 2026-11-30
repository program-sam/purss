import type { BackendKeeper, BackendNow, BackendState, PlaybackSource, PlayerBackend } from "../../player/backend.ts";
import { IDLE_STATE } from "../../player/backend.ts";
import { PurssPlayer } from "./player-plugin.ts";
import type { NativeNow, NativePosition, PurssPlayerPlugin } from "./player-plugin.ts";

/**
 * The Android app's audio: its own player service, which keeps the place by itself and may be started by a car or a headset. This
 * shows what it plays and passes the controls on; the service reports every change and, while playing, every second.
 */
export class KeptAudioBackend implements PlayerBackend {
  readonly supportsVideo = false;
  readonly keeper: BackendKeeper;
  #plugin: PurssPlayerPlugin;
  #listeners = new Set<() => void>();
  #positions = new Set<Parameters<BackendKeeper["onPosition"]>[0]>();
  #state: BackendState = IDLE_STATE;
  #now: BackendNow | null = null;
  /** Calls still being answered: reports meanwhile are of what was loaded before. */
  #loading = 0;
  #rate = 1;

  constructor(plugin: PurssPlayerPlugin = PurssPlayer) {
    this.#plugin = plugin;
    this.keeper = {
      now: () => this.#now,
      setSleep: (at) => { void this.#plugin.setSleep({ at }).catch(() => undefined); },
      workflowChosen: (itemId) => { void this.#plugin.workflowChosen({ itemId }).catch(() => undefined); },
      onPosition: (listener) => { this.#positions.add(listener); return () => this.#positions.delete(listener); },
    };
    void plugin.addListener("state", (n) => { if (!this.#loading) this.#take(n); });
    void plugin.addListener("position", (p) => this.#tell(p, false));
    void plugin.addListener("sent", (p) => this.#tell(p, true));
    // Already playing when the page starts: a car or a headset started it, or the app was swiped away.
    void plugin.now().then((n) => { for (const p of n.waiting) this.#tell(p, false); if (!this.#loading) this.#take(n); }).catch(() => undefined);
  }

  #tell(p: NativePosition, sent: boolean): void { for (const l of this.#positions) l(p, sent); }
  #emit(): void { for (const l of this.#listeners) l(); }

  #take(n: NativeNow): void {
    if (!n.item && !this.#now) return;
    this.#now = n.item ? { ...n.item, rate: n.rate ?? this.#rate, sleepAt: n.sleepAt ?? null } : null;
    this.#state = n.item
      ? { position: n.position ?? 0, duration: n.duration ?? null, playing: n.playing ?? false, buffering: n.buffering ?? false, ended: n.ended ?? false, failed: n.failed ?? false }
      : IDLE_STATE;
    this.#emit();
  }

  load(source: PlaybackSource, opts: { startAt: number; rate: number; autoplay: boolean }): void {
    const item = source.item!;
    this.#rate = opts.rate;
    this.#now = { itemId: item.itemId, title: source.title ?? "", sourceTitle: source.artist ?? "", imageUrl: item.imageUrl, from: source.url.startsWith("https:") ? "publisher" : "device", rate: opts.rate, sleepAt: this.#now?.sleepAt ?? null };
    this.#state = { ...IDLE_STATE, position: opts.startAt, buffering: opts.autoplay };
    this.#emit();
    this.#loading++;
    void this.#plugin.load({
      itemId: item.itemId, title: source.title ?? "", sourceTitle: source.artist ?? "", imageUrl: item.imageUrl, url: source.url,
      startAt: opts.startAt, known: item.known, duration: null, rate: opts.rate, autoplay: opts.autoplay,
      workflow: item.workflow, workflowRevision: item.workflowRevision, queue: item.queue,
    }).then((n) => { if (!--this.#loading) this.#take(n); }, () => {
      if (--this.#loading) return;
      this.#state = { ...this.#state, failed: true, buffering: false };
      this.#emit();
    });
  }

  async play(): Promise<void> { await this.#plugin.play().catch(() => undefined); }
  pause(): void { void this.#plugin.pause().catch(() => undefined); }
  seek(seconds: number): void {
    const to = Math.max(0, Math.min(seconds, this.#state.duration ?? Infinity));
    this.#state = { ...this.#state, position: to, ended: false };
    this.#emit();
    void this.#plugin.seek({ seconds: to }).catch(() => undefined);
  }
  setRate(rate: number): void { this.#rate = rate; void this.#plugin.setRate({ rate }).catch(() => undefined); }
  view(): HTMLElement | null { return null; }
  state(): BackendState { return this.#state; }
  subscribe(listener: () => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }

  unload(): void {
    this.#now = null;
    this.#state = IDLE_STATE;
    this.#emit();
    void this.#plugin.close().catch(() => undefined);
  }
}
