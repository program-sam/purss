import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { app } from "@purss/translations/app";
import { MemoryOutboxStore, Outbox } from "../annotations/outbox.ts";
import { unsentWrites } from "../lib/unsent-writes.ts";
import { startConnectedApp } from "./connected-app.ts";
import type { Attached, ConnectedShell, Page, ShellPlatform } from "./connected-app.ts";
import type { PlayerBackend } from "../player/backend.ts";
import { IDLE_STATE } from "../player/backend.ts";
import type { DeviceFiles, KeyValue } from "../downloads/manager.ts";
import type { Connection } from "./native/connect.ts";
import { AWAY_MS, BUILTIN } from "./native/live-update.ts";
import type { BundleRef, Updater } from "./native/live-update.ts";

const ORIGIN = "https://ws.example";
const SAVED: Connection = { origin: ORIGIN, token: "purss_dev_secret", passkeys: false };
/** Where live-update.ts keeps the interface to switch to at the next safe moment (kept across restarts). */
const QUEUE_KEY = "purss:interface-next";
const forgot = app.platform.forget;

class FakeBackend implements PlayerBackend {
  readonly supportsVideo = false;
  playing = false;
  load(): void {}
  async play(): Promise<void> {}
  pause(): void {}
  seek(): void {}
  setRate(): void {}
  view(): HTMLElement | null { return null; }
  state() { return { ...IDLE_STATE, playing: this.playing }; }
  subscribe(): () => void { return () => {}; }
  unload(): void {}
}

type Options = {
  saved?: Connection | null;
  /** The last start couldn't remove the connection. */
  stuck?: boolean;
  /** The notice the last start left. */
  notice?: string;
  /** PURSS can't be reached to revoke the device. */
  unreachable?: boolean;
  /** Secure storage refuses to forget the connection. */
  storageRefuses?: boolean;
  /** The installed interface can't be restored. */
  resetFails?: boolean;
  /** The background job found the token refused while the app was closed. */
  refusedWhileClosed?: boolean;
  /** Interfaces the updater holds besides the installed one. */
  downloaded?: BundleRef[];
  /** The interface running now. */
  running?: BundleRef;
  /** The interface the last run queued for this start. */
  queued?: string;
};

/** What the shell and the page did to the device and the screen: the outcome of starting, disconnecting and losing it. */
type World = {
  started: boolean;
  linksOut: boolean;
  listening: boolean;
  /** Connections read from, and removed from, secure storage. */
  connectionReads: number;
  connectionForgets: number;
  /** Whether PURSS had been told to revoke the device when secure storage was asked to forget its token. */
  revokedBeforeForgetting: boolean | null;
  /** Where the shell was attached: the origin, "nobody" when not connected; null before it was. */
  attachedTo: string | null;
  policy: string | null;
  external: string[];
  revoked: boolean;
  copiesWiped: boolean;
  downloadsRemoved: boolean;
  lateWritesCleared: boolean;
  itemChangesCleared: boolean;
  hintsCleared: boolean;
  audioStopped: boolean;
  backgroundStopped: boolean;
  pushForgotten: boolean;
  noticesLeft: number;
  addressReset: boolean;
  rootReplaced: boolean;
  reloaded: boolean;
  /** Interfaces removed from the updater, and switched to, in order. */
  removedInterfaces: string[];
  appliedInterfaces: string[];
  /** What the app starting again would find, taken when the installed interface was asked for. */
  atRestart: { notice: string | null; addressReset: boolean; connectionForgotten: boolean } | null;
};

