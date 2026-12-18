import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addBatch, cli, makeWorld } from "../runner/support.ts";
import { retopoBatch } from "./retopo-batch.ts";

const NEVER_ENDS = [process.execPath, "-e", "setInterval(() => {}, 1000)"];

test("a CLI that never ends is stopped after timeout_seconds and fails the job, so the CPU lane goes on", async () => {
  const world = makeWorld();
  const batch = await retopoBatch("retopo-hangs", NEVER_ENDS);
  const retopo = batch.stages.find((stage) => stage.stage === "retopo");
  assert.ok(retopo);
  retopo.params = { ...retopo.params, timeout_seconds: 1 };
  batch.assets = batch.assets.filter((asset) => asset.id === "orb");
  assert.equal(addBatch(world, batch).code, 0);

  cli(world, "run");

  const record = JSON.parse(readFileSync(join(world.store, "orb", "manifest.json"), "utf8")).rounds.r1.stages.retopo;
  assert.equal(record.state, "failed", JSON.stringify(record));
  assert.match(JSON.stringify(record), /did not finish within 1 s/);
});
