import assert from "node:assert/strict";
import { statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileHashesComputed } from "../src/runner/file-hash.ts";
import { statusReport } from "../src/runner/status.ts";
import { stepsReport } from "../src/steps.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage } from "./runner/support.ts";

const UNTIL_A_WRITTEN_FILE_IS_SETTLED_MS = 2200;
const LONG_AGO = new Date("2026-01-01T00:00:00Z");

function approvedConcept() {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" }), stage("views", { needs: ["concept"] })]),
  );
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);
  const file = join(world.store, "anvil", "concept", "r1", "concept.txt");
  utimesSync(file, LONG_AGO, LONG_AGO);
  return { world, file };
}

const gateOf = (store: string) => stepsReport(store).assets[0]?.runs[0]?.steps.find((step) => step.kind === "gate");

test("a second report of an unchanged store hashes no file again", async () => {
  const { world } = approvedConcept();
  await wait(UNTIL_A_WRITTEN_FILE_IS_SETTLED_MS);
  const atTheStart = fileHashesComputed();
  assert.equal(gateOf(world.store)?.state, "done");
  const afterTheFirst = fileHashesComputed();
  assert.ok(afterTheFirst > atTheStart);
  assert.equal(gateOf(world.store)?.state, "done");
  assert.equal(fileHashesComputed(), afterTheFirst);
});

test("a report sees an approved file repainted with the same size and the same modification time", async () => {
  const { world, file } = approvedConcept();
  await wait(UNTIL_A_WRITTEN_FILE_IS_SETTLED_MS);
  assert.equal(gateOf(world.store)?.state, "done");
  const before = statSync(file);
  writeFileSync(file, Buffer.alloc(before.size, "x"));
  utimesSync(file, LONG_AGO, LONG_AGO);
  assert.deepEqual([statSync(file).size, statSync(file).mtimeMs], [before.size, before.mtimeMs]);
  const gate = gateOf(world.store);
  assert.equal(gate?.state, "queued");
  assert.match(gate?.detail ?? "", /approval void: concept\/r1\/concept.txt changed/);
});

test("a status read hashes an approved file each time, whatever a report kept", async () => {
  const { world } = approvedConcept();
  await wait(UNTIL_A_WRITTEN_FILE_IS_SETTLED_MS);
  assert.equal(gateOf(world.store)?.state, "done");
  const kept = fileHashesComputed();
  assert.equal(gateOf(world.store)?.state, "done");
  assert.equal(fileHashesComputed(), kept);
  for (const _ of [1, 2]) {
    const before = fileHashesComputed();
    assert.equal(statusReport(world.store).batches[0]?.assets[0]?.stages[0]?.state, "approved");
    assert.ok(fileHashesComputed() > before);
  }
});

test("a report keeps no hash of a file whose times are not yet in the past", () => {
  const { world, file } = approvedConcept();
  const inAMinute = new Date(Date.now() + 60_000);
  utimesSync(file, inAMinute, inAMinute);
  gateOf(world.store);
  const afterTheFirst = fileHashesComputed();
  gateOf(world.store);
  assert.ok(fileHashesComputed() > afterTheFirst);
});
