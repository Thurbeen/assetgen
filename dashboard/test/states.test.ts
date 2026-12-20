import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitsReview, type ChipState, chipText, runChip } from "../web/states.ts";

const step = (stage: string, chip: ChipState) => ({ stage, chip });

test("a run's chip is its most urgent step's, failed when the runner refused it, done when every step is", () => {
  assert.deepEqual(runChip({ state: "refused", steps: [] }), { chip: "failed" });
  const stopped = runChip({ state: "stopped", steps: [step("concept", "done"), step("views", "blocked")] });
  assert.deepEqual([stopped.chip, stopped.step?.stage], ["blocked", "views"]);
  const waiting = runChip({ state: "running", steps: [step("concept", "queued"), step("preview", "waiting-for-you")] });
  assert.deepEqual([waiting.chip, waiting.step?.stage], ["waiting-for-you", "preview"]);
  assert.deepEqual(runChip({ state: "done", steps: [step("concept", "done")] }), { chip: "done" });
  const fresh = runChip({ state: "queued", steps: [step("concept", "queued"), step("views", "blocked")] });
  assert.deepEqual(
    [fresh.chip, fresh.step?.stage],
    ["queued", "concept"],
    "a fresh batch is queued at its first stage",
  );
});

test("a gate awaits review only while it waits for you, so a stopped batch's gate does not", () => {
  const stage = { kind: "stage" as const, stage: "preview", state: "done", chip: "done" as ChipState };
  const gate = {
    kind: "gate" as const,
    stage: "preview",
    gate: "owner",
    state: "queued",
    chip: "waiting-for-you" as ChipState,
  };
  assert.equal(awaitsReview([stage, gate], gate), true);
  const stopped = { ...gate, chip: "blocked" as ChipState };
  assert.equal(awaitsReview([stage, stopped], stopped), false);
  const qa = { ...gate, gate: "qa", chip: "queued" as ChipState };
  assert.equal(awaitsReview([stage, qa], qa), true, "a QA gate stays reviewable");
  const checks = { ...gate, gate: "checks" };
  assert.equal(awaitsReview([stage, checks], checks), false);
});

test("a queued chip says its place and, with history, when it starts", () => {
  assert.equal(chipText("queued", undefined, undefined, 2), "queued · 2 ahead");
  assert.equal(chipText("queued", undefined, undefined, 2, 300), "queued · 2 ahead · starts in about 5 min");
  assert.equal(chipText("running", undefined, 40, 2, 300), "running · 40 %");
});
