import assert from "node:assert/strict";
import { test } from "node:test";
import { captureFragment, createTokenHolder, installCapture, tokenFromHash } from "./sent-capture.ts";
import type { CaptureWindow } from "./sent-capture.ts";

const TOKEN = "A".repeat(43);
const OTHER = "B".repeat(43);

test("the token is read from the fragment and the whole fragment is removed from the address first", () => {
  assert.equal(tokenFromHash(`#${TOKEN}`), TOKEN);
  assert.equal(tokenFromHash(TOKEN), TOKEN);
  for (const bad of ["", "#", "#short", `#${TOKEN}&x=1`, `#${TOKEN}/`, `#${"A".repeat(101)}`, "#a b"]) assert.equal(tokenFromHash(bad), null, bad);

  const replaced: string[] = [];
  const onSent = (p: string) => p === "/app/sent";
  assert.equal(captureFragment({ pathname: "/app/sent", search: "", hash: `#${TOKEN}` }, (u) => replaced.push(u), onSent), TOKEN);
  assert.deepEqual(replaced, ["/app/sent"], "the address that stays has no fragment");
  replaced.length = 0;
  assert.equal(captureFragment({ pathname: "/app/sent", search: "?a=1", hash: "#nonsense here" }, (u) => replaced.push(u), onSent), null);
  assert.deepEqual(replaced, ["/app/sent?a=1"], "whatever the fragment held, it is gone");
  replaced.length = 0;
  assert.equal(captureFragment({ pathname: "/app/sent", search: "", hash: "" }, (u) => replaced.push(u), onSent), null);
  assert.equal(captureFragment({ pathname: "/app/c/x", search: "", hash: `#${TOKEN}` }, (u) => replaced.push(u), onSent), null);
  assert.deepEqual(replaced, [], "no change to any other page's address");
});

test("a token is held in memory and announced; the tab going Back (or the page being hidden) clears it and tells the page once", () => {
  const holder = createTokenHolder();
  let told = 0;
  const stop = holder.subscribe(() => { told++; });
  assert.equal(holder.get(), null);
  holder.take("first");
  assert.equal(holder.get(), "first");
  assert.equal(told, 1, "the page is told");
  holder.take("second");
  assert.equal(holder.get(), "second", "a newer link replaces it");
  const before = told;
  holder.clear();
  assert.equal(holder.get(), null);
  assert.equal(told, before + 1, "and the page, which shows its card, is told");
  holder.clear();
  assert.equal(told, before + 1, "clearing what isn't there tells no one");
  stop();
  holder.take("third");
  assert.equal(told, before + 1, "a page that has gone is not told");
});

/** A window that fires capture-phase listeners before the others, in the order they were added, like a browser does at its target. */
function fakeWindow(url: string, state: unknown = null): CaptureWindow & { navigate: (hash: string, order?: readonly ("popstate" | "hashchange")[]) => void; seen: string[]; replaced: string[]; listen: (type: string, fn: () => void) => void; dispatch: (type: string, event?: { persisted?: boolean }) => void; goTo: (url: string, state: unknown) => void } {
  const at = new URL(url, "http://purss.test");
  const listeners: { type: string; fn: (event?: { persisted?: boolean }) => void; capture: boolean }[] = [];
  const fire = (order: readonly string[] = ["popstate", "hashchange"]) => { for (const type of order) for (const capture of [true, false]) for (const l of listeners) if (l.type === type && l.capture === capture) l.fn(); };
  const w = {
    location: { pathname: at.pathname, search: at.search, hash: at.hash },
    history: { state, replaceState(next: unknown, _title: string, address: string) { w.replaced.push(address); w.history.state = next; const u = new URL(address, "http://purss.test"); w.location.pathname = u.pathname; w.location.search = u.search; w.location.hash = u.hash; } },
    addEventListener(type: string, fn: (event?: { persisted?: boolean }) => void, capture?: boolean) { listeners.push({ type, fn, capture: !!capture }); },
    /** Any other event, such as pagehide or pageshow. */
    dispatch(type: string, event?: { persisted?: boolean }) { for (const l of listeners) if (l.type === type) l.fn(event); },
    listen(type: string, fn: () => void) { listeners.push({ type, fn, capture: false }); },
    seen: [] as string[],
    replaced: [] as string[],
    navigate(hash: string, order: readonly ("popstate" | "hashchange")[] = ["popstate", "hashchange"]) { w.location.hash = hash; fire(order); },
    /** The back or forward button: another entry of the history, with its own address and state. */
    goTo(next: string, nextState: unknown) { const u = new URL(next, "http://purss.test"); w.location.pathname = u.pathname; w.location.search = u.search; w.location.hash = u.hash; w.history.state = nextState; fire(); },
  };
  return w as never;
}

