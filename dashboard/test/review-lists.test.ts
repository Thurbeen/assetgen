import assert from "node:assert/strict";
import { test } from "node:test";
import { listsHolding } from "../web/review-lists.ts";

test("an asset that is decided at one gate and failed at another leads to both, the failure first", () => {
  const groups = [
    { label: "Final images", decided: [{ asset: "amber_lamp" }], failed: [] },
    { label: "Posters", decided: [{ asset: "clay_mug" }], failed: [{ asset: "amber_lamp" }] },
  ];
  assert.deepEqual(listsHolding(groups, "amber_lamp"), [
    { label: "Posters", list: "failed" },
    { label: "Final images", list: "decided" },
  ]);
  assert.deepEqual(listsHolding(groups, "iron_key"), []);
});
