import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startTimeoutMs } from "../../src/rental/settings.ts";
import type { DryRun } from "../../src/rental/dry-run.ts";
import { rentalsReport } from "../../src/rentals-report.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import { addBatch, cliJson, cliStart, readManifestJson, until } from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
  projectedCost,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeSettings,
} from "./support.ts";

const SECONDS_PER_HOUR = 3600;
const CLOCK_SLACK_SECONDS = 30;

const secondsUntilTheStop = (body: Record<string, unknown> | undefined, createdAt: string | undefined) =>
  (Date.parse(String(body?.["stopAt"])) - Date.parse(String(createdAt))) / 1000;

const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < CLOCK_SLACK_SECONDS, `${actual} s is not near ${expected} s`);

test("a rented machine is created with a stop time the provider enforces: its maximum age", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { maxInstanceSeconds: 1800 }));
  addBatch(world, rentedBatch("b1", ["crate"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr);
  near(secondsUntilTheStop((await provider.state()).created[0], instanceRecords(world)[0]?.created_at), 1800);
});

test("nothing is rented while the bulk folder is away, and every rented file lands in it once it is there", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["crate"]));
  const disk = mkdtempSync(join(tmpdir(), "thurcast-disk-"));
  t.after(() => rmSync(disk, { recursive: true, force: true }));
  const bulk = join(disk, "assets");

  const away = cliJson<RunReport>(world, "run", "--bulk", bulk);
  assert.equal(away.code, 1);
  assert.match(away.report.refused[0]?.reason ?? "", /the bulk folder .*assets is not there: mount its disk/);
  assert.equal(creations(await provider.state()).length, 0);
  assert.equal(existsSync(bulk), false);

  mkdirSync(bulk);
  const there = cliJson<RunReport>(world, "run", "--bulk", bulk);
  assert.equal(there.code, 0, there.stderr);
  const outputs = Object.values(readManifestJson(world, "crate").rounds).flatMap(({ stages }) =>
    Object.values(stages).flatMap((stage) => Object.keys(stage.outputs)),
  );
  assert.ok(outputs.length > 0);
  for (const file of outputs)
    assert.deepEqual(
      [existsSync(join(bulk, "crate", file)), existsSync(join(world.store, "crate", file))],
      [true, false],
    );
  assert.equal(existsSync(join(bulk, "_pipeline", "jobs")), true);
  assert.equal(existsSync(join(world.store, "_pipeline", "jobs")), false);
});

test("a rented machine has a maximum age when the settings name none", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["crate"]));

  cliJson<RunReport>(world, "run");

  near(
    secondsUntilTheStop((await provider.state()).created[0], instanceRecords(world)[0]?.created_at),
    4 * SECONDS_PER_HOUR,
  );
});

test("the provider's stop comes sooner when the money left runs out before the maximum age", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: PRICE_PER_HOUR }));
  addBatch(world, rentedBatch("b1", ["crate"]));

  cliJson<RunReport>(world, "run");

  near(
    secondsUntilTheStop((await provider.state()).created[0], instanceRecords(world)[0]?.created_at),
    SECONDS_PER_HOUR,
  );
});

test("a machine whose provider did not take the stop time is deleted before any job", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { ignore_stop_at: true });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["crate"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.rentals[0]?.reason ?? "", /did not take the stop time/);
  const state = await provider.state();
  assert.deepEqual(state.pods, []);
  assert.deepEqual(state.posts, []);
});

test("a machine older than its maximum age is deleted by the runner that works on it", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { maxInstanceSeconds: 2 }));
  addBatch(world, rentedBatch("b1", ["crate"], { sleep_ms: 60_000 }));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /maximum age/);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "max-age");
});

test("a batch over its own limit rents nothing, with money left under the store ceiling", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const limited = { workers: { gpu: rentedWorker({ max_cost: 0.05 }) } };
  addBatch(world, rentedBatch("b1", ["crate"], {}, limited));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.rentals[0]?.reason ?? "", /the limit of batch b1 is \$0\.0500/);
  assert.equal(creations(await provider.state()).length, 0);
});

test("the limit of a batch also bounds the provider's stop time", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const limited = { workers: { gpu: rentedWorker({ max_cost: PRICE_PER_HOUR / 2 }) } };
  addBatch(world, rentedBatch("b1", ["crate"], {}, limited));

  cliJson<RunReport>(world, "run");

  near(
    secondsUntilTheStop((await provider.state()).created[0], instanceRecords(world)[0]?.created_at),
    SECONDS_PER_HOUR / 2,
  );
});

test("a dry run prices a rental from its spec when the settings hold no price, and names the batch limit it breaks", () => {
  const world = rentalWorld();
  writeSettings(world, { enabled: true, ceiling: 100 });
  const listed = { price_per_hour: PRICE_PER_HOUR, max_cost: 0.05 };
  addBatch(world, rentedBatch("b1", ["crate"], {}, { workers: { gpu: rentedWorker(listed) } }));

  const { code, report } = cliJson<DryRun>(world, "run", "--dry-run");

  assert.equal(code, 0);
  assert.equal(report.projected_cost.toFixed(4), projectedCost(1).toFixed(4));
  assert.equal(report.rentals[0]?.max_cost, 0.05);
  assert.match(report.would_refuse ?? "", /the limit of batch b1/);
});

test("a machine whose runner was killed is stopped by the provider, and costs nothing after that", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { maxInstanceSeconds: 3 }));
  addBatch(world, rentedBatch("b1", ["crate"], { sleep_ms: 60_000 }));
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).posts.length === 1, "the job to reach the instance");
  runner.child.kill("SIGKILL");
  await runner.exited;

  await until(async () => (await provider.state()).pods[0]?.status === "EXITED", "the provider to stop the instance");

  const [record] = instanceRecords(world);
  assert.equal(record?.deleted_at, null);
  const dayLater = Date.now() + 24 * SECONDS_PER_HOUR * 1000;
  assert.ok(rentalsReport(world.store, dayLater).spent < PRICE_PER_HOUR / 10);
});

test("a machine whose start cannot be recorded is deleted at once", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { start_delay_ms: 1500 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).pods.length === 1, "the machine to exist");
  const records = join(world.store, "_pipeline", "rentals", "instances");
  await until(() => instanceRecords(world).some(({ id }) => id !== null), "the machine to be recorded");
  chmodSync(records, 0o500);
  t.after(() => chmodSync(records, 0o700));
  await runner.exited;
  assert.deepEqual((await provider.state()).pods, []);
});

test("a machine gets the start-up time its worker declares, unless a person set one", () => {
  assert.equal(startTimeoutMs({}, 60), 600_000);
  assert.equal(startTimeoutMs({}, 900), 900_000);
  assert.equal(startTimeoutMs({ startTimeoutSeconds: 120 }, 900), 120_000);
});
