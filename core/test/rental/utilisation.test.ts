import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { splitBilledSeconds } from "../../src/rental/utilisation.ts";
import { addBatch, cli, cliJson, type World } from "../runner/support.ts";
import { enabled, readJsonFile, rentalWorld, rentedBatch, startProvider, writeSettings } from "./support.ts";

type Split = { startup: number; model_load: number; compute: number; waiting: number; idle: number };
type BatchRecord = {
  batch: string;
  jobs: number;
  billed_seconds: number;
  cost: number;
  split: Split;
  compute_share: number;
};
type Findings = {
  findings: { id: string; batch?: string; source: string; status: string; what: string; stage: string }[];
};

const samples = (computeUtil: number) => [
  { seconds: 0.05, util: 0, memory_mib: 2000, phase: "load" },
  { seconds: 0.1, util: computeUtil, memory_mib: 9000, phase: "compute" },
  { seconds: 0.05, util: 0, memory_mib: 9000, phase: "io" },
];

const batchRecord = (world: World, name: string) =>
  readJsonFile<BatchRecord>(join(world.store, "_pipeline", "rentals", "batches", `${name}.json`));
const findingsPath = (world: World) => join(world.store, "_pipeline", "findings.json");

async function drained(
  t: Parameters<typeof startProvider>[0],
  computeUtil: number,
  minComputeShare: number | undefined,
) {
  const world = rentalWorld();
  const provider = await startProvider(t, world);
  writeSettings(world, enabled(provider, minComputeShare === undefined ? {} : { minComputeShare }));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"], { sleep_ms: 200, samples: samples(computeUtil) }));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  return world;
}

test("billed seconds split into start-up, model load, compute, waiting and idle, and add up", () => {
  const split = splitBilledSeconds({
    billedSeconds: 100,
    startupSeconds: 20,
    samples: [
      { seconds: 1, util: 0, memory_mib: 100, phase: "load" },
      { seconds: 1, util: 30, memory_mib: 100, phase: "load" },
      { seconds: 1, util: 100, memory_mib: 9000, phase: "compute" },
      { seconds: 1, util: 50, memory_mib: 9000, phase: "compute" },
      { seconds: 1, util: 0, memory_mib: 9000, phase: "io" },
    ],
  });
  assert.deepEqual(split, { startup: 20, model_load: 2, compute: 1.5, waiting: 1.5, idle: 75 });
});

test("samples that cover more than the billed time leave no negative idle", () => {
  const split = splitBilledSeconds({
    billedSeconds: 2,
    startupSeconds: 1,
    samples: [{ seconds: 5, util: 100, memory_mib: 1, phase: "compute" }],
  });
  assert.equal(split.idle, 0);
});

test("the batch record holds the split of its billed seconds from the samples the worker reported", async (t) => {
  const world = await drained(t, 100, undefined);

  const record = batchRecord(world, "b1");

  assert.equal(record.jobs, 2);
  assert.ok(Math.abs(record.split.model_load - 0.1) < 1e-9, JSON.stringify(record.split));
  assert.ok(Math.abs(record.split.compute - 0.2) < 1e-9);
  assert.ok(Math.abs(record.split.waiting - 0.1) < 1e-9);
  assert.ok(record.split.startup > 0);
  const sum =
    record.split.startup + record.split.model_load + record.split.compute + record.split.waiting + record.split.idle;
  assert.ok(Math.abs(sum - record.billed_seconds) < 1e-6, `${sum} against ${record.billed_seconds}`);
  assert.ok(Math.abs(record.compute_share - 0.2 / record.billed_seconds) < 1e-6);
  assert.ok(Math.abs(record.cost - (record.billed_seconds * 0.89) / 3600) < 1e-9);
  assert.equal(existsSync(findingsPath(world)), false);
});

test("a batch whose compute share is under rentals.minComputeShare opens a finding", async (t) => {
  const world = await drained(t, 1, 0.9);

  const { findings } = readJsonFile<Findings>(findingsPath(world));

  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.id, "rental-compute-share-b1");
  assert.equal(findings[0]?.batch, "b1");
  assert.equal(findings[0]?.stage, "shape");
  assert.equal(findings[0]?.source, "runner");
  assert.equal(findings[0]?.status, "open");
  assert.match(findings[0]?.what ?? "", /under rentals\.minComputeShare 90%/);
});

test("a batch at or over the threshold opens no finding, and neither does one with no threshold set", async (t) => {
  assert.equal(existsSync(findingsPath(await drained(t, 100, 0.0001))), false);
  assert.equal(existsSync(findingsPath(await drained(t, 1, undefined))), false);
});

test("a finding a person closed stays closed when the batch rents again", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, world);
  writeSettings(world, enabled(provider, { minComputeShare: 0.9 }));
  addBatch(world, rentedBatch("b1", ["anvil"], { samples: samples(1) }));
  cli(world, "run");
  const document = readJsonFile<Findings>(findingsPath(world));
  writeFileSync(
    findingsPath(world),
    JSON.stringify({ ...document, findings: document.findings.map((finding) => ({ ...finding, status: "closed" })) }),
  );
  const again = rentedBatch("b1", ["anvil"], { samples: samples(2) });
  const path = join(world.store, "_pipeline", "queue", "b1.json");
  writeFileSync(path, JSON.stringify({ ...readJsonFile<object>(path), batch: again }));

  assert.equal(cli(world, "run").code, 0);

  assert.deepEqual(
    readJsonFile<Findings>(findingsPath(world)).findings.map((finding) => finding.status),
    ["closed"],
  );
});