/** The shell and the page faked, recording what became of the device in a `World`. */
function build(options: Options = {}) {
  const world: World = {
    started: false, linksOut: false, listening: false, connectionReads: 0, connectionForgets: 0, revokedBeforeForgetting: null, attachedTo: null, policy: null, external: [],
    revoked: false, copiesWiped: false, downloadsRemoved: false, lateWritesCleared: false, itemChangesCleared: false, hintsCleared: false, audioStopped: false,
    backgroundStopped: false, pushForgotten: false, noticesLeft: 0, addressReset: false, rootReplaced: false, reloaded: false, removedInterfaces: [], appliedInterfaces: [], atRestart: null,
  };
  const store = new Map<string, string>();
  if (options.queued) store.set(QUEUE_KEY, options.queued);
  const keyValue: KeyValue = {
    get: (k) => store.get(k) ?? null,
    set: (k, v) => { store.set(k, v); },
    remove: (k) => { store.delete(k); },
    keys: () => [...store.keys()],
  };
  let notice: string | null = options.notice ?? null;
  let stuck = options.stuck ?? false;
  let stuckLeft: boolean | null = null;
  let shown: ((awayMs: number) => void) | null = null;
  let appChecks = 0;
  const backends: FakeBackend[] = [];
  /** Three unsent highlights and notes on the device, in memory. */
  const notes = new Outbox(new MemoryOutboxStore());
  const seeded = Promise.all([1, 2, 3].map((n) => notes.record({ accountId: "acc_1", itemId: "itm_a", annotationId: `ann_${n}`, at: "2026-11-01T10:00:00.000Z", op: "delete" })));
  let stoppedWith: PlayerBackend | null | "never" = "never";
  let restarted!: () => void;
  const restart = new Promise<void>((resolve) => { restarted = resolve; });

  const updater: Updater = {
    builtinVersion: async () => "builtin",
    current: async () => options.running ?? { id: BUILTIN, version: "" },
    download: async () => { throw new Error("not offered"); },
    downloaded: async () => options.downloaded ?? [],
    remove: async (id) => { world.removedInterfaces.push(id); },
    apply: async (id) => {
      world.appliedInterfaces.push(id);
      if (id === BUILTIN) world.atRestart = { notice, addressReset: world.addressReset, connectionForgotten: world.connectionForgets > 0 };
      if (options.resetFails && id === BUILTIN) { restarted(); throw new Error("plugin refused"); }
      if (id === BUILTIN) restarted();
    },
    failed: async () => null,
  };

  const shellPlatform: ShellPlatform = {
    createPlayerBackend: () => { const b = new FakeBackend(); backends.push(b); return b; },
    passkeys: null,
    saveFile: async () => {},
    onShare: () => () => {},
    widget: null,
    push: null,
    onOpen: () => () => {},
    onConnectReturn: () => () => {},
    appVersion: async () => null,
    appUpdates: null,
    notifier: { kind: "browser", permission: () => "default", request: async () => "default", show: () => {} },
    badge: null,
    onIntake: () => () => {},
    desktop: null,
    webView: null,
    frames: false,
  };

  const shell: ConnectedShell = {
    device: "phone",
    interfaceStarted: () => { world.started = true; },
    updater,
    storage: {
      read: async () => { world.connectionReads++; return options.saved === undefined ? SAVED : options.saved; },
      forget: async () => {
        world.connectionForgets++;
        world.revokedBeforeForgetting ??= world.revoked;
        if (options.storageRefuses) throw new Error("secure storage refuses");
      },
    },
    openExternal: (url) => { world.external.push(url); },
    listen: () => { world.listening = true; },
    attach: async (conn): Promise<Attached> => {
      world.attachedTo = conn?.origin ?? "nobody";
      return {
        platform: shellPlatform,
        connected: conn ? {
          conn,
          policy: `policy for ${conn.origin}`,
          downloads: { files: fakeFiles(world), connection: async () => "wifi" },
          appCheck: () => { appChecks++; },
          refusedWhileClosed: async () => options.refusedWhileClosed ?? false,
          forget: {
            stopAudio: async (player) => { world.audioStopped = true; stoppedWith = player; },
            stopBackground: async () => { world.backgroundStopped = true; },
            forgetPush: async () => { world.pushForgotten = true; },
            finish: () => {},
          },
        } : null,
      };
    },
    firstScreen: (n) => `first screen: ${n}`,
  };

  const page: Page = {
    origin: "https://bundled.app",
    store: keyValue,
    sendLinksOut: () => { world.linksOut = true; },
    limitTo: (policy) => { world.policy = policy; },
    onShown: (listener) => { shown = listener; },
    notices: {
      leave: (n, s) => { world.noticesLeft++; notice = n; stuckLeft = s; },
      take: () => notice,
      takeStuck: () => { const s = stuck; stuck = false; return s; },
    },
    resetAddress: () => { world.addressReset = true; },
    replaceWithRoot: () => { world.rootReplaced = true; },
    reload: () => { world.reloaded = true; },
    revokeDevice: async () => { world.revoked = true; if (options.unreachable) throw new Error("timeout"); },
    data: {
      wipeCopies: async () => { world.copiesWiped = true; },
      unsent: unsentWrites({
        notes,
        late: { count: () => 0, clear: () => { world.lateWritesCleared = true; } },
        changes: { countAll: async () => 0, clearAll: async () => { world.itemChangesCleared = true; } },
      }),
      clearHints: () => { world.hintsCleared = true; },
    },
  };

  return {
    shell,
    page,
    world,
    notes,
    seeded,
    store: keyValue,
    backends,
    appChecks: () => appChecks,
    shown: (awayMs: number) => { shown?.(awayMs); },
    leftNotice: () => ({ notice, stuck: stuckLeft }),
    stoppedWith: () => stoppedWith,
    /** Resolves once the app asked for the installed interface, the last step of forgetting the device. */
    restarted: restart,
  };
}

