import assert from "node:assert/strict";
import { test } from "node:test";
import { captureFragment, createTokenHolder, installCapture, stateWithToken, tokenFromHash, tokenInHistory } from "./sent-capture.ts";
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

test("a token is held in memory, announced, and dropped only while it is still the one held", () => {
  const holder = createTokenHolder();
  let told = 0;
  const stop = holder.subscribe(() => { told++; });
  assert.equal(holder.get(), null);
  holder.take("first");
  assert.equal(holder.get(), "first");
  assert.equal(told, 1, "the page is told");
  holder.take("second");
  holder.drop("first");
  assert.equal(holder.get(), "second", "an old page going away doesn't take a newer link's token with it");
  holder.drop(null);
  assert.equal(holder.get(), "second");
  holder.drop("second");
  assert.equal(holder.get(), null);
  stop();
  holder.take("third");
  assert.equal(told, 2, "a page that has gone is not told");
});

/** A window that fires capture-phase listeners before the others, in the order they were added, like a browser does at its target. */
function fakeWindow(url: string, state: unknown = null): CaptureWindow & { navigate: (hash: string) => void; seen: string[]; replaced: string[]; listen: (type: string, fn: () => void) => void; goTo: (url: string, state: unknown) => void } {
  const at = new URL(url, "http://purss.test");
  const listeners: { type: string; fn: () => void; capture: boolean }[] = [];
  const fire = () => { for (const type of ["popstate", "hashchange"]) for (const capture of [true, false]) for (const l of listeners) if (l.type === type && l.capture === capture) l.fn(); };
  const w = {
    location: { pathname: at.pathname, search: at.search, hash: at.hash },
    history: { state, replaceState(next: unknown, _title: string, address: string) { w.replaced.push(address); w.history.state = next; const u = new URL(address, "http://purss.test"); w.location.pathname = u.pathname; w.location.search = u.search; w.location.hash = u.hash; } },
    addEventListener(type: string, fn: () => void, capture?: boolean) { listeners.push({ type, fn, capture: !!capture }); },
    listen(type: string, fn: () => void) { listeners.push({ type, fn, capture: false }); },
    seen: [] as string[],
    replaced: [] as string[],
    navigate(hash: string) { w.location.hash = hash; fire(); },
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

test("the token is kept in the history entry's state, so a reload of the same tab shows the card again; the address never holds it", () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`, { key: "k1", __TSR_index: 0 });
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  assert.equal(win.location.hash, "");
  assert.deepEqual(win.replaced, ["/app/sent"], "the address that stays has no fragment");
  assert.equal(tokenInHistory(win.history.state), TOKEN, "the entry's state holds it");
  assert.equal((win.history.state as { key: string }).key, "k1", "what else the state held is kept");

  // The tab is reloaded: a new page, the same entry, no fragment in the address.
  const reloaded = fakeWindow("/app/sent", win.history.state);
  const again = createTokenHolder();
  installCapture(reloaded, { sentPath: "/app/sent", holder: again, start: () => undefined });
  assert.equal(again.get(), TOKEN, "the page has the token again");
  assert.deepEqual(reloaded.replaced, [], "the address needed no change");
});

test("only a token of the right shape, on this page, is taken from the history state; a bad fragment writes nothing to it", () => {
  for (const bad of [null, undefined, "x", 3, {}, { purssSentToken: 3 }, { purssSentToken: "short" }, { purssSentToken: `${TOKEN}/` }]) assert.equal(tokenInHistory(bad), null, JSON.stringify(bad));
  const elsewhere = fakeWindow("/app/c/col_1", { purssSentToken: TOKEN });
  const held = createTokenHolder();
  installCapture(elsewhere, { sentPath: "/app/sent", holder: held, start: () => undefined });
  assert.equal(held.get(), null, "another page's entry gives nothing");

  const bad = fakeWindow("/app/sent#nonsense", { key: "k" });
  installCapture(bad, { sentPath: "/app/sent", holder: createTokenHolder(), start: () => undefined });
  assert.deepEqual(bad.history.state, { key: "k" }, "an invalid fragment leaves the state as it was");
});

test("going back to an entry of this page brings its token; another entry's token never mixes in", () => {
  const win = fakeWindow(`/app/sent#${TOKEN}`);
  const holder = createTokenHolder();
  installCapture(win, { sentPath: "/app/sent", holder, start: () => undefined });
  holder.drop(TOKEN);
  win.goTo("/app/home", { key: "h" });
  assert.equal(holder.get(), null);
  win.goTo("/app/sent", { purssSentToken: OTHER });
  assert.equal(holder.get(), OTHER, "the entry's own token is the one held");
});

test("the token is put into a state that has other things, and into none", () => {
  assert.deepEqual(stateWithToken({ key: "k", __TSR_index: 2 }, TOKEN), { key: "k", __TSR_index: 2, purssSentToken: TOKEN });
  assert.deepEqual(stateWithToken({ key: "k", purssSentToken: OTHER }, TOKEN), { key: "k", purssSentToken: TOKEN }, "a newer link's token replaces the old one");
  for (const none of [null, undefined, "text", 3]) assert.deepEqual(stateWithToken(none, TOKEN), { purssSentToken: TOKEN });
  assert.equal(tokenInHistory(stateWithToken({ key: "k" }, TOKEN)), TOKEN);
});
