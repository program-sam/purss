import test from "node:test";
import assert from "node:assert/strict";
import { PAGE_POLICY, purssPolicy } from "./csp.ts";
import { EMBED_ORIGINS } from "../lib/embeds.ts";

test("the page's policy loads scripts only from the app itself; once connected, the apps frame only the video players the reader embeds", () => {
  assert.match(PAGE_POLICY, /script-src 'self';/);
  assert.match(PAGE_POLICY, /object-src 'none'/);
  // In a browser the reader frames originals that allow it; the apps never do.
  assert.match(PAGE_POLICY, /frame-src https: http:;/);
  for (const o of EMBED_ORIGINS) assert.match(o, /^https:\/\/[a-z0-9.-]+$/, "a frame source is one https origin, never a scheme or a wildcard");
  assert.doesNotMatch(PAGE_POLICY, /unsafe-eval|script-src[^;]*unsafe-inline/);
});

/** A policy as its directives, each a sorted list of sources, so the checks hold whatever order the policy writes them in. */
function directives(policy: string): Record<string, string[]> {
  return Object.fromEntries(policy.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([name, ...sources]) => [name!, sources.sort()]));
}
const sorted = (...sources: string[]) => sources.sort();

test("once connected, requests go only to the app and its PURSS, images and media add https publishers, frames only the embedded players", () => {
  for (const purss of ["https://ws.example:8443", "http://192.168.1.20:8940"]) {
    assert.deepEqual(directives(purssPolicy(purss)), {
      "connect-src": sorted("'self'", purss),
      "img-src": sorted("'self'", "https:", "data:", "blob:", purss),
      "media-src": sorted("'self'", "https:"),
      "frame-src": sorted(...EMBED_ORIGINS),
    });
  }
  assert.deepEqual(directives(purssPolicy("http://[::1]:8940"))["connect-src"], sorted("'self'", "http:"), "an IPv6 address can't be a source; its scheme is");
});

test("the push relay is the one other origin the page may call, and only for requests", () => {
  const d = directives(purssPolicy("https://ws.example", ["https://push.example.org/"]));
  assert.deepEqual(d["connect-src"], sorted("'self'", "https://ws.example", "https://push.example.org"));
  assert.ok(!d["img-src"]!.includes("https://push.example.org") && !d["media-src"]!.includes("https://push.example.org"));
});

test("the desktop app adds its IPC to requests and its own server on 127.0.0.1 to media, and nothing else", () => {
  const d = directives(purssPolicy("https://ws.example", [], { media: "http://127.0.0.1:40123/k/" }));
  assert.deepEqual(d["connect-src"], sorted("'self'", "https://ws.example", "ipc:", "http://ipc.localhost"));
  assert.deepEqual(d["media-src"], sorted("'self'", "https:", "http://127.0.0.1:40123"));
  assert.deepEqual(d["img-src"], sorted("'self'", "https:", "data:", "blob:", "https://ws.example"));
});