/** An app started through the interface callers use. */
async function setup(options: Options = {}) {
  const faked = build(options);
  await faked.seeded;
  const started = await startConnectedApp(faked.shell, faked.page);
  return {
    ...faked,
    ...started,
    /** The platform's connection, which a connected app has. */
    connection: () => { assert.ok(started.platform.connection, "connected"); return started.platform.connection; },
  };
}

function fakeFiles(world: World): DeviceFiles {
  return {
    download: async () => { throw new Error("no network"); },
    list: async () => [],
    writeText: async () => 0,
    readText: async () => null,
    readBytes: async () => null,
    remove: async () => { world.downloadsRemoved = true; },
    uri: async (name) => name,
  };
}

type Answers = Record<string, () => Response>;
let requests: string[] = [];
let answers: Answers = {};

beforeEach(() => {
  requests = [];
  // PURSS asked for an interface (500: not decided, so a check leaves the queued interface alone) and the event stream.
  answers = { "/api/app/bundle": () => new Response("", { status: 500 }) };
  mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.pathname);
    return answers[url.pathname]?.() ?? new Response("", { status: 404 });
  });
});
afterEach(() => { mock.restoreAll(); });

/** Let what the app started run: the fake shell answers at once, so a few turns of the event loop are all it takes. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Wait for something the app does on its own, however many turns it takes; only a hang ends the wait. */
async function until(done: () => boolean): Promise<void> {
  for (let turns = 0; !done(); turns++) {
    if (turns > 10_000) throw new Error("the app never did what the test waited for");
    await settle();
  }
}

test("a saved connection starts the app connected: the shell is attached to it and PURSS's policy limits the page", async () => {
  const a = await setup();
  assert.deepEqual([a.world.started, a.world.linksOut, a.world.listening, a.world.attachedTo, a.world.policy], [true, true, true, ORIGIN, `policy for ${ORIGIN}`]);
  assert.equal(a.screen, null);
  assert.equal(a.platform.connection?.origin, ORIGIN);
  assert.equal(a.platform.connection?.device, "phone");
  assert.equal(a.platform.publicOrigin(), ORIGIN);
  assert.ok(a.platform.downloads && a.platform.interfaceUpdates, "downloads and interface updates are on while connected");
  assert.equal(a.platform.keepsOtherAccountsUnsent, true, "the apps keep other accounts' unsent changes");
  assert.equal(a.appChecks(), 1, "the app's own new versions are looked for at start");
  await until(() => requests.includes("/api/app/bundle"));
});

