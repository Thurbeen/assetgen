import assert from "node:assert/strict";
import { statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileHashesComputed } from "../src/runner/file-hash.ts";
import { stepsReport } from "../src/steps.ts";
import { addBatch, batch, cli, cliJson, makeWorld, readManifestJson, review, stage } from "./runner/support.ts";

type Status = { batches: { assets: { stages: { state: string; note?: string }[] }[] }[] };

function approvedConcept() {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" }), stage("views", { needs: ["concept"] })]),
  );
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);
  return { world, file: join(world.store, "anvil", "concept", "r1", "concept.txt") };
}

const gateOf = (store: string) => stepsReport(store).assets[0]?.runs[0]?.steps.find((step) => step.kind === "gate");

test("a second report of an unchanged store hashes no file again", () => {
  const { world } = approvedConcept();
  assert.equal(gateOf(world.store)?.state, "done");
  const afterTheFirst = fileHashesComputed();
  assert.ok(afterTheFirst > 0);
  assert.equal(gateOf(world.store)?.state, "done");
  assert.equal(fileHashesComputed(), afterTheFirst);
});

test("a report sees an approved file repainted with the same size and the same change time", () => {
  const { world, file } = approvedConcept();
  const paintedAt = new Date("2026-01-01T00:00:00Z");
  utimesSync(file, paintedAt, paintedAt);
  assert.equal(gateOf(world.store)?.state, "done");
  const before = statSync(file);
  writeFileSync(file, Buffer.alloc(before.size, "x"));
  utimesSync(file, paintedAt, paintedAt);
  assert.deepEqual([statSync(file).size, statSync(file).mtimeMs], [before.size, before.mtimeMs]);
  const gate = gateOf(world.store);
  assert.equal(gate?.state, "queued");
  assert.match(gate?.detail ?? "", /approval void: concept\/r1\/concept.txt changed/);
});

test("the runner hashes an approved file each time, whatever a report kept", () => {
  const { world, file } = approvedConcept();
  assert.equal(gateOf(world.store)?.state, "done");
  writeFileSync(file, "painted over after the approval");
  assert.equal(cliJson<{ ran: number }>(world, "run").report.ran, 0);
  const concept = cliJson<Status>(world, "status").report.batches[0]?.assets[0]?.stages[0];
  assert.match(concept?.note ?? "", /approval void/);
});
