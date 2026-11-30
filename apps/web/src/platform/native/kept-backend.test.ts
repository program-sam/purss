import { test } from "node:test";
import assert from "node:assert/strict";
import type { PlaybackSource, PlayerBackend } from "../../player/backend.ts";
import { IDLE_STATE } from "../../player/backend.ts";
import { Player } from "../../player/player.ts";
import type { PlayableItem, PendingPosition } from "../../player/player.ts";
import { noteManualWorkflowChange } from "../../state/workflow-intent.ts";
import { AppPlayerBackend } from "./audio-backend.ts";
import { KeptAudioBackend } from "./kept-backend.ts";
import type { NativeNow, NativePosition, PurssPlayerPlugin } from "./player-plugin.ts";

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const playing = (itemId: string, over: Partial<NativeNow> = {}): NativeNow => ({ item: { itemId, title: `T ${itemId}`, sourceTitle: "Slow Radio", imageUrl: null, from: "publisher" }, position: 10, duration: 600, playing: true, buffering: false, ended: false, failed: false, rate: 1, sleepAt: null, ...over });

function fake(atStart: NativeNow = { item: null }, waiting: NativePosition[] = []) {
  const calls: string[] = [];
  const on: Record<string, (v: never) => void> = {};
  let loaded: ((n: NativeNow) => void) | null = null;
  const plugin = {
    load: (o: { itemId: string; startAt: number; known: boolean; queue: readonly string[] }) => { calls.push(`load ${o.itemId} at ${o.startAt} known ${o.known} then ${o.queue.join(",")}`); return new Promise<NativeNow>((r) => { loaded = r; }); },
    play: async () => { calls.push("play"); }, pause: async () => { calls.push("pause"); }, seek: async (o: { seconds: number }) => { calls.push(`seek ${o.seconds}`); },
    setRate: async (o: { rate: number }) => { calls.push(`rate ${o.rate}`); }, setSleep: async (o: { at: number | null }) => { calls.push(`sleep ${o.at}`); },
    workflowChosen: async (o: { itemId: string }) => { calls.push(`chosen ${o.itemId}`); }, close: async () => { calls.push("close"); },
    now: async () => ({ ...atStart, waiting }),
    addListener: async (event: string, l: (v: never) => void) => { on[event] = l; return { remove: async () => {} }; },
  } as unknown as PurssPlayerPlugin;
  return { plugin, calls, state: (n: NativeNow) => on.state!(n as never), position: (p: NativePosition) => on.position!(p as never), sent: (p: NativePosition) => on.sent!(p as never), answer: (n: NativeNow) => loaded!(n) };
}

class Video implements PlayerBackend {
  readonly supportsVideo = true;
  s = IDLE_STATE; unloaded = 0; l = new Set<() => void>();
  load() { this.s = { ...IDLE_STATE, playing: true }; for (const x of this.l) x(); }
  async play() {} pause() {} seek() {} setRate() {} view() { return null; } state() { return this.s; }
  subscribe(f: () => void) { this.l.add(f); return () => this.l.delete(f); }
  unload() { this.unloaded++; this.s = IDLE_STATE; for (const x of this.l) x(); }
}

const item = (over: Partial<PlayableItem> = {}): PlayableItem => ({ id: "itm_1", title: "Episode", sourceTitle: "Slow Radio", imageUrl: null, media: { url: "https://x/a.mp3", kind: "audio", type: "audio/mpeg", length: null }, playback: null, workflow: "toread", workflowRevision: 3, ...over });

function make(f: ReturnType<typeof fake>) {
  const video = new Video();
  const saves: string[] = [];
  const at: number[] = [];
  const moves: string[] = [];
  const asked: string[] = [];
  const kept: [string, string, PendingPosition][] = [];
  const sent: string[] = [];
  const player = new Player({
    backend: new AppPlayerBackend(new KeptAudioBackend(f.plugin), video),
    savePosition: async (id, position) => { saves.push(id); at.push(position); },
    setPlaybackWorkflow: async (id, _f, to, p) => { moves.push(`${id} ${to}`); return { applied: true, workflowRevision: p.expectedWorkflowRevision + 1 }; },
    nextItem: async (id) => { asked.push(id); return item({ id }); },
    positionKept: (a, id, p) => { kept.push([a, id, p]); }, positionSent: (_a, id) => { sent.push(id); },
  });
  return { player, video, saves, at, moves, asked, kept, sent };
}