test("an app that isn't connected shows the first screen with the last notice, and takes no part in PURSS", async () => {
  const none = await setup({ saved: null, notice: "You were disconnected", downloaded: [{ id: "old", version: "1" }, { id: BUILTIN, version: "" }] });
  assert.equal(none.world.attachedTo, "nobody");
  assert.equal(none.world.policy, null, "no connection, no policy");
  assert.equal(none.screen, "first screen: You were disconnected");
  assert.equal(none.platform.connection, null);
  assert.equal(none.platform.downloads, null);
  assert.equal(none.platform.interfaceUpdates, null);
  assert.equal(none.platform.publicOrigin(), "https://bundled.app");
  assert.equal(none.platform.keepsOtherAccountsUnsent, true);
  await until(() => none.world.removedInterfaces.length > 0);
  assert.deepEqual(none.world.removedInterfaces, ["old"], "a server's interface outlives no connection; the installed one stays");
  const res = await none.platform.transport.fetch("/api/session", {});
  assert.equal(res.status, 401);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "device_signed_out");
  await assert.rejects(Promise.resolve(none.platform.transport.picture("/api/sources/src_1/icon")), new RegExp(app.words.connectTheAppFirst));
});

test("links to other sites go to the shell's browser, and only web addresses", async () => {
  const a = await setup();
  a.platform.openExternal("https://example.com/a");
  a.platform.openExternal("javascript:alert(1)");
  a.platform.openExternal("file:///etc/passwd");
  assert.deepEqual(a.world.external, ["https://example.com/a"]);
});

test("a connection that couldn't be removed last time is tried once more and never used", async () => {
  const a = await setup({ stuck: true, notice: "stuck" });
  assert.deepEqual([a.world.connectionForgets, a.world.connectionReads, a.world.attachedTo], [1, 0, "nobody"], "the stuck token is removed again, not read: it would only be refused again");
  assert.equal(a.screen, "first screen: stuck");
});

test("a downloaded interface waiting for this start takes over before anything is shown", async () => {
  const faked = build({ running: { id: "current", version: "1" }, downloaded: [{ id: "next", version: "2" }], queued: "next" });
  let finished = false;
  void startConnectedApp(faked.shell, faked.page).then(() => { finished = true; });
  await until(() => faked.world.appliedInterfaces.length > 0);
  await settle();
  assert.deepEqual(faked.world.appliedInterfaces, ["next"]);
  assert.equal(finished, false, "the page reloads into the downloaded interface, so start-up never finishes");
  assert.deepEqual([faked.world.attachedTo, faked.world.listening, faked.world.linksOut, faked.world.connectionReads], [null, false, false, 0], "nothing of the shell starts before it");
});

test("disconnecting tells PURSS, removes everything the app kept, leaves the notice and starts again at the installed interface", async () => {
  const a = await setup({ downloaded: [{ id: "next", version: "2" }] });
  a.store.set(QUEUE_KEY, "next");
  const made = a.platform.createPlayerBackend();
  await a.connection().disconnect();
  await a.restarted;
  const w = a.world;
  assert.deepEqual([w.revoked, w.revokedBeforeForgetting], [true, true], "PURSS is told while the app still holds its token");
  assert.deepEqual([w.connectionForgets, w.audioStopped, w.backgroundStopped, w.copiesWiped, w.lateWritesCleared, w.itemChangesCleared, w.downloadsRemoved, w.pushForgotten, w.hintsCleared],
    [1, true, true, true, true, true, true, true, true]);
  assert.deepEqual(w.atRestart, { notice: forgot.disconnected, addressReset: true, connectionForgotten: true }, "the notice is left and the address reset before the app starts again");
  assert.deepEqual(w.appliedInterfaces, [BUILTIN]);
  assert.deepEqual(a.leftNotice(), { notice: forgot.disconnected, stuck: false });
  assert.equal(a.store.get(QUEUE_KEY), null, "the next PURSS decides on its own interface");
  assert.equal(a.stoppedWith(), made, "the sound that stops is the backend the page made");
});

test("disconnecting while PURSS can't be reached still removes everything, and says so", async () => {
  const a = await setup({ unreachable: true });
  await a.connection().disconnect();
  await a.restarted;
  assert.deepEqual([a.world.lateWritesCleared, a.world.itemChangesCleared, a.world.copiesWiped], [true, true, true]);
  assert.equal(a.notes.snapshot().length, 0, "the unsent highlights and notes went too");
  assert.deepEqual(a.leftNotice(), { notice: forgot.unreachable, stuck: false });
});

