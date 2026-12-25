import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { statusReport } from "../src/runner/status.ts";
import { stepsReport } from "../src/steps.ts";
import { DEFAULT_WORKFLOW, positionsOf } from "../src/workflow.ts";
import { assetStates, workflowGraph } from "../src/workflow-graph.ts";
import { addBatch, batch, cliStart, makeWorld, stage, tempDir, until } from "./runner/support.ts";

test("a job two batches hold runs in the first, and the asset still reads as running", async () => {
  const world = makeWorld();
  const release = join(tempDir("shared-job"), "go");
  const same = [stage("concept", { params: { hold_until_file: release } })];
  assert.equal(addBatch(world, batch(world, "first", ["anvil"], same, { round: "first" })).code, 0);
  assert.equal(addBatch(world, batch(world, "second", ["anvil"], same, { round: "second" })).code, 0);
  const stateIn = (name: string) =>
    stepsReport(world.store)
      .assets[0]?.runs.find((run) => run.batch === name)
      ?.steps.find((step) => step.kind === "stage");
  const runner = cliStart(world, "run");
  try {
    await until(
      () => stateIn("first")?.state === "running" && stateIn("second")?.state === "queued",
      "the job to run in the first batch only",
    );
    assert.deepEqual([stateIn("second")?.state, stateIn("second")?.detail], ["queued", "running in batch first"]);
    const report = stepsReport(world.store);
    assert.equal(assetStates(report.assets).running, 1);
    const concept = workflowGraph(report, DEFAULT_WORKFLOW).nodes.find((node) => node.id === "concept");
    assert.deepEqual([concept?.counts.running, concept?.counts.queued], [1, 0]);
    assert.equal(concept?.assets[0]?.ready, false);
    assert.deepEqual(
      positionsOf(report, DEFAULT_WORKFLOW).map(({ batch: name, status }) => [name, status]),
      [["first", "running"]],
    );
    assert.deepEqual(
      statusReport(world.store).batches.map(({ name, assets }) => [name, assets[0]?.stages[0]?.state]),
      [
        ["first", "running"],
        ["second", "queued"],
      ],
    );
  } finally {
    writeFileSync(release, "");
    await runner.exited;
  }
});