test("the token is taken before any other code runs: the app is only loaded once the address has lost its fragment", async () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`);
  const holder = createTokenHolder();
  const seenByApp: string[] = [];
  installCapture(win, { sentPath: "/app/sent", holder, start: () => { seenByApp.push(win.location.hash); } });
  assert.deepEqual(seenByApp, [""], "the app's first code finds an address with no fragment");
  assert.equal(holder.get(), TOKEN, "and the token waits in memory");
  assert.deepEqual(win.replaced, ["/app/sent"]);
});

test("a second link in the same tab is taken before the router's own listener reads the address", () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`);
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  const routerSaw: string[] = [];
  win.listen("popstate", () => { routerSaw.push(win.location.hash); });
  win.listen("hashchange", () => { routerSaw.push(win.location.hash); });
  win.navigate(`#${OTHER}`);
  assert.deepEqual(routerSaw, ["", ""], "the router never reads the fragment");
  assert.equal(holder.get(), OTHER, "the new link's token is the one held");
  assert.equal(win.location.hash, "");
});

test("another page's address is left alone, fragment and all", () => {
  const win = fakeWindow("/app/c/col_1#part");
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  win.navigate("#other");
  assert.deepEqual(win.replaced, []);
  assert.equal(win.location.hash, "#other");
  assert.equal(holder.get(), null);
});

test("the token is never in the history entry's state or the address: the state is left as it was, for a fresh link and for a second one", () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`, { key: "k", __TSR_index: 0 });
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  assert.equal(holder.get(), TOKEN);
  assert.deepEqual(win.history.state, { key: "k", __TSR_index: 0 }, "nothing was added to the entry's state");
  win.navigate(`#${OTHER}`);
  assert.equal(holder.get(), OTHER);
  assert.deepEqual(win.history.state, { key: "k", __TSR_index: 0 });
  assert.equal(win.location.hash, "", "the address has no fragment");
  for (const where of [JSON.stringify(win.history.state), win.location.pathname + win.location.search + win.location.hash]) assert.ok(!where.includes(TOKEN) && !where.includes(OTHER), "no token in the state or the address");
});

test("a reload, or coming back to the page, finds no token: nothing is restored from the history, whatever its state holds", () => {
  // What an older build left in the entry's state is not read.
  const reloaded = fakeWindow("/app/sent", { key: "k", purssSentToken: TOKEN, purssSentSession: "acc_ann" });
  const holder = createTokenHolder();
  installCapture(reloaded, { sentPath: "/app/sent", holder, start: () => undefined });
  assert.equal(holder.get(), null, "a reload has no fragment and no memory: no token");
  reloaded.goTo("/app/home", { key: "h" });
  reloaded.goTo("/app/sent", { key: "k", purssSentToken: TOKEN });
  assert.equal(holder.get(), null, "Back to the page finds none either");
  assert.deepEqual(reloaded.replaced, [], "and the address needed no change");
});

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

test("Back between two links opened in one tab (both are /app/sent), or Forward again, forgets the token and tells the page; a link opened the same turn is not undone by its own second event", async () => {
  for (const order of [["popstate", "hashchange"], ["hashchange", "popstate"]] as const) {
    const win = fakeWindow(`/app/sent#${TOKEN}`, { key: "one" });
    const holder = createTokenHolder();
    installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
    let told = 0;
    holder.subscribe(() => { told++; });
    win.navigate(`#${OTHER}`, order);
    assert.equal(holder.get(), OTHER, `${order.join(" then ")}: the second link is the one held, and its own second event didn't undo it`);
    await nextTurn();
    const before = told;
    win.goTo("/app/sent", { key: "one" });
    assert.equal(holder.get(), null, "Back to the first entry: the second card must not stay");
    assert.equal(told, before + 1, "and the page is told");
    win.goTo("/app/sent", { key: "two" });
    assert.equal(holder.get(), null, "Forward again finds no token either");
  }
});

test("going Back or Forward to another page forgets the token too, and a popstate that brings a link keeps it", async () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`);
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  await nextTurn();
  win.goTo("/app/home", { key: "h" });
  assert.equal(holder.get(), null);
  win.goTo(`/app/sent#${OTHER}`, null);
  assert.equal(holder.get(), OTHER, "a traversal that arrives with a link (a history entry that still has one) is that link");
});

test("a page restored from the back-forward cache has no token and shows no card: hiding the page ends the link, a restore does too, and a normal load's pageshow does not", () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`);
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  win.dispatch("pageshow", { persisted: false });
  assert.equal(holder.get(), TOKEN, "a normal load fires pageshow too, and keeps the link it was opened with");
  let told = 0;
  holder.subscribe(() => { told++; });
  win.dispatch("pagehide", { persisted: true });
  assert.equal(holder.get(), null, "the page is hidden (into the cache, or away): the link ends, and the page is told while it can still draw");
  assert.equal(told, 1);

  // A page restored from the cache with a token still in its memory (it was held some other way): the restore ends it.
  holder.take(OTHER);
  told = 0;
  win.dispatch("pageshow", { persisted: true });
  assert.equal(holder.get(), null);
  assert.equal(told, 1);
  win.dispatch("pageshow", { persisted: true });
  assert.equal(told, 1, "forgetting nothing tells no one");
});