test("a lost device keeps the unsent highlights and notes, and the notice says how many", async () => {
  const a = await setup();
  a.connection().lost();
  await a.restarted;
  const w = a.world;
  assert.equal(w.lateWritesCleared, false, "unsent positions and progress stay");
  assert.equal(w.itemChangesCleared, true, "changes to items are not the person's own writing: they go");
  assert.equal(a.notes.snapshot().length, 3, "unsent writing is the person's own");
  assert.deepEqual([w.copiesWiped, w.downloadsRemoved, w.connectionForgets, w.backgroundStopped, w.pushForgotten], [true, true, 1, true, true]);
  assert.deepEqual(a.leftNotice(), { notice: forgot.lost(forgot.unsentKept(3, 0)), stuck: false });
  assert.equal(a.stoppedWith(), null, "no sound was started by the page");
});

test("a connection that secure storage won't remove is marked so the next start doesn't use it", async () => {
  const a = await setup({ storageRefuses: true });
  a.connection().lost();
  await a.restarted;
  const left = a.leftNotice();
  assert.equal(left.stuck, true);
  assert.equal(left.notice, forgot.lost(forgot.unsentKept(3, 0)) + forgot.stuck);
});

test("however many times the device is lost or disconnected, it is forgotten once", async () => {
  const a = await setup();
  a.connection().lost();
  a.connection().lost();
  await a.connection().disconnect();
  await a.restarted;
  assert.deepEqual([a.world.connectionForgets, a.world.noticesLeft], [1, 1]);
  assert.equal(a.leftNotice().notice, forgot.lost(forgot.unsentKept(3, 0)), "the first reason stands");
});

test("PURSS refusing the device on the event stream loses it", async () => {
  answers["/api/events"] = () => Response.json({ error: { code: "device_signed_out", message: "gone" } }, { status: 401 });
  const a = await setup();
  const stop = a.platform.transport.events(() => {});
  await a.restarted;
  stop();
  assert.ok(requests.includes("/api/events"));
  assert.deepEqual([a.world.lateWritesCleared, a.world.itemChangesCleared], [false, true], "lost, not disconnected");
  assert.equal(a.leftNotice().notice, forgot.lost(forgot.unsentKept(3, 0)));
});

test("the background job finding the token refused while the app was closed loses the device at start", async () => {
  const a = await setup({ refusedWhileClosed: true });
  await a.restarted;
  assert.equal(a.leftNotice().notice, forgot.lost(forgot.unsentKept(3, 0)));
  const quiet = await setup({ refusedWhileClosed: false });
  await settle();
  assert.equal(quiet.world.noticesLeft, 0);
});

test("when the installed interface can't be restored the page loads the root afresh", async () => {
  const a = await setup({ resetFails: true });
  a.connection().lost();
  await a.restarted;
  await until(() => a.world.rootReplaced);
  assert.deepEqual([a.world.addressReset, a.world.appliedInterfaces, a.world.rootReplaced], [true, [BUILTIN], true]);
});

test("coming back to the app looks for new versions, and an hour away takes the queued interface unless something is playing", async () => {
  const a = await setup({ running: { id: "current", version: "1" }, downloaded: [{ id: "next", version: "2" }] });
  assert.equal(a.appChecks(), 1);
  const backend = a.platform.createPlayerBackend() as FakeBackend;
  a.store.set(QUEUE_KEY, "next");
  backend.playing = true;
  a.shown(AWAY_MS);
  await settle();
  assert.equal(a.appChecks(), 2, "each return looks for a new version of the app");
  assert.deepEqual(a.world.appliedInterfaces, [], "a reload would stop the player");
  backend.playing = false;
  a.shown(AWAY_MS - 1);
  await settle();
  assert.deepEqual(a.world.appliedInterfaces, [], "not away long enough");
  a.shown(AWAY_MS);
  await until(() => a.world.appliedInterfaces.length > 0);
  assert.deepEqual(a.world.appliedInterfaces, ["next"]);
  assert.equal(a.appChecks(), 4);
});

test("the offline host is the app's own: always installed, and an update reloads the page", async () => {
  const a = await setup();
  assert.equal(a.platform.offline.installed(), true);
  assert.equal(await a.platform.offline.start(), true);
  a.platform.offline.applyUpdate();
  assert.equal(a.world.reloaded, true);
});
