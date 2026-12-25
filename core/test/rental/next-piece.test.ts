import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { rentalsReport } from "../../src/rentals-report.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import { addBatch, cliJson } from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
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

for (const { has, spareSeconds, isAhead } of [
  { has: "enough for every piece in line", spareSeconds: 60, isAhead: true },
  { has: "too little for one more in line", spareSeconds: 0.01, isAhead: false },
])
  test(`a piece is sent ahead only when the money covers all in line: ${has}`, async (t) => {
    const world = rentalWorld();
    const provider = await startProvider(t);
    const secondsPerJob = 20;
    const assets = ASSETS.slice(0, 3);
    const ceiling = costOf(assets.length * secondsPerJob + spareSeconds);
    writeSettings(world, enabled(provider, { ceiling }));
    const workers = { gpu: rentedWorker({ startup_seconds: 0, seconds_per_job: secondsPerJob }) };
    addBatch(world, rentedBatch("b1", assets, { sleep_ms: 2000 }, { workers }));

    const { code, stderr } = cliJson<RunReport>(world, "run");

    assert.equal(code, 0, stderr);
    const [first, , last] = (await provider.state()).computed;
    assert.equal((last?.sent ?? Infinity) < (first?.to ?? 0), isAhead);
  });
