import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { useBulkRoot } from "../../src/bulk.ts";
import type { GpuProbe } from "../../src/runner/gpu.ts";
import { savePipeline } from "../../src/pipeline.ts";
import {
  applyReviews,
  loadManifests,
  planBatch,
  readReviews,
  type StagePlan,
  type Todo,
} from "../../src/runner/plan.ts";
import { addToQueue } from "../../src/runner/queue.ts";
import { jobsToSendWith, runQueue } from "../../src/runner/runner.ts";
import type { Batch } from "../../src/runner/schema.ts";
import { JobFailure, runOnWorker } from "../../src/runner/transport.ts";
import type { Job } from "../../src/documents.ts";
import { queueAsRun } from "../../src/runner/stage-settings.ts";
import type { PipelineStage } from "../../src/schema/pipeline.ts";
import { addBatch, batch, capture, cli, fakeWorker, makeWorld, stage, tempDir, type World } from "./support.ts";

const makeStage = (more: Partial<PipelineStage>): PipelineStage => ({
  id: "make",
  label: "Make",
  kind: "run",
  steps: ["shape"],
  ...more,
});

const saveMake = (world: World, more: Partial<PipelineStage>) =>
  savePipeline(world.store, { stages: [makeStage(more)] });

const unplaced = (name: string): Batch["stages"][number] => {
  const { placement: _placement, ...rest } = stage(name);
  return rest as Batch["stages"][number];
};

function nextPlan(world: World, warnings: string[] = []): (StagePlan & Todo)[] {
  const entries = queueAsRun(world.store, (warning) => warnings.push(warning));
  const manifests = loadManifests(world.store, entries);
  const { decisions } = applyReviews(world.store, manifests, readReviews(world.store));
  return entries
    .flatMap((entry) => planBatch(world.store, entry.batch, manifests, decisions))
    .filter((plan): plan is StagePlan & Todo => plan.kind === "runnable");
}

const noGpuWanted: GpuProbe = async () => {
  throw new Error("a job placed on the CPU asked for the GPU");
};

const run = (world: World, gpu = noGpuWanted, warn: (message: string) => void = () => {}) =>
  runQueue({
    store: world.store,
    publish: capture().publish,
    gpu,
    gpuLock: world.env.THURCAST_GPU_LOCK ?? "",
    commit: "testcommit",
    warn,
  });

test("a stage moved from the local GPU to the CPU plans its next batch on the CPU", () => {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["anvil"], [unplaced("shape")]));

  saveMake(world, { place: "local-gpu", gpu: "card-a" });
  assert.deepEqual(nextPlan(world)[0]?.executor, { place: "local", gpu: "card-a" });

  saveMake(world, { place: "local-cpu" });
  assert.deepEqual(nextPlan(world)[0]?.executor, { place: "cpu" });
});

test("a stage moved from the store to the bulk folder plans its next batch to write to the bulk folder", () => {
  const world = makeWorld();
  const bulk = tempDir("bulk");
  useBulkRoot(world.store, bulk);
  try {
    addToQueue(world.store, batch(world, "b1", ["anvil"], [unplaced("shape")]));

    saveMake(world, { storage: "store" });
    assert.equal(nextPlan(world)[0]?.writes_to, world.store);

    saveMake(world, { storage: "bulk" });
    assert.equal(nextPlan(world)[0]?.writes_to, bulk);
  } finally {
    useBulkRoot(world.store, undefined);
  }
});

test("a stage on the CPU runs without asking for the GPU, even when its worker declares VRAM", async () => {
  const world = makeWorld();
  saveMake(world, { place: "local-cpu" });
  addToQueue(
    world.store,
    batch(world, "b1", ["anvil"], [unplaced("shape")], {
      workers: { fake: fakeWorker(world, 4096) },
    }),
  );
  const report = await run(world);
  assert.deepEqual(report.failed, []);
  assert.equal(report.ran, 1);
});

test("a stage whose storage is the store writes there although a bulk folder is set", async () => {
  const world = makeWorld();
  const bulk = tempDir("bulk");
  useBulkRoot(world.store, bulk);
  try {
    saveMake(world, { storage: "store" });
    addToQueue(world.store, batch(world, "b1", ["anvil"], [unplaced("shape")]));
    const report = await run(world, async () => ({ total_vram_mib: 8192, users: [] }));
    assert.equal(report.ran, 1, JSON.stringify(report));
    assert.ok(existsSync(join(world.store, "anvil", "shape", "r1", "shape.txt")));
    assert.equal(existsSync(join(bulk, "anvil", "shape")), false);
  } finally {
    useBulkRoot(world.store, undefined);
  }
});

