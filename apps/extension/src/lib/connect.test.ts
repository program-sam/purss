import test from "node:test";
import assert from "node:assert/strict";
import { cleanTypedCode, connectPageUrl, readRedirect } from "./connect.ts";

test("the approval page address names the extension, the challenge and, for a redirect, where to return", () => {
  const typed = new URL(connectPageUrl("https://ws.example", { challenge: "C", deviceName: "Firefox on Linux" }));
  assert.equal(typed.origin + typed.pathname, "https://ws.example/app/connect");
  assert.deepEqual(Object.fromEntries(typed.searchParams), { client: "extension", code_challenge: "C", code_challenge_method: "S256", device_name: "Firefox on Linux" });
  const redirect = new URL(connectPageUrl("https://ws.example", { challenge: "C", deviceName: "Chrome on macOS", redirect: { uri: "https://abc.chromiumapp.org/", state: "S123456789" } }));
  assert.equal(redirect.searchParams.get("redirect_uri"), "https://abc.chromiumapp.org/");
  assert.equal(redirect.searchParams.get("state"), "S123456789");
});

test("only an answer to this attempt from this PURSS yields a code", () => {
  const expected = { redirectUri: "https://abc.chromiumapp.org/", state: "state-1", origin: "https://ws.example" };
  const back = (q: Record<string, string>, base = expected.redirectUri) => `${base}?${new URLSearchParams(q)}`;
  assert.deepEqual(readRedirect(back({ code: "K", state: "state-1", iss: "https://ws.example" }), expected), { ok: true, code: "K" });
  assert.equal((readRedirect(back({ error: "access_denied", state: "state-1", iss: "https://ws.example" }), expected) as { reason: string }).reason, "declined");
  assert.equal((readRedirect(back({ code: "K", state: "other", iss: "https://ws.example" }), expected) as { reason: string }).reason, "mismatch");
  assert.equal((readRedirect(back({ code: "K", state: "state-1", iss: "https://evil.example" }), expected) as { reason: string }).reason, "mismatch", "a code from another PURSS");
  assert.equal((readRedirect(back({ code: "K", state: "state-1" }), expected) as { reason: string }).reason, "mismatch", "no issuer");
  assert.equal((readRedirect(back({ code: "K", state: "state-1", iss: "https://ws.example" }, "https://evil.example/"), expected) as { reason: string }).reason, "invalid");
  assert.equal((readRedirect(back({ state: "state-1", iss: "https://ws.example" }), expected) as { reason: string }).reason, "invalid");
  assert.equal((readRedirect("not a url", expected) as { reason: string }).reason, "invalid");
});

test("a typed code is lower-cased and loses its spaces and stray dashes", () => {
  assert.equal(cleanTypedCode("  ABCD-efgh - IJKM \n"), "abcd-efgh-ijkm");
});
