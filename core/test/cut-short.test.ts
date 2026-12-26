import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathsOf } from "../src/paths.ts";
import { statusLines, statusReport } from "../src/runner/status.ts";
import { type Step, stepsReport } from "../src/steps.ts";
import { enabled, instanceRecords, rentalWorld, rentedBatch, startProvider, writeSettings } from "./rental/support.ts";
import {
  addBatch,
  batch,
  cli,
  cliStart,
  leaveARunningJob,
  makeWorld,
  stage,
  started,
  tempDir,
  until,
  type World,
} from "./runner/support.ts";

const RUNNER_ENDED = "stopped, not finished: its runner ended";
const MACHINE_DELETED = "stopped, not finished: its rented machine is deleted";

function stepIn(world: World, name: string): Step | undefined {
  return stepsReport(world.store)
    .assets.flatMap(({ runs }) => runs)
    .find((run) => run.batch === name)
    ?.steps.find(({ kind }) => kind === "stage");
}

const stateIn = (world: World, name: string) =>
  statusReport(world.store).batches.find((each) => each.name === name)?.assets[0]?.stages[0];

const standingOf = (world: World, name: string, runnerWorks: boolean) =>
  pathsOf(stepsReport(world.store), undefined, { runnerWorks, held: new Set() })
    .paths.flatMap(({ batches }) => batches)
    .find((each) => each.name === name);

test("a step whose runner was killed reads as stopped and not finished, and runs again with the next run", async () => {
  const world = makeWorld();
  const release = join(tempDir("cut-short"), "go");
  addBatch(world, batch(world, "b1", ["anvil"], [stage("shape", { params: { hold_until_file: release } })]));
  await leaveARunningJob(world);

  assert.deepEqual([stepIn(world, "b1")?.state, stepIn(world, "b1")?.detail], ["stopped", RUNNER_ENDED]);
  assert.equal(stateIn(world, "b1")?.state, "stopped");
  assert.match(statusLines(statusReport(world.store)).join("\n"), /its runner ended; next: thurcast batch run b1/);
  const standing = standingOf(world, "b1", false);
  assert.deepEqual([standing?.standing, standing?.reason], ["ready to start", RUNNER_ENDED]);

  writeFileSync(release, "");
  assert.equal(cli(world, "run").code, 0);
  assert.equal(stepIn(world, "b1")?.state, "done");
});

test("a step whose rented machine is deleted reads as stopped while a runner works on another batch", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 60_000 }));
  const first = cliStart(world, "run");
  await until(() => stepIn(world, "b1")?.state === "running", "the rented step to run");
  first.child.kill("SIGKILL");
  await first.exited;
  assert.equal(cli(world, "rentals", "watchdog").code, 0);
  assert.notEqual(instanceRecords(world)[0]?.deleted_at, null);

  const release = join(tempDir("cut-short"), "go");
  addBatch(world, batch(world, "b2", ["barrel"], [stage("concept", { params: { hold_until_file: release } })]));
  const second = cliStart(world, "run", "--batch", "b2");
  try {
    await until(() => stepIn(world, "b2")?.state === "running", "the other batch to run");
    assert.deepEqual([stepIn(world, "b1")?.state, stepIn(world, "b1")?.detail], ["stopped", MACHINE_DELETED]);
    assert.equal(stateIn(world, "b1")?.state, "stopped");
    assert.equal(stateIn(world, "b2")?.state, "running");
    const standing = standingOf(world, "b1", true);
    assert.equal(standing?.standing, "ready to start");
    assert.match(
      standing?.reason ?? "",
      /its rented machine is deleted; another run is working: start it when that run ends/,
    );
    assert.equal(standingOf(world, "b2", true)?.standing, "running");
  } finally {
    writeFileSync(release, "");
    await second.exited;
  }
});

test("a live run never reads as stopped, from its first step to its last", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, batch(world, "a-local", ["anvil", "barrel", "crate"], [stage("concept")]));
  addBatch(world, rentedBatch("b-rented", ["drum", "urn"], { sleep_ms: 200 }));
  const run = cliStart(world, "run");
  const seen = new Set<string>();
  while (run.child.exitCode === null) {
    for (const { runs } of stepsReport(world.store).assets)
      for (const { steps } of runs) for (const { state } of steps) seen.add(state);
    for (const { assets } of statusReport(world.store).batches)
      for (const { stages } of assets) for (const { state } of stages) seen.add(state);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(await run.exited, 0);
  assert.equal(started(world).length, 3);
  assert.ok(seen.has("running"));
  assert.ok(!seen.has("stopped"), [...seen].join());
});
