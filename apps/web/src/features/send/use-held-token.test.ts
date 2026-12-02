import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { createElement, StrictMode } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { forgetSentToken, sentTokens } from "./sent-capture.ts";
import { useHeldSentToken } from "./use-held-token.ts";

// A page of its own for React, since the tests run in Node.
const { window, document } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });

function Shows(): ReactNode {
  const token = useHeldSentToken();
  return createElement("p", { id: "shown" }, token ?? "no link");
}
const shown = () => document.getElementById("shown")!.textContent;

test("under React's Strict Mode replay of effects the page still shows the token it was given, and forgetting it afterwards reaches the page", async () => {
  sentTokens.take("TOKEN-ONE");
  const root = createRoot(document.getElementById("root")!);
  // Strict Mode mounts, unmounts and mounts again: the first unmount must not end the link.
  await act(async () => { root.render(createElement(StrictMode, null, createElement(Shows))); });
  assert.equal(shown(), "TOKEN-ONE", "a replay of the effects did not empty the holder");
  assert.equal(sentTokens.get(), "TOKEN-ONE");

  await act(async () => { sentTokens.take("TOKEN-TWO"); });
  assert.equal(shown(), "TOKEN-TWO", "a second link shows");
  await act(async () => { forgetSentToken(); });
  assert.equal(shown(), "no link", "an account change, or Back, resets the page after the replay as before it");
  assert.equal(sentTokens.get(), null);
  await act(async () => { root.unmount(); });
});
