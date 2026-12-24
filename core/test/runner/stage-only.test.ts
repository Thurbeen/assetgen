import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { queueStageOnly } from "../../src/runner/local.ts";
import { Refusal, readQueue } from "../../src/runner/queue.ts";
import { holdAfter, resumeBatch } from "../../src/runner/stop.ts";
import { stepsReport } from "../../src/steps.ts";
import { stepChip } from "../../src/workflow-graph.ts";
import { addBatch, batch, cli, makeWorld, stage, started, type World } from "./support.ts";

const POST_PROCESS = [
  stage("concept"),
  stage("shape", { needs: ["concept"] }),
  stage("retopo", { needs: ["shape"] }),
  stage("rig", { needs: ["retopo"] }),
];

const queueEntry = (world: World, name: string) =>
  JSON.parse(readFileSync(join(world.store, "_pipeline", "queue", `${name}.json`), "utf8")) as {
    state: string;
    stop?: { reason: string };
    batch: { stop_after?: string };
  };

function chipOf(world: World, asset: string, batchName: string, stageName: string) {
  const report = stepsReport(world.store);
  const run = report.assets.find((a) => a.id === asset)?.runs.find((r) => r.batch === batchName);
  const step = run?.steps.find((s) => s.kind === "stage" && s.stage === stageName);
  assert.ok(run && step, `${asset}/${stageName} is in batch ${batchName}`);
  return { chip: stepChip(run, step), stop: run.stop };
}

test("stop after shape ends the run after shape, holds the later stages, and one release runs them", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-1", ["lantern", "kettle"], POST_PROCESS)).code, 0);
  await holdAfter(world.store, "props-1", "shape");

  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual(started(world).sort(), ["kettle/concept", "kettle/shape", "lantern/concept", "lantern/shape"]);
  const entry = queueEntry(world, "props-1");
  assert.equal(entry.state, "stopped");
  assert.equal(entry.stop?.reason, "stopped after shape");
  assert.deepEqual(chipOf(world, "lantern", "props-1", "retopo"), { chip: "blocked", stop: "stopped after shape" });

  assert.equal(cli(world, "run").code, 0);
  assert.equal(started(world).length, 4, "a held batch is not run again");

  await resumeBatch(world.store, "props-1");
  assert.equal(queueEntry(world, "props-1").batch.stop_after, undefined);
  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual(started(world).slice(4).sort(), ["kettle/retopo", "kettle/rig", "lantern/retopo", "lantern/rig"]);
  assert.equal(queueEntry(world, "props-1").state, "done");
});

test("run only this stage queues that stage for that asset alone, and exactly that job runs", () => {
  const world = makeWorld();
  const held = batch(world, "props-2", ["lantern", "kettle"], POST_PROCESS, { stop_after: "shape" });
  assert.equal(addBatch(world, held).code, 0);
  assert.equal(cli(world, "run").code, 0);
  assert.equal(started(world).length, 4);

  const { queued: entry } = queueStageOnly(world.store, { asset: "lantern", stage: "retopo" }, undefined);
  assert.deepEqual(
    entry.batch.assets.map((a) => a.id),
    ["lantern"],
  );
  assert.equal(entry.batch.stages.at(-1)?.stage, "retopo");
  assert.ok(!entry.batch.stages.some((s) => s.stage === "rig"), "nothing downstream is queued");

  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual(started(world).slice(4), ["lantern/retopo"]);
  assert.equal(queueEntry(world, "props-2").state, "stopped", "the held batch stays held");
});

test("run only this stage refuses a stage whose input is missing, names it, and queues nothing", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-3", ["lantern"], POST_PROCESS, { stop_after: "shape" })).code, 0);
  assert.equal(cli(world, "run").code, 0);
  const before = readQueue(world.store).length;

  assert.throws(
    () => queueStageOnly(world.store, { asset: "lantern", stage: "rig" }, undefined),
    (error: unknown) => error instanceof Refusal && /retopo/.test(error.message),
  );
  assert.equal(readQueue(world.store).length, before);
});

test("a stage run alone is not held by another batch that stops after shape and shares its job", () => {
  const world = makeWorld();
  const kettle = { id: "kettle", kind: "prop", params: { shape: { fail: "broken" } } };
  assert.equal(
    addBatch(world, batch(world, "props-4", ["lantern", kettle], POST_PROCESS, { stop_after: "shape" })).code,
    0,
  );
  cli(world, "run");
  assert.notEqual(queueEntry(world, "props-4").state, "stopped", "kettle's failed shape keeps the batch from its stop");

  queueStageOnly(world.store, { asset: "lantern", stage: "retopo" }, undefined);
  cli(world, "run");
  assert.ok(started(world).includes("lantern/retopo"), started(world).join());
  assert.ok(!started(world).includes("lantern/rig"));
});

test("run only this stage refuses a stage already queued alone", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-5", ["lantern"], POST_PROCESS, { stop_after: "shape" })).code, 0);
  cli(world, "run");
  queueStageOnly(world.store, { asset: "lantern", stage: "retopo" }, undefined);
  assert.throws(
    () => queueStageOnly(world.store, { asset: "lantern", stage: "retopo" }, undefined),
    (error: unknown) => error instanceof Refusal && /already queued/.test(error.message),
  );
  assert.equal(readQueue(world.store).length, 2);
});

test("resume cancels a hold the batch has not reached yet, and a hold with nothing after it is refused", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-6", ["lantern"], POST_PROCESS)).code, 0);
  await holdAfter(world.store, "props-6", "shape");
  await resumeBatch(world.store, "props-6");
  assert.equal(queueEntry(world, "props-6").batch.stop_after, undefined);
  assert.equal(cli(world, "run").code, 0);
  assert.equal(queueEntry(world, "props-6").state, "done");

  assert.equal(addBatch(world, batch(world, "props-7", ["kettle"], POST_PROCESS.slice(0, 2))).code, 0);
  await assert.rejects(holdAfter(world.store, "props-7", "shape"), /nothing comes after shape/);
});

test("a hold on a batch that is already stopped is refused, so resume cannot drop it", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-8", ["lantern"], POST_PROCESS, { stop_after: "shape" })).code, 0);
  assert.equal(cli(world, "run").code, 0);
  await assert.rejects(holdAfter(world.store, "props-8", "retopo"), /is stopped: resume it first/);
});

test("resuming a batch a person stopped keeps its hold after shape", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-9", ["lantern"], POST_PROCESS, { stop_after: "shape" })).code, 0);
  const entry = join(world.store, "_pipeline", "queue", "props-9.json");
  const queued = JSON.parse(readFileSync(entry, "utf8"));
  writeFileSync(
    entry,
    JSON.stringify({ ...queued, state: "stopped", stop: { reason: "the card is needed", at: queued.added_at } }),
  );
  await resumeBatch(world.store, "props-9");
  assert.equal(queueEntry(world, "props-9").batch.stop_after, "shape");
});
