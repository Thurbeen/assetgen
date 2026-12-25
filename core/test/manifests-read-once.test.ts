import assert from "node:assert/strict";
import { test } from "node:test";
import { loadManifest } from "../src/runner/plan.ts";
import { stepsReport } from "../src/steps.ts";
import { readingManifestsOnce } from "../src/store.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage } from "./runner/support.ts";

test("a report that applies the reviews leaves the shared manifest as the store holds it", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "props-1", ["anvil"], [stage("concept", { gate: "owner" })]));
  assert.equal(cli(world, "run").code, 0);
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);

  const stateAfterAReport = readingManifestsOnce(() => {
    stepsReport(world.store);
    return loadManifest(world.store, "anvil")?.rounds.r1?.stages.concept?.state;
  });

  assert.equal(stateAfterAReport, "checked");
});