test("audio is left to the app's player: it gets what comes after, and the page saves, moves and starts nothing", async () => {
  const f = fake();
  const h = make(f);
  await settle();
  await h.player.open(item({ playback: { positionSeconds: 100, durationSeconds: 600, updatedAt: "" } }), { queue: ["itm_2", "itm_3"] });
  assert.equal(f.calls.at(-1), "load itm_1 at 98 known true then itm_2,itm_3");
  f.state(playing("itm_old"));
  assert.equal(h.player.getSnapshot().now?.itemId, "itm_1", "a report of what was loaded before says nothing about this one");
  f.answer(playing("itm_1", { position: 98 }));
  await settle();
  for (let i = 0; i < 60; i++) f.state(playing("itm_1", { position: 98 + i }));
  f.state(playing("itm_1", { position: 600, playing: false, ended: true }));
  await h.player.flush();
  await settle();
  assert.deepEqual([h.saves, h.moves, h.asked], [[], [], []]);
  f.state(playing("itm_2"));
  assert.deepEqual([h.player.getSnapshot().now?.title, h.player.getSnapshot().state.playing], ["T itm_2", true], "the next one, started there, shows here");
});

test("what a car started is what the page shows, also when the page starts later, with its speed and sleep timer", async () => {
  const f = fake(playing("itm_car", { rate: 1.5, sleepAt: Date.now() + 60_000 }));
  const h = make(f);
  await settle();
  const s = h.player.getSnapshot();
  assert.deepEqual([s.now?.itemId, s.state.position, s.rate, s.sleepAt !== null], ["itm_car", 10, 1.5, true]);
  h.player.setSleepTimer(null);
  h.player.toggle();
  assert.deepEqual(f.calls, ["sleep null", "pause"]);
  f.state({ item: null });
  assert.equal(h.player.getSnapshot().now, null, "the player was emptied");
});

test("a video plays in the page as before, and gives way to an episode started in a car", async () => {
  const f = fake();
  const h = make(f);
  await settle();
  await h.player.open(item({ id: "vid", media: { url: "https://x/v.mp4", kind: "video", type: "video/mp4", length: null } }));
  assert.equal(h.player.getSnapshot().now?.kind, "video");
  h.video.s = { ...h.video.s, position: 120, duration: 600 };
  for (const l of h.video.l) l();
  h.video.s = { ...h.video.s, position: 127 };
  for (const l of h.video.l) l();
  f.state(playing("itm_car"));
  assert.deepEqual([h.player.getSnapshot().now?.itemId, h.video.unloaded], ["itm_car", 1]);
  await settle();
  assert.deepEqual([h.saves.at(-1), h.at.at(-1)], ["vid", 127], "the video keeps the place it was left at");
});

test("positions it records reach the page's store until the server has them; a state chosen by hand is passed on", async () => {
  const p: NativePosition = { accountId: "acc_1", itemId: "itm_1", positionSeconds: 50, durationSeconds: 600, recordedAt: "2026-11-30T10:00:00.000Z" };
  const f = fake({ item: null }, [p]);
  const h = make(f);
  await settle();
  assert.deepEqual(h.kept, [["acc_1", "itm_1", { positionSeconds: 50, durationSeconds: 600, recordedAt: p.recordedAt }]]);
  f.sent(p);
  assert.deepEqual(h.sent, ["itm_1"]);
  noteManualWorkflowChange("itm_1");
  assert.equal(f.calls.at(-1), "chosen itm_1");
});

test("a file it refuses has failed; unloading closes it", async () => {
  const f = fake();
  const b = new KeptAudioBackend({ ...f.plugin, load: async () => { throw new Error("no"); } } as PurssPlayerPlugin);
  const src: PlaybackSource = { url: "https://x/a.mp3", kind: "audio", type: null, item: { itemId: "itm_1", imageUrl: null, known: false, workflow: "toread", workflowRevision: 0, queue: [] } };
  b.load(src, { startAt: 0, rate: 1, autoplay: true });
  await settle();
  assert.equal(b.state().failed, true);
  b.unload();
  assert.deepEqual([b.state(), f.calls.at(-1)], [IDLE_STATE, "close"]);
});
