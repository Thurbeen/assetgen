import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addBatch, batch, cli, cliJson, readManifestJson, review, stage } from "../runner/support.ts";
import {
  enabled,
  PRICE_PER_HOUR,
  rentalWorld,
  rentedBatch,
  RTX_4090,
  SECONDS_PER_JOB,
  STARTUP_SECONDS,
  startProvider,
  writeSettings,
} from "./support.ts";

type Planned = {
  batch: string;
  worker: string;
  gpu_type: string;
  gpu_count: number;
  image: string;
  stages: string[];
  jobs: number;
  projected_seconds: number;
  price_per_hour: number;
  projected_cost: number;
  may_count_more?: number;
};
type DryRun = {
  dry_run: true;
  rentals: Planned[];
  projected_cost: number;
  spent: number;
  ceiling: number | null;
  would_refuse: string | null;
};

test("a dry run prints what would be created and its cost from the price table, and creates nothing", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR } }));
  const batch = rentedBatch("b1", ["anvil", "barrel", "crate"]);
  const rental = batch.workers["gpu"]?.rental;
  if (rental) rental.gpu_count = 2;
  addBatch(world, batch);

  const run = cliJson<DryRun>(world, "run", "--dry-run");

  assert.equal(run.code, 0, run.stderr);
  const seconds = STARTUP_SECONDS + 3 * SECONDS_PER_JOB;
  const cost = (2 * PRICE_PER_HOUR * seconds) / 3600;
  assert.deepEqual(run.report.rentals, [
    {
      batch: "b1",
      worker: "gpu",
      gpu_type: RTX_4090,
      gpu_count: 2,
      image: "ghcr.io/example/shape:1",
      stages: ["shape"],
      jobs: 3,
      projected_seconds: seconds,
      price_per_hour: PRICE_PER_HOUR,
      projected_cost: cost,
      max_cost: null,
    },
  ]);
  assert.equal(cost.toFixed(4), "0.4747");
  assert.equal(run.report.projected_cost, cost);
  assert.equal(run.report.would_refuse, null);
  assert.deepEqual((await provider.state()).requests, []);
  assert.equal(existsSync(join(world.store, "anvil")), false);
  assert.equal(existsSync(join(world.store, "_pipeline", "rentals")), false);

  const text = cli(world, "run", "--dry-run").stdout;
  assert.match(text, /would create 1 instance with 2 × NVIDIA GeForce RTX 4090 .* for 3 jobs of shape/);
  assert.match(text, /60 s start-up \+ 3 × 300 s = 960 s at 2 × \$0\.89 per hour = \$0\.4747/);
  assert.match(text, /nothing was created/);
});

test("a dry run works with rentals disabled and says a run would refuse the batch", () => {
  const world = rentalWorld();
  writeSettings(world, { prices: { [RTX_4090]: PRICE_PER_HOUR } });
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<DryRun>(world, "run", "--dry-run");

  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.report.rentals[0]?.projected_cost, (PRICE_PER_HOUR * (STARTUP_SECONDS + SECONDS_PER_JOB)) / 3600);
  assert.match(run.report.would_refuse ?? "", /rentals\.enabled/);
});

test("a dry run says a run would refuse a batch whose projection passes the ceiling", () => {
  const world = rentalWorld();
  writeSettings(world, {
    enabled: true,
    ceiling: 0.01,
    baseUrl: "http://127.0.0.1:9/v2",
    prices: { [RTX_4090]: PRICE_PER_HOUR },
  });
  addBatch(world, rentedBatch("b1", ["anvil"]));
  assert.match(cliJson<DryRun>(world, "run", "--dry-run").report.would_refuse ?? "", /rentals\.ceiling/);
});

test("a dry run for a GPU type the price table does not list names the missing price", () => {
  const world = rentalWorld();
  writeSettings(world, { prices: { "NVIDIA A40": 0.59 } });
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cli(world, "run", "--dry-run");

  assert.equal(run.code, 1);
  assert.match(run.stderr, /rentals\.prices has no price for NVIDIA GeForce RTX 4090/);
});

test("a dry run counts no rented step behind a gate that asks nobody, and counts the one behind a picture", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR } }));
  const rented = rentedBatch("b1", ["anvil"]);
  const shapeAfter = (first: string) => {
    const made = batch(
      world,
      `after-${first}`,
      [first === "cutout" ? "anvil" : "barrel"],
      [
        stage(first, { gate: "owner", params: { files: ["seed-1.png"] } }),
        ...rented.stages.map((each) => ({ ...each, needs: [first] })),
      ],
    );
    return { ...made, workers: { ...made.workers, ...rented.workers } };
  };
  for (const first of ["cutout", "concept"]) assert.equal(addBatch(world, shapeAfter(first)).code, 0);
  for (const name of ["after-cutout", "after-concept"]) assert.equal(cli(world, "run", "--batch", name).code, 0);

  const { rentals } = cliJson<DryRun>(world, "run", "--dry-run").report;

  assert.deepEqual(
    rentals.map((rental) => [rental.batch, rental.jobs]),
    [["after-concept", 1]],
  );
});

test("a dry run says how many more jobs the run's own check may count, and why", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR } }));
  const rented = rentedBatch("b1", ["anvil"]);
  const cutout = stage("cutout", { gate: "owner", params: { files: ["seed-1.png"] } });
  const made = batch(
    world,
    "mixed",
    ["anvil", "barrel"],
    [cutout, ...rented.stages.map((each) => ({ ...each, needs: ["cutout"] }))],
  );
  assert.equal(addBatch(world, { ...made, workers: { ...made.workers, ...rented.workers } }).code, 0);
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.cutout?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "cutout", decision: "approved", outputs }]);

  const { rentals } = cliJson<DryRun>(world, "run", "--dry-run").report;
  assert.deepEqual(
    rentals.map(({ jobs, may_count_more }) => [jobs, may_count_more]),
    [[1, 1]],
  );
  assert.match(
    cli(world, "run", "--dry-run").stdout,
    /the run's own check of batch mixed may count 1 more job: it waits behind a step that asked nobody and that nobody continued/,
  );
});

test("a dry run counts the rented step behind a QA gate, also when another batch asks nobody at that step", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR } }));
  const rented = rentedBatch("b1", ["anvil"]);
  const cutoutWith = (gate: "qa" | "owner") => stage("cutout", { gate, params: { files: ["seed-1.png"] } });
  const thenShape = rented.stages.map((each) => ({ ...each, needs: ["cutout"] }));
  const made = batch(world, "asks-qa", ["anvil"], [cutoutWith("qa"), ...thenShape]);
  assert.equal(addBatch(world, { ...made, workers: { ...made.workers, ...rented.workers } }).code, 0);
  assert.equal(addBatch(world, batch(world, "asks-nobody", ["anvil"], [cutoutWith("owner")])).code, 0);
  for (const name of ["asks-qa", "asks-nobody"]) assert.equal(cli(world, "run", "--batch", name).code, 0);

  const { rentals } = cliJson<DryRun>(world, "run", "--dry-run").report;
  assert.deepEqual(
    rentals.map((rental) => [rental.batch, rental.jobs]),
    [["asks-qa", 1]],
  );
});
