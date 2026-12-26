import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { rentalsReport } from "../../src/rentals-report.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import {
  addBatch,
  cliJson,
  cliStart,
  fakeWorker,
  readManifestJson,
  stage,
  until,
  type World,
} from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
  present,
  readJsonFile,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeSettings,
} from "./support.ts";

const COMPUTE_MS = 1000;
const OUTPUT_MS_PER_BYTE = 20;
const SHORTEST_OUTPUT_MS = 500;
const ASSETS = ["anvil", "barrel", "crate", "drum"];
const SAMPLES = [{ seconds: COMPUTE_MS / 1000, util: 100, memory_mib: 9000, phase: "compute" }];

const costOf = (seconds: number) => (PRICE_PER_HOUR * seconds) / 3600;
const shapeOf = (world: World, asset: string) => readManifestJson(world, asset).rounds["r1"]?.stages["shape"];
const assetsOf = (jobs: { asset: string }[]) => jobs.map(({ asset }) => asset);

test("the machine takes the next piece as soon as the card is free, while the finished one is sent back", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { output_ms_per_byte: OUTPUT_MS_PER_BYTE });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ASSETS, { sleep_ms: COMPUTE_MS, samples: SAMPLES }));

  const { code, stderr } = cliJson<RunReport>(world, "run");

  assert.equal(code, 0, stderr);
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.equal(state.completed.length, ASSETS.length);
  const gaps = state.computed.slice(1).map(({ from }, index) => from - (state.computed[index]?.to ?? 0));
  assert.ok(Math.max(...gaps) < SHORTEST_OUTPUT_MS / 2, `the card waited ${gaps.join(", ")} ms between two pieces`);
  const sent = state.transfers.map(({ from, to = Infinity }) => ({ from, to }));
  assert.ok(sent.every(({ from, to }) => to - from > SHORTEST_OUTPUT_MS));
  assert.ok(
    sent.slice(1).every(({ from }, index) => from >= (sent[index]?.to ?? Infinity)),
    "one transfer at a time",
  );
  assert.ok(Date.parse(instanceRecords(world)[0]?.deleted_at ?? "") >= (sent.at(-1)?.to ?? Infinity));

  const sendingAtLeast = (ASSETS.length * SHORTEST_OUTPUT_MS) / 1000;
  const batch = readJsonFile<{ sending_seconds: number; compute_share: number }>(
    join(world.store, "_pipeline", "rentals", "batches", "b1.json"),
  );
  assert.ok(batch.sending_seconds > sendingAtLeast);
  const [machine] = rentalsReport(world.store).instances;
  const time = machine?.paid_time;
  assert.ok(time && machine);
  assert.equal(time.compute, ASSETS.length);
  assert.ok(time.sending > sendingAtLeast);
  const stepSeconds = ASSETS.map((asset) => shapeOf(world, asset)?.run?.seconds ?? Infinity);
  assert.ok(
    stepSeconds.reduce((sum, seconds) => sum + seconds, 0) <= machine.seconds,
    `no paid second counts for two steps: ${stepSeconds.join(", ")} of ${machine.seconds}`,
  );
  assert.ok(Math.abs(time.compute_share - batch.compute_share) < 1e-9);
  assert.ok(Math.abs(time.startup + time.model_load + time.compute + time.waiting - machine.seconds) < 1e-6);
});

test("the longest time of a job starts when the card takes it, not when it is sent ahead", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const workers = { gpu: rentedWorker({ max_job_seconds: 3 }) };
  addBatch(world, rentedBatch("b1", ASSETS.slice(0, 3), { sleep_ms: 2000 }, { workers }));

  const { code, stderr } = cliJson<RunReport>(world, "run");

  assert.equal(code, 0, stderr);
});

