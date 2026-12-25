import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { forecastStart } from "../../src/estimate.ts";
import { savePipeline } from "../../src/pipeline.ts";
import { dryRun } from "../../src/rental/dry-run.ts";
import { runnerLockName, tryLock } from "../../src/runner/lock.ts";
import { loadManifests, planBatch } from "../../src/runner/plan.ts";
import { addToQueue, readQueue } from "../../src/runner/queue.ts";
import { runQueue } from "../../src/runner/runner.ts";
import type { Batch, QueueEntry } from "../../src/runner/schema.ts";
import type { PipelineStage } from "../../src/schema/pipeline.ts";
import { stepsReport } from "../../src/steps.ts";
import { batch, capture, makeWorld, stage, type World } from "./support.ts";

type Stage = Batch["stages"][number];

const unplaced = (name: string, more: Partial<Stage> = {}): Stage => {
  const { placement: _placement, ...rest } = stage(name, more);
  return rest;
};

const inStore = (world: World, ...path: string[]) => join(world.store, "_pipeline", ...path);
const textOf = (world: World, ...path: string[]) => readFileSync(inStore(world, ...path), "utf8");
const queued = (world: World, name: string) => JSON.parse(textOf(world, "queue", `${name}.json`)) as QueueEntry;
const stageInFile = (world: World, name = "b1") => queued(world, name).batch.stages[0] as Stage;

const RENTED: Partial<PipelineStage> = { place: "rented-gpu", account: "spare" };

function savedByTheReleaseBefore(world: World, more: Partial<PipelineStage>) {
  const make: PipelineStage = { id: "make", label: "Make", kind: "run", steps: ["shape"], ...more };
  writeFileSync(
    inStore(world, "pipeline.json"),
    JSON.stringify({ version: 1, versions: [{ n: 1, at: "2026-12-01T00:00:00Z", pipeline: { stages: [make] } }] }),
  );
}

function storeOfTheReleaseBefore(pipeline: Partial<PipelineStage>, own: Partial<Stage> = {}): World {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["lantern"], [{ ...unplaced("shape"), ...own }]));
  savedByTheReleaseBefore(world, pipeline);
  return world;
}

const run = (world: World) =>
  runQueue({
    store: world.store,
    publish: capture().publish,
    gpu: async () => ({ total_vram_mib: 8192, users: [] }),
    gpuLock: world.env.THURCAST_GPU_LOCK ?? "",
    commit: "testcommit",
    warn: () => {},
  });

const keysOf = (world: World, entries: QueueEntry[]) =>
  entries.flatMap(({ batch: each }) =>
    planBatch(world.store, each, loadManifests(world.store, entries), new Map()).map((plan) =>
      plan.kind === "runnable" ? plan.key : plan.kind,
    ),
  );

for (const [opened, open] of [
  ["a run", (world: World) => run(world)],
  ["the steps report", (world: World) => stepsReport(world.store)],
  ["a new batch", (world: World) => addToQueue(world.store, batch(world, "b2", ["anvil"], [unplaced("shape")]))],
  ["a read of the queue", (world: World) => readQueue(world.store)],
] as const)
  test(`${opened} writes the saved pipeline's settings into a queued batch once, and leaves pipeline.json as it is`, async () => {
    const world = storeOfTheReleaseBefore(RENTED);
    const pipeline = textOf(world, "pipeline.json");
    const keys = keysOf(world, [queued(world, "b1")]);

    await open(world);
    assert.equal(stageInFile(world).placement, "rented");
    assert.equal(stageInFile(world).account, "spare");
    assert.match(keys[0] ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(keysOf(world, [queued(world, "b1")]), keys);
    assert.equal(textOf(world, "pipeline.json"), pipeline);

    const files = [textOf(world, "queue", "b1.json"), textOf(world, "pipeline-carried-over.json")];
    readQueue(world.store);
    stepsReport(world.store);
    assert.deepEqual([textOf(world, "queue", "b1.json"), textOf(world, "pipeline-carried-over.json")], files);
  });

test("a dry run carries the settings over before it plans", () => {
  const world = storeOfTheReleaseBefore({ place: "local-cpu" });
  dryRun(world.store);
  assert.equal(stageInFile(world).placement, "cpu");
});

test("a batch keeps the settings it writes itself, and takes only those it leaves out", () => {
  const world = storeOfTheReleaseBefore(
    { ...RENTED, storage: "bulk", parallel: 4, timeout_min: 30 },
    { placement: "local", parallel: 2 },
  );
  readQueue(world.store);
  assert.deepEqual(stageInFile(world), {
    ...stage("shape"),
    placement: "local",
    account: "spare",
    storage: "bulk",
    parallel: 2,
    timeout_min: 30,
  });
});

test("each place of a saved stage becomes the placement it stood for", () => {
  for (const [saved, carried] of [
    [
      { place: "local-gpu", gpu: "card-a" },
      { placement: "local", gpu: "card-a" },
    ],
    [{ place: "local-cpu" }, { placement: "cpu" }],
    [{ place: "rented-gpu", account: "any" }, { placement: "rented" }],
    [{ place: "any" }, { placement: "auto" }],
  ] as [Partial<PipelineStage>, Partial<Stage>][]) {
    const world = storeOfTheReleaseBefore(saved);
    readQueue(world.store);
    assert.deepEqual(stageInFile(world), { ...unplaced("shape"), ...carried });
  }
});

test("a done batch and a step no saved stage covers keep their files", () => {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["lantern"], [unplaced("shape")]));
  addToQueue(world.store, batch(world, "b2", ["anvil"], [unplaced("polish")]));
  writeFileSync(inStore(world, "queue", "b1.json"), JSON.stringify({ ...queued(world, "b1"), state: "done" }));
  savedByTheReleaseBefore(world, RENTED);
  const files = () => ["b1", "b2"].map((name) => textOf(world, "queue", `${name}.json`));
  const before = files();
  readQueue(world.store);
  assert.deepEqual(files(), before);
});

