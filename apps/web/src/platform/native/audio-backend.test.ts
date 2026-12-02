import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PlaybackSource, PlayerBackend } from "../../player/backend.ts";
import { IDLE_STATE } from "../../player/backend.ts";
import { AppPlayerBackend, NativeAudioBackend } from "./audio-backend.ts";
import type { AudioPlugin } from "./audio-backend.ts";

/**
 * Stands in for @mediagrid/capacitor-native-audio: a model of the system player (what it holds, what the lock screen shows,
 * where it is), and the events the test can fire. Creating a second player while one exists fails, as the plugin does.
 */
function fakePlugin(opts: { duration?: number } = {}) {
  const native = { exists: false, creates: 0, plays: 0, source: "", title: "", artist: "", seekBack: 0, seekForward: 0, time: 0, rate: 1, playing: false };
  const cb: { ready?: () => void; end?: () => void; status?: (r: { status: "playing" | "paused" | "stopped" }) => void } = {};
  const plugin = {
    create: async (p: { audioSource: string; friendlyTitle: string; artistName?: string; seekBackwardTime?: number; seekForwardTime?: number }) => {
      if (native.exists) throw new Error("exists");
      Object.assign(native, { exists: true, creates: native.creates + 1, source: p.audioSource, title: p.friendlyTitle, artist: p.artistName, seekBack: p.seekBackwardTime, seekForward: p.seekForwardTime, time: 0, rate: 1, playing: false });
      return { success: true };
    },
    initialize: async () => ({ success: true }),
    changeAudioSource: async (p: { source: string }) => { native.source = p.source; native.time = 0; },
    changeMetadata: async (p: { friendlyTitle?: string }) => { native.title = p.friendlyTitle ?? native.title; },
    getDuration: async () => ({ duration: opts.duration ?? 600 }),
    getCurrentTime: async () => ({ currentTime: native.time }),
    play: async () => { native.plays++; native.playing = true; },
    pause: async () => { native.playing = false; },
    seek: async (p: { timeInSeconds: number }) => { native.time = p.timeInSeconds; },
    setRate: async (p: { rate: number }) => { native.rate = p.rate; },
    destroy: async () => { if (!native.exists) throw new Error("none"); native.exists = false; native.playing = false; },
    onAudioReady: async (_: unknown, f: () => void) => { cb.ready = f; return { callbackId: "r" }; },
    onAudioEnd: async (_: unknown, f: () => void) => { cb.end = f; return { callbackId: "e" }; },
    onPlaybackStatusChange: async (_: unknown, f: (r: { status: "playing" | "paused" | "stopped" }) => void) => { cb.status = f; return { callbackId: "s" }; },
  };
  return { plugin: plugin as unknown as AudioPlugin, native, cb, setTime: (t: number) => { native.time = t; } };
}

/** The plugin's calls are all promises that settle at once: a turn of the event loop lets everything queued behind them run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const src = (url: string, over: Partial<PlaybackSource> = {}): PlaybackSource => ({ url, kind: "audio", type: "audio/mpeg", title: "Episode", artist: "Slow Radio", ...over });
/** A backend over a fake system player, removed when the test ends so none of its timers (position polling, the ready timeout) outlives it. */
function backendFor(t: TestContext, f = fakePlugin()) {
  const b = new NativeAudioBackend(f.plugin);
  t.after(() => b.unload());
  return { f, b };
}

test("loading creates the system player with lock-screen details, then starts where it was left at the chosen speed", async (t) => {
  const { f, b } = backendFor(t);
  b.load(src("https://cdn.example/a.mp3"), { startAt: 118.6, rate: 1.5, autoplay: true });
  assert.equal(b.state().buffering, true);
  await settle();
  assert.deepEqual([f.native.exists, f.native.source, f.native.title, f.native.artist, f.native.playing], [true, "https://cdn.example/a.mp3", "Episode", "Slow Radio", false], "created, not yet playing: the file is not ready");
  assert.ok(f.native.seekBack > 0 && f.native.seekForward > 0, "the lock screen offers skipping back and forward");
  f.cb.ready!();
  await settle();
  assert.deepEqual([f.native.time, f.native.rate, f.native.playing, f.native.plays], [119, 1.5, true, 1]);
  assert.equal(b.state().duration, 600);
  f.cb.ready!();
  await settle();
  assert.equal(f.native.plays, 1, "ready again after a seek doesn't start over");
  assert.equal(f.native.time, 119);
});

test("play state follows the system's controls, the position is read while playing and when paused from the lock screen", async (t) => {
  const { f, b } = backendFor(t);
  b.load(src("file:///d/a.mp3"), { startAt: 0, rate: 1, autoplay: false });
  await settle();
  f.cb.ready!();
  await settle();
  assert.equal(f.native.plays, 0, "no autoplay");
  f.cb.status!({ status: "playing" });
  assert.equal(b.state().playing, true);
  f.setTime(42.5);
  f.cb.status!({ status: "paused" });
  await settle();
  assert.deepEqual([b.state().playing, b.state().position], [false, 42.5]);
  f.cb.end!();
  assert.deepEqual([b.state().ended, b.state().position], [true, 600]);
  await b.play();
  assert.deepEqual([b.state().ended, b.state().position, f.native.playing], [false, 0, true], "play after the end starts again");
});

