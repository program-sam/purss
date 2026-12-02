import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SOUND_SETTINGS, parseSoundSettings } from "./sound.ts";

test("sound settings survive bad storage and out-of-range values", () => {
  assert.deepEqual(parseSoundSettings(null), DEFAULT_SOUND_SETTINGS);
  assert.deepEqual(parseSoundSettings("{not json"), DEFAULT_SOUND_SETTINGS);
  assert.deepEqual(parseSoundSettings(JSON.stringify({ enabled: false, volume: 3, material: "mech" })), { enabled: false, volume: 1, material: "mech" });
  assert.deepEqual(parseSoundSettings(JSON.stringify({ volume: -1, material: "kazoo" })), { enabled: false, volume: 0, material: "default" });
});