test("a limit that ends the machine fails the piece on the card, and those sent ahead only wait", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { never_finish: true });
  const secondsTheCeilingBuys = 5;
  writeSettings(world, enabled(provider, { ceiling: costOf(secondsTheCeilingBuys) }));
  const workers = { gpu: rentedWorker({ startup_seconds: 0, seconds_per_job: 0.01 }) };
  addBatch(world, rentedBatch("b1", ASSETS.slice(0, 3), {}, { workers }));

  const { report } = cliJson<RunReport>(world, "run");

  assert.deepEqual(assetsOf(report.failed), ["anvil"]);
  assert.deepEqual(assetsOf(report.waiting), ["barrel", "crate"]);
  assert.match(report.waiting[0]?.reason ?? "", /rentals\.ceiling .* was reached/);
  assert.equal((await provider.state()).posts.length, 3);
  assert.equal(instanceRecords(world)[0]?.ended, "budget");
});

const PROJECTED_SECONDS = 20;
const NO_LIMIT = 100;
const nearlyAll = 3 * PROJECTED_SECONDS + 0.01;

for (const { limits, settings, rental, isAhead } of [
  { limits: "they leave room", settings: {}, rental: {}, isAhead: true },
  { limits: "the ceiling is nearly used", settings: { ceiling: costOf(nearlyAll) }, rental: {}, isAhead: false },
  { limits: "the batch limit is nearly used", settings: {}, rental: { max_cost: costOf(nearlyAll) }, isAhead: false },
  { limits: "the maximum age is near", settings: { maxInstanceSeconds: nearlyAll }, rental: {}, isAhead: false },
])
  test(`a piece is sent ahead only when every piece in line fits the limits: ${limits}`, async (t) => {
    const world = rentalWorld();
    const provider = await startProvider(t);
    writeSettings(world, enabled(provider, { ceiling: NO_LIMIT, ...settings }));
    const workers = {
      gpu: rentedWorker({ startup_seconds: 0, seconds_per_job: PROJECTED_SECONDS, ...rental }),
    };
    addBatch(world, rentedBatch("b1", ASSETS.slice(0, 3), { sleep_ms: 2000 }, { workers }));

    const { code, stderr } = cliJson<RunReport>(world, "run");

    assert.equal(code, 0, stderr);
    const [first, , last] = (await provider.state()).computed;
    assert.equal((last?.sent ?? Infinity) < (first?.to ?? 0), isAhead);
  });

function withADrawnInput(world: World, assets: string[], params: Record<string, unknown>, rental = {}) {
  const batch = rentedBatch("b1", assets, params, { workers: { gpu: rentedWorker(rental) } });
  batch.workers["fake"] = fakeWorker(world);
  batch.stages = [stage("concept"), { ...present(batch.stages[0]), needs: ["concept"] }];
  addBatch(world, batch);
}

test("a piece that cannot be sent does not let the one behind it start while the card is taken", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { start_delay_ms: 1500 });
  writeSettings(world, enabled(provider));
  withADrawnInput(world, ASSETS.slice(0, 3), { sleep_ms: 3000 }, { max_job_seconds: 4.5 });

  const runner = cliStart(world, "run");
  await until(async () => creations(await provider.state()).length === 1, "the machine to be asked for");
  const concept = readManifestJson(world, "barrel").rounds["r1"]?.stages["concept"];
  writeFileSync(join(world.store, "barrel", Object.keys(concept?.outputs ?? {})[0] ?? ""), "changed by hand");
  await runner.exited;

  assert.deepEqual(
    ["anvil", "barrel", "crate"].map((asset) => shapeOf(world, asset)?.state),
    ["checked", "failed", "checked"],
  );
  const [first, second] = (await provider.state()).computed;
  assert.ok(Date.parse(shapeOf(world, "crate")?.run?.started_at ?? "") >= (first?.to ?? Infinity));
  assert.equal(second?.asset, "crate");
  assert.equal(instanceRecords(world)[0]?.ended, "drained");
});

test("a stopped runner begins none of the pieces in line, however slow the deletion is", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { delete_delay_ms: 5000 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ASSETS.slice(0, 3), { sleep_ms: 2500 }));

  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).posts.length === 3, "every piece to be in line");
  runner.child.kill("SIGTERM");
  await runner.exited;

  assert.equal(shapeOf(world, "anvil")?.state, "failed");
  assert.match(shapeOf(world, "anvil")?.error ?? "", /the runner was stopped/);
  for (const asset of ["barrel", "crate"])
    assert.equal(existsSync(join(world.store, asset, "manifest.json")), false, `${asset} never ran`);
  assert.equal(instanceRecords(world)[0]?.ended, "stopped");
});

