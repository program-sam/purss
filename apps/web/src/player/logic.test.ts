import { test } from "node:test";
import assert from "node:assert/strict";
import { FINISHED_WITHIN_SECONDS, SAVE_EVERY_MS, canPlaybackMove, canPlaybackStart, playbackFinishPoint, resumePoint, shouldSave } from "./logic.ts";

test("resuming starts a little before where you stopped, and from the start once finished", () => {
  assert.equal(resumePoint(null), 0);
  assert.equal(resumePoint({ positionSeconds: 3, durationSeconds: 100, updatedAt: "" }), 0);
  assert.equal(resumePoint({ positionSeconds: 60, durationSeconds: 600, updatedAt: "" }), 58);
  assert.equal(resumePoint({ positionSeconds: 600 - FINISHED_WITHIN_SECONDS + 1, durationSeconds: 600, updatedAt: "" }), 0);
  assert.equal(resumePoint({ positionSeconds: 60, durationSeconds: null, updatedAt: "" }), 58);
});

test("positions are saved on change, not on every tick", () => {
  assert.equal(shouldSave(null, 0.5, 0, false), false);
  assert.equal(shouldSave(null, 5, 0, false), true);
  assert.equal(shouldSave({ at: 0, position: 10 }, 11, SAVE_EVERY_MS * 2, true), false, "less than two seconds moved");
  assert.equal(shouldSave({ at: 0, position: 10 }, 40, 1000, false), false, "too soon while playing");
  assert.equal(shouldSave({ at: 0, position: 10 }, 40, 1000, true), true, "pause and close save straight away");
  assert.equal(shouldSave({ at: 0, position: 10 }, 40, SAVE_EVERY_MS, false), true);
});

test("the end of an item starts at 95% or two minutes from the end, whichever comes first, and never before halfway", () => {
  assert.equal(playbackFinishPoint(600), 480, "ten minutes: the last two minutes come first");
  assert.equal(playbackFinishPoint(1800), 1680);
  assert.equal(playbackFinishPoint(3600), 3420, "an hour: 95% comes first");
  assert.equal(playbackFinishPoint(7200), 6840);
  assert.equal(playbackFinishPoint(240), 120, "four minutes: exactly halfway");
  assert.equal(playbackFinishPoint(100), 50, "a clip shorter than the last two minutes is not finished at its start");
  for (const unknown of [null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(playbackFinishPoint(unknown), null, String(unknown));
});

test("which states the player may move", () => {
  for (const state of ["undecided", "toread"] as const) { assert.equal(canPlaybackStart(state), true, state); assert.equal(canPlaybackMove(state), true, state); }
  assert.equal(canPlaybackStart("inprogress"), false);
  assert.equal(canPlaybackMove("inprogress"), true, "it can still finish");
  for (const state of ["finished", "ignored"] as const) { assert.equal(canPlaybackStart(state), false, state); assert.equal(canPlaybackMove(state), false, state); }
});
