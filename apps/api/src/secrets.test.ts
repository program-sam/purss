import test from "node:test";
import assert from "node:assert/strict";
import { seal, unseal } from "./secrets.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

test("a sealed text opens only with its key and only as it was written", () => {
  const sealed = seal("key-1", "hello");
  assert.equal(unseal("key-1", sealed), "hello");
  assert.equal(unseal("key-2", sealed), null);
  const [iv, tag, body] = sealed.split(".") as [string, string, string];
  // The tag's last character carries bits no byte uses: changing one of them gives another spelling of the same bytes.
  const last = tag.at(-1)!;
  const respelled = tag.slice(0, -1) + ALPHABET[ALPHABET.indexOf(last) ^ 1];
  assert.deepEqual(Buffer.from(respelled, "base64url"), Buffer.from(tag, "base64url"), "the same bytes");
  assert.equal(unseal("key-1", [iv, respelled, body].join(".")), null, "another spelling is refused");
  assert.equal(unseal("key-1", `${sealed}.x`), null);
  assert.equal(unseal("key-1", [iv, tag].join(".")), null);
});
