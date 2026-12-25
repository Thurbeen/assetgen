import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRateOf } from "../web/clip-player.ts";

test("the frame rate is the one every key falls on", () => {
  assert.equal(frameRateOf([0, 0.5, 1]), 24);
  assert.equal(frameRateOf(Array.from(new Float32Array([0, 1 / 30, 2 / 30]))), 30);
  assert.equal(frameRateOf([0, 1 / 60]), 60);
  assert.equal(frameRateOf([0, 0.0137]), 30);
});
