import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathsOf } from "../src/paths.ts";
import type { StageRecord } from "../src/documents.ts";
import { runnerSeenSince, whyCutShort } from "../src/runner/cut-short.ts";
import { lock, runnerLockName } from "../src/runner/lock.ts";
import type { StagePlan } from "../src/runner/plan.ts";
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

const MINUTES_LATER = 10 * 60_000;

function stepIn(world: World, name: string, laterMs = 0): Step | undefined {
  return stepsReport(world.store, Date.now() + laterMs)
    .assets.flatMap(({ runs }) => runs)
    .find((run) => run.batch === name)
    ?.steps.find(({ kind }) => kind === "stage");
}

const stateIn = (world: World, name: string, laterMs = 0) =>
  statusReport(world.store, Date.now() + laterMs).batches.find((each) => each.name === name)?.assets[0]?.stages[0];

const standingOf = (world: World, name: string, runnerWorks: boolean, laterMs = 0) =>
  pathsOf(stepsReport(world.store, Date.now() + laterMs), undefined, { runnerWorks, held: new Set() })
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
  const [path] = pathsOf(stepsReport(world.store)).paths;
  assert.deepEqual([path?.steps[0]?.counts.running, path?.steps[0]?.blocked], [0, [RUNNER_ENDED]]);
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
    const cut = stepIn(world, "b1", MINUTES_LATER);
    assert.deepEqual([cut?.state, cut?.detail], ["stopped", MACHINE_DELETED]);
    assert.equal(stateIn(world, "b1", MINUTES_LATER)?.state, "stopped");
    assert.equal(stateIn(world, "b2", MINUTES_LATER)?.state, "running");
    const standing = standingOf(world, "b1", true, MINUTES_LATER);
    assert.equal(standing?.standing, "ready to start");
    assert.match(
      standing?.reason ?? "",
      /its rented machine is deleted; another run is working: start it when that run ends/,
    );
    assert.equal(standingOf(world, "b2", true, MINUTES_LATER)?.standing, "running");
  } finally {
    writeFileSync(release, "");
    await second.exited;
  }
});

async function statesSeenWhile(world: World, run: ReturnType<typeof cliStart>) {
  const seen = new Set<string>();
  while (run.child.exitCode === null) {
    for (const { runs } of stepsReport(world.store).assets)
      for (const { steps } of runs) for (const { state } of steps) seen.add(state);
    for (const { assets } of statusReport(world.store).batches)
      for (const { stages } of assets) for (const { state } of stages) seen.add(state);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await run.exited;
  return seen;
}

test("a live run never reads as stopped, from its first step to its last", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, batch(world, "a-local", ["anvil", "barrel", "crate"], [stage("concept")]));
  addBatch(world, rentedBatch("b-rented", ["drum", "urn"], { sleep_ms: 200 }));
  for (const name of ["a-local", "b-rented"]) {
    const seen = await statesSeenWhile(world, cliStart(world, "run", "--batch", name));
    assert.ok(seen.has("running"), name);
    assert.ok(!seen.has("stopped"), `${name}: ${[...seen].join()}`);
  }
  assert.equal(started(world).length, 3);
});

test("a live run that loses its machine goes from running to failed, never over stopped", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { interrupt_on_post: 1 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"], { sleep_ms: 1000 }));
  const seen = await statesSeenWhile(world, cliStart(world, "run"));
  assert.ok(seen.has("failed"));
  assert.ok(!seen.has("stopped"), [...seen].join());
});

test("a live run that gives up its machine after two overdue pieces never reads as stopped", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel", "crate"], { fail: "given up after 9 s", overdue: true }));
  const seen = await statesSeenWhile(world, cliStart(world, "run"));
  assert.ok(seen.has("failed"));
  assert.ok(!seen.has("stopped"), [...seen].join());
});

test("a runner counts as seen when it held the store before or after the records were read", async () => {
  const { store } = makeWorld();
  const name = runnerLockName(store);
  const heldBefore = await lock(name, "test");
  const endedMeanwhile = runnerSeenSince(store);
  await heldBefore.release();
  assert.equal(endedMeanwhile(), true);
  const startedMeanwhile = runnerSeenSince(store);
  assert.equal(startedMeanwhile(), false);
  const heldAfter = await lock(name, "test");
  assert.equal(startedMeanwhile(), true);
  await heldAfter.release();
});

test("an old record that names no machine follows the machines of its batch and stage", () => {
  const record = { state: "running" } as StageRecord;
  const plan = { batch: { name: "b1" }, stage: "shape" } as StagePlan;
  const machine = (name: string, deletedAt: string | null, batchName = "b1") => ({
    name,
    batch: batchName,
    stages: ["shape"],
    deleted_at: deletedAt,
  });
  const why = (...machines: ReturnType<typeof machine>[]) =>
    whyCutShort(record, plan, { runnerWorks: true, machines, now: Date.parse("2026-01-02T00:00:00Z") });
  const long = "2026-01-01T00:00:00Z";
  assert.equal(why(machine("one", long)), MACHINE_DELETED);
  assert.equal(why(machine("one", long), machine("two", null)), undefined);
  assert.equal(why(machine("one", long, "b2")), undefined);
  assert.equal(why(), undefined);
});