test("acceptance 3: a batch run from the command line with its stage set to bulk writes under the bulk folder", () => {
  const world = makeWorld();
  const bulk = tempDir("bulk");
  const pipeline = join(tempDir("pipeline"), "pipeline.json");
  writeFileSync(pipeline, JSON.stringify({ stages: [makeStage({ storage: "bulk" })] }));
  assert.equal(cli(world, "pipeline", "save", pipeline).code, 0);
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [unplaced("shape")])).code, 0);
  const ran = cli(world, "run", "--bulk", bulk);
  assert.equal(ran.code, 0, ran.stderr);
  assert.ok(existsSync(join(bulk, "anvil", "shape", "r1", "shape.txt")));
  assert.equal(existsSync(join(world.store, "anvil", "shape", "r1", "shape.txt")), false);
});

test("a batch file's own placement wins over the pipeline, with a warning in the run log", async () => {
  const world = makeWorld();
  saveMake(world, { place: "local-cpu" });
  addToQueue(world.store, batch(world, "b1", ["anvil"], [stage("shape", { placement: "local" })]));
  const warnings: string[] = [];
  assert.deepEqual(nextPlan(world, warnings)[0]?.executor, { place: "local" });
  assert.match(warnings.join("\n"), /b1.*shape.*placement local.*make.*cpu/);

  const logged: string[] = [];
  await run(
    world,
    async () => ({ total_vram_mib: 8192, users: [] }),
    (message) => logged.push(message),
  );
  assert.match(logged.join("\n"), /placement local/);
});

test("a stage the pipeline rents is refused while rentals are off, and nothing is rented", async () => {
  const world = makeWorld();
  saveMake(world, { place: "rented-gpu" });
  addToQueue(world.store, batch(world, "b1", ["anvil"], [unplaced("shape")]));
  const report = await run(world);
  assert.equal(report.ran, 0);
  assert.match(report.refused[0]?.reason ?? "", /rented GPU/);
  assert.deepEqual(report.rentals, []);
});

test("a stage writing to the bulk folder is refused when no bulk folder is set", async () => {
  const world = makeWorld();
  saveMake(world, { storage: "bulk" });
  addToQueue(world.store, batch(world, "b1", ["anvil"], [unplaced("shape")]));
  const report = await run(world);
  assert.match(report.refused[0]?.reason ?? "", /bulk folder/);
});

test("the pipeline's parallel and timeout reach the plan, and its tries and keep leave the job key alone", () => {
  const world = makeWorld();
  const together = {
    ...fakeWorker(world),
    transport: { kind: "http" as const, url: "http://127.0.0.1:9", batch: 5 },
  };
  addToQueue(
    world.store,
    batch(world, "b1", ["anvil", "crate", "lamp"], [unplaced("shape")], { workers: { fake: together } }),
  );
  const keyBefore = nextPlan(world)[0]?.key;
  saveMake(world, { tries: 3, keep: 2, parallel: 2, timeout_min: 30 });
  const plans = nextPlan(world);
  assert.equal(plans[0]?.key, keyBefore);
  assert.equal(plans[0]?.timeout_min, 30);
  assert.equal(jobsToSendWith(plans[0] as StagePlan & Todo, plans, new Set()).length, 2);
});

test("a stage on the CPU whose http worker needs VRAM fails instead of using the GPU unlocked", async () => {
  const world = makeWorld();
  saveMake(world, { place: "local-cpu" });
  const onTheGpu = {
    ...fakeWorker(world, 4096),
    transport: { kind: "http" as const, url: "http://127.0.0.1:9" },
  };
  addToQueue(world.store, batch(world, "b1", ["anvil"], [unplaced("shape")], { workers: { fake: onTheGpu } }));
  const report = await run(world);
  assert.match(report.failed[0]?.error ?? "", /cannot keep it off the GPU/);
});

test("without a saved pipeline a batch runs as its file says", () => {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["anvil"], [stage("shape", { placement: "local" })]));
  const warnings: string[] = [];
  assert.deepEqual(nextPlan(world, warnings)[0]?.executor, { place: "local" });
  assert.deepEqual(warnings, []);
});

test("a subprocess job is stopped when its timeout passes", async () => {
  const world = makeWorld();
  const dir = tempDir("job");
  writeFileSync(
    join(dir, "job.json"),
    JSON.stringify({
      job_key: "k1",
      asset: "anvil",
      stage: "shape",
      inputs: {},
      params: { sleep_ms: 10_000 },
      output_dir: "out",
    }),
  );
  const started = Date.now();
  await assert.rejects(
    runOnWorker(fakeWorker(world), {
      dir,
      job: { job_key: "k1" } as Job,
      holdsGpu: false,
      workers: {},
      signal: AbortSignal.timeout(100),
    }),
    JobFailure,
  );
  assert.ok(Date.now() - started < 5_000);
});