test("a piece the card never took waits when its own upload finds that the machine is gone", async (t) => {
  const world = rentalWorld();
  world.env["THURCAST_REQUEST_TIMEOUT_MS"] = "400";
  const provider = await startProvider(t, { inputs_until_silent: 1 });
  writeSettings(world, enabled(provider));
  withADrawnInput(world, ASSETS.slice(0, 2), { sleep_ms: 3000 });

  const { code, report } = cliJson<RunReport>(world, "run");

  assert.deepEqual([assetsOf(report.failed), assetsOf(report.waiting)], [[], ["barrel"]]);
  assert.equal(code, 1, "a lost machine with work left is no success");
  assert.equal(shapeOf(world, "anvil")?.state, "checked");
  assert.equal(instanceRecords(world)[0]?.ended, "interrupted");
});

test("a machine kept for an approval that reaches its maximum age is no failure of the run", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { idleWindowSeconds: 60, maxInstanceSeconds: 5 }));
  const batch = rentedBatch("b1", ["anvil"]);
  const shape = present(batch.stages[0]);
  batch.stages = [
    { ...shape, gate: "owner" },
    { ...shape, stage: "refine", needs: ["shape"] },
  ];
  addBatch(world, batch);

  const { code, report } = cliJson<RunReport>(world, "run");

  assert.equal(instanceRecords(world)[0]?.ended, "max-age");
  assert.deepEqual(report.failed, []);
  assert.equal(code, 0);
});

test("a machine too near its maximum age for one more piece is deleted instead of losing that piece", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { maxInstanceSeconds: 12 }));
  const workers = { gpu: rentedWorker({ startup_seconds: 0, seconds_per_job: 10 }) };
  addBatch(world, rentedBatch("b1", ASSETS.slice(0, 2), { sleep_ms: 3000 }, { workers }));

  const { code, report } = cliJson<RunReport>(world, "run");

  assert.equal(code, 1);
  assert.deepEqual([assetsOf(report.failed), assetsOf(report.waiting)], [[], ["barrel"]]);
  assert.match(report.waiting[0]?.reason ?? "", /maximum age/);
  assert.equal((await provider.state()).posts.length, 1);
  assert.equal(instanceRecords(world)[0]?.ended, "max-age");
});

test("two pieces in a row that were given up end the batch once the piece before them is home, and the next run makes the rest first", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { output_ms_per_byte: 3 * OUTPUT_MS_PER_BYTE });
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ASSETS, { sleep_ms: 200, samples: SAMPLES });
  const givenUp = ["barrel", "crate"];
  batch.assets = batch.assets.map((asset) =>
    givenUp.includes(asset.id) ? { ...asset, params: { shape: { fail: "given up after 9 s", overdue: true } } } : asset,
  );
  addBatch(world, batch);

  const first = cliJson<RunReport>(world, "run");

  assert.equal(first.code, 1, first.stderr);
  assert.deepEqual(
    ["anvil", ...givenUp].map((asset) => shapeOf(world, asset)?.state),
    ["checked", "failed", "failed"],
  );
  for (const asset of givenUp) assert.equal(shapeOf(world, asset)?.error, "given up after 9 s");
  assert.deepEqual(
    first.report.waiting.map(({ asset, reason }) => [asset, /two pieces in a row/.test(reason)]),
    [["drum", true]],
  );
  assert.equal(instanceRecords(world)[0]?.jobs, 3);
  assert.deepEqual((await provider.state()).pods, []);

  cliJson<RunReport>(world, "run");

  const state = await provider.state();
  assert.equal(creations(state).length, 2);
  assert.equal(shapeOf(world, "drum")?.state, "checked");
  assert.equal(assetsOf(state.posts)[3], "drum");
});
