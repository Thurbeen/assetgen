import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChipState, runChip } from "../web/states.ts";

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