test("another item reuses the player; unloading removes it; a player left from before a reload is removed first", async (t) => {
  const { f, b } = backendFor(t);
  b.load(src("https://x/1.mp3"), { startAt: 0, rate: 1, autoplay: true });
  await settle();
  f.cb.ready!();
  await settle();
  b.load(src("https://x/2.mp3", { title: "Next" }), { startAt: 30, rate: 2, autoplay: true });
  await settle();
  assert.deepEqual([f.native.creates, f.native.source, f.native.title], [1, "https://x/2.mp3", "Next"], "the same system player, with the new item's details");
  f.cb.ready!();
  await settle();
  assert.deepEqual([f.native.time, f.native.rate, f.native.playing], [30, 2, true]);
  b.unload();
  assert.deepEqual(b.state(), IDLE_STATE);
  b.load(src("https://x/3.mp3"), { startAt: 0, rate: 1, autoplay: false });
  await settle();
  assert.deepEqual([f.native.creates, f.native.exists, f.native.source, b.state().failed], [2, true, "https://x/3.mp3", false], "unloading finishes before the next player is made");

  const g = fakePlugin();
  await g.plugin.create({ audioId: "purss-player", audioSource: "old", friendlyTitle: "old", useForNotification: true });
  const fresh = new NativeAudioBackend(g.plugin);
  t.after(() => fresh.unload());
  fresh.load(src("https://x/4.mp3"), { startAt: 0, rate: 1, autoplay: false });
  await settle();
  assert.deepEqual([g.native.creates, g.native.source, fresh.state().failed], [2, "https://x/4.mp3", false], "the old player was removed and a new one made");
});

test("a file that can't be created, or never gets ready, has failed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const refusing = fakePlugin();
  refusing.plugin.create = async () => { throw new Error("bad source"); };
  const { b } = backendFor(t, refusing);
  b.load(src("https://x/bad.mp3"), { startAt: 0, rate: 1, autoplay: true });
  await settle();
  assert.equal(b.state().failed, true);

  const { b: slow } = backendFor(t);
  slow.load(src("https://x/slow.mp3"), { startAt: 0, rate: 1, autoplay: true });
  await settle();
  assert.equal(slow.state().failed, false, "still waiting for the file");
  t.mock.timers.tick(31_000);
  assert.equal(slow.state().failed, true);
});

class Recorder implements PlayerBackend {
  readonly supportsVideo = true;
  loaded: string | null = null;
  unloaded = 0;
  #l = new Set<() => void>();
  load(s: PlaybackSource) { this.loaded = s.url; for (const l of this.#l) l(); }
  async play() {}
  pause() {}
  seek() {}
  setRate() {}
  view() { return null; }
  state() { return { ...IDLE_STATE, position: this.loaded ? 1 : 0 }; }
  subscribe(fn: () => void) { this.#l.add(fn); return () => this.#l.delete(fn); }
  unload() { this.unloaded++; this.loaded = null; }
}

test("the apps play audio natively and video in the page", () => {
  const audio = new Recorder();
  const video = new Recorder();
  const b = new AppPlayerBackend(audio, video);
  let heard = 0;
  b.subscribe(() => heard++);
  b.load(src("https://x/a.mp3"), { startAt: 0, rate: 1, autoplay: true });
  assert.deepEqual([audio.loaded, video.loaded, heard], ["https://x/a.mp3", null, 1]);
  b.load(src("https://x/v.mp4", { kind: "video" }), { startAt: 0, rate: 1, autoplay: true });
  assert.deepEqual([audio.unloaded, video.loaded, heard], [1, "https://x/v.mp4", 2], "switching stops the other one");
  b.unload();
  assert.equal(video.unloaded, 1);
});

test("with the system player: a position reached offline and paused from the lock screen is kept, then sent when the connection is back", async () => {
  const { Player } = await import("../../player/player.ts");
  const { lateStore, worthRetrying } = await import("../../lib/late-writes.ts");
  const m = new Map<string, string>();
  const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } };
  const f = fakePlugin({ duration: 300 });
  let online = true;
  const sent: { position: number; recordedAt?: string }[] = [];
  const player = new Player({
    backend: new NativeAudioBackend(f.plugin), worthRetrying,
    deviceCopy: async () => "file:///d/a.mp3",
    now: () => Date.parse("2026-11-06T10:05:00.000Z"),
    savePosition: async (_id, position, _d, o) => {
      if (!online) throw Object.assign(new Error("offline"), { status: 0, code: "offline" });
      sent.push({ position, ...(o.recordedAt ? { recordedAt: o.recordedAt } : {}) });
    },
  });
  player.setPendingStore(lateStore("playback", "acc_1", storage));
  const media = { url: "https://cdn.example.org/a.mp3", kind: "audio" as const, type: "audio/mpeg", length: null };
  await player.open({ id: "itm_1", title: "Episode", sourceTitle: "Slow Radio", imageUrl: null, media, playback: { positionSeconds: 221, durationSeconds: 300, updatedAt: "2026-11-06T10:00:00.000Z" }, workflow: "toread", workflowRevision: 0 });
  await settle();
  f.cb.ready!();
  await settle();
  f.cb.status!({ status: "playing" });
  online = false;
  f.setTime(241.4);
  f.cb.status!({ status: "paused" }); // from the lock screen
  await settle();
  assert.equal(sent.length, 0);
  assert.equal(player.positionFor("itm_1", { positionSeconds: 221, durationSeconds: 300, updatedAt: "2026-11-06T10:00:00.000Z" })?.positionSeconds, 241.4, "kept on the device");
  online = true;
  await player.sendPending();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.position, 241.4);
  assert.ok(sent[0]!.recordedAt, "sent with when it was recorded");
  assert.equal(player.hasPending(), false);
  await player.close();
});

test("playing again before the paused position is read stays playing", async (t) => {
  const { f, b } = backendFor(t);
  b.load(src("file:///d/a.mp3"), { startAt: 0, rate: 1, autoplay: true });
  await settle();
  f.cb.ready!();
  await settle();
  f.cb.status!({ status: "playing" });
  f.cb.status!({ status: "paused" });
  f.cb.status!({ status: "playing" });
  await settle();
  assert.equal(b.state().playing, true);
});