test("a batch queued after the carry-over with no placement runs local, in the queue and in its estimate", () => {
  const world = storeOfTheReleaseBefore(RENTED);
  addToQueue(world.store, batch(world, "b2", ["anvil"], [unplaced("shape")]));
  readQueue(world.store);
  assert.equal(stageInFile(world, "b2").placement, undefined);
  const placed = stepsReport(world.store).assets.find(({ id }) => id === "anvil")?.runs[0]?.steps[0]?.placement;
  assert.equal(placed, "local");
  assert.deepEqual(forecastStart(world.store, [{ stage: "shape" }], 1, undefined), {});
});

test("a pipeline first saved by this release changes no queued batch", () => {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["lantern"], [unplaced("shape")]));
  savePipeline(world.store, { stages: [{ id: "make", label: "Make", kind: "run", steps: ["shape"], ...RENTED }] });
  readQueue(world.store);
  assert.equal(stageInFile(world).placement, undefined);
});

test("while another runner works on the store its files stay as they are, a read shows where the batch runs, and a save is refused", async () => {
  const world = storeOfTheReleaseBefore(RENTED);
  const lock = await tryLock(runnerLockName(world.store), "the runner of the release before");
  assert.ok("release" in lock);
  assert.equal(readQueue(world.store)[0]?.batch.stages[0]?.placement, "rented");
  assert.throws(() => savePipeline(world.store, { stages: [] }), /no stage/);
  const mine = { stages: [{ id: "make", label: "Make", kind: "run" as const, steps: ["shape"] }] };
  assert.throws(() => savePipeline(world.store, mine), /a run works on the store/);
  assert.equal(stageInFile(world).placement, undefined);
  assert.equal(existsSync(inStore(world, "pipeline-carried-over.json")), false);
  await lock.release();
  readQueue(world.store);
  assert.equal(stageInFile(world).placement, "rented");
});

test("a store with no saved pipeline gets no mark", async () => {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["lantern"], [unplaced("shape")]));
  assert.equal((await run(world)).ran, 1);
  assert.equal(existsSync(inStore(world, "pipeline-carried-over.json")), false);
});

test("a batch added with no placement while another runner works runs local, also after the carry-over", async () => {
  const world = storeOfTheReleaseBefore(RENTED);
  const lock = await tryLock(runnerLockName(world.store), "the runner of the release before");
  assert.ok("release" in lock);
  addToQueue(world.store, batch(world, "b2", ["anvil"], [unplaced("shape")]));
  await lock.release();
  readQueue(world.store);
  assert.equal(stageInFile(world).placement, "rented");
  assert.equal(stageInFile(world, "b2").placement, "local");
});

test("a store that cannot be written is still read, with the settings of its saved pipeline", () => {
  const world = storeOfTheReleaseBefore(RENTED);
  const folders = [inStore(world, "queue"), inStore(world)];
  for (const folder of folders) chmodSync(folder, 0o555);
  try {
    assert.equal(readQueue(world.store)[0]?.batch.stages[0]?.placement, "rented");
  } finally {
    for (const folder of folders) chmodSync(folder, 0o755);
  }
  assert.equal(stageInFile(world).placement, undefined);
});
