import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import type { StatusReport } from "../../src/runner/status.ts";
import {
  addBatch,
  batch,
  cli,
  cliJson,
  cliStart,
  leaveARunningJob,
  makeWorld,
  readManifestJson,
  stage,
  started,
  tempDir,
  until,
  type World,
} from "./support.ts";

const REASON = "the owner needs the card";

const jobsDir = (world: World) => join(world.store, "_pipeline", "jobs");

function jobFolderFiles(world: World): Record<string, string> {
  const [key = ""] = readdirSync(jobsDir(world));
  const folder = join(jobsDir(world), key);
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((file) => statSync(join(folder, file)).isFile())
      .sort()
      .map((file) => [`${key}/${file}`, readFileSync(join(folder, file), "utf8")]),
  );
}

const queueEntry = (world: World, name: string) =>
  JSON.parse(readFileSync(join(world.store, "_pipeline", "queue", `${name}.json`), "utf8")) as {
    state: string;
    stop?: { reason: string; at: string };
  };

const trainRecord = (world: World) => readManifestJson(world, "lantern").rounds.r1?.stages.train;

function queueTraining(world: World): string {
  const release = join(tempDir("release"), "go");
  addBatch(world, batch(world, "turns-1", ["lantern"], [stage("train", { params: { hold_until_file: release } })]));
  return release;
}

test("a stopped job keeps its folder, is not started again, and runs again once resumed", async () => {
  const world = makeWorld();
  const release = queueTraining(world);
  await leaveARunningJob(world);
  writeFileSync(release, "");
  const left = jobFolderFiles(world);
  assert.ok(Object.keys(left).length > 0);

  const stop = cli(world, "stop", "--batch", "turns-1", "--reason", REASON);

  assert.equal(stop.code, 0, stop.stderr);
  assert.equal(trainRecord(world)?.state, "stopped");
  assert.equal(trainRecord(world)?.stop?.reason, REASON);
  assert.ok(trainRecord(world)?.stop?.at);
  assert.equal(queueEntry(world, "turns-1").state, "stopped");
  assert.equal(queueEntry(world, "turns-1").stop?.reason, REASON);
  assert.deepEqual(jobFolderFiles(world), left);
  const events = readFileSync(join(world.store, "_pipeline", "events.jsonl"), "utf8")
    .trim()
    .split("\n");
  const stopped = events.map((line) => JSON.parse(line)).find((event) => event.type === "thurcast.stage.stopped");
  assert.equal(stopped?.data.reason, REASON);
  const status = cliJson<StatusReport>(world, "status");
  assert.deepEqual(status.report.batches[0]?.assets[0]?.stages[0], {
    stage: "train",
    state: "stopped",
    round: "r1",
    job_key: trainRecord(world)?.job_key,
    note: REASON,
  });

  const held = cliJson<RunReport>(world, "run");

  assert.equal(held.code, 0, held.stderr);
  assert.deepEqual(started(world), ["lantern/train"]);
  assert.deepEqual(held.report.waiting, [
    { batch: "turns-1", asset: "lantern", stage: "train", reason: `stopped: ${REASON}` },
  ]);
  assert.deepEqual(held.report.batches, [{ name: "turns-1", state: "stopped" }]);
  assert.equal(trainRecord(world)?.state, "stopped");
  assert.deepEqual(jobFolderFiles(world), left);

  const resume = cli(world, "resume", "--batch", "turns-1");
  assert.equal(resume.code, 0, resume.stderr);
  const resumed = cliJson<RunReport>(world, "run");

  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(started(world), ["lantern/train", "lantern/train"]);
  assert.equal(trainRecord(world)?.state, "checked");
  assert.equal(trainRecord(world)?.stop, undefined);
  assert.deepEqual(resumed.report.batches, [{ name: "turns-1", state: "done" }]);
});

test("stop is refused while a runner works on the store, and the job goes on", async () => {
  const world = makeWorld();
  const release = queueTraining(world);
  const runner = cliStart(world, "run");
  await until(() => started(world).length === 1, "the job to start");

  const stop = cli(world, "stop", "--batch", "turns-1", "--reason", REASON);
  const stateDuringTheRun = trainRecord(world)?.state;
  writeFileSync(release, "");
  const runnerExit = await runner.exited;

  assert.equal(stop.code, 1);
  assert.match(stop.stderr, /a runner is working on/);
  assert.equal(stateDuringTheRun, "running");
  assert.equal(runnerExit, 0);
  assert.equal(trainRecord(world)?.state, "checked");
});

test("another batch asking for the same stopped job does not start it either", async () => {
  const world = makeWorld();
  const release = queueTraining(world);
  await leaveARunningJob(world);
  writeFileSync(release, "");
  assert.equal(cli(world, "stop", "--batch", "turns-1", "--reason", REASON).code, 0);
  addBatch(world, batch(world, "turns-2", ["lantern"], [stage("train", { params: { hold_until_file: release } })]));

  const held = cliJson<RunReport>(world, "run");

  assert.equal(held.code, 0, held.stderr);
  assert.deepEqual(started(world), ["lantern/train"]);
  assert.equal(trainRecord(world)?.state, "stopped");
  assert.deepEqual(
    held.report.waiting.filter((waiting) => waiting.batch === "turns-2"),
    [{ batch: "turns-2", asset: "lantern", stage: "train", reason: `stopped: ${REASON}` }],
  );
});

test("a batch whose only stage was stopped through another batch can be stopped too, and keeps the first reason on the record", async () => {
  const world = makeWorld();
  const release = queueTraining(world);
  await leaveARunningJob(world);
  writeFileSync(release, "");
  addBatch(world, batch(world, "turns-2", ["lantern"], [stage("train", { params: { hold_until_file: release } })]));
  assert.equal(cli(world, "stop", "--batch", "turns-1", "--reason", REASON).code, 0);

  const stop = cli(world, "stop", "--batch", "turns-2", "--reason", "replaced by turns-1");

  assert.equal(stop.code, 0, stop.stderr);
  assert.equal(queueEntry(world, "turns-2").state, "stopped");
  assert.equal(queueEntry(world, "turns-2").stop?.reason, "replaced by turns-1");
  assert.equal(trainRecord(world)?.stop?.reason, REASON);
});

test("resuming one of two stopped batches that share a job runs it, and the other stays stopped in the queue", async () => {
  const world = makeWorld();
  const release = queueTraining(world);
  await leaveARunningJob(world);
  writeFileSync(release, "");
  addBatch(world, batch(world, "turns-2", ["lantern"], [stage("train", { params: { hold_until_file: release } })]));
  assert.equal(cli(world, "stop", "--batch", "turns-1", "--reason", REASON).code, 0);
  assert.equal(cli(world, "stop", "--batch", "turns-2", "--reason", "replaced by turns-1").code, 0);

  assert.equal(cli(world, "resume", "--batch", "turns-2").code, 0);
  const resumed = cliJson<RunReport>(world, "run");

  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(started(world), ["lantern/train", "lantern/train"]);
  assert.equal(trainRecord(world)?.state, "checked");
  assert.equal(queueEntry(world, "turns-1").state, "stopped");
});

test("a batch a killed runner left marked running, with no stage running, can be stopped", async () => {
  const world = makeWorld();
  queueTraining(world);
  const file = join(world.store, "_pipeline", "queue", "turns-1.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), state: "running" }));

  const stop = cli(world, "stop", "--batch", "turns-1", "--reason", REASON);

  assert.equal(stop.code, 0, stop.stderr);
  assert.equal(queueEntry(world, "turns-1").state, "stopped");
  assert.equal(queueEntry(world, "turns-1").stop?.reason, REASON);
  assert.deepEqual(started(world), []);
});

test("a batch that never started can be stopped, a run then starts none of its jobs, and a finished one cannot", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);

  const stopped = cli(world, "stop", "--batch", "b1", "--reason", "queued again on another GPU");
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(cli(world, "run").code, 0);
  assert.equal(existsSync(join(world.store, "anvil", "shape")), false);

  assert.equal(cli(world, "resume", "--batch", "b1").code, 0);
  assert.equal(cli(world, "run").code, 0);
  assert.equal(existsSync(join(world.store, "anvil", "shape")), true);
  const settled = cli(world, "stop", "--batch", "b1", "--reason", "too late");
  assert.notEqual(settled.code, 0);
  assert.match(settled.stderr, /batch b1 is done: nothing to stop/);
});

for (const state of ["failed", "refused"])
  test(`a ${state} batch, which the next run would try again, can be stopped`, () => {
    const world = makeWorld();
    addBatch(world, batch(world, "b1", ["lantern"], [stage("train")]));
    const path = join(world.store, "_pipeline", "queue", "b1.json");
    const entry = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...entry, state, refusal: "rentals are off" }));

    const stop = cli(world, "stop", "--batch", "b1", "--reason", REASON);

    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).refusal, undefined);
    assert.equal(cli(world, "run").code, 0);
    assert.deepEqual(started(world), []);
  });

test("a batch on hold is released while a run works, and the next run draws it", async () => {
  const world = makeWorld();
  const release = queueTraining(world);
  addBatch(world, batch(world, "turns-2", ["anvil"], [stage("train")]));
  assert.equal(cli(world, "stop", "--batch", "turns-2", "--reason", REASON).code, 0);
  const runner = cliStart(world, "run");
  await until(() => started(world).length === 1, "the job to start");

  const released = cli(world, "resume", "--batch", "turns-2");
  writeFileSync(release, "");
  await runner.exited;

  assert.equal(released.code, 0, released.stderr);
  assert.deepEqual(started(world), ["lantern/train"]);
  const next = cliJson<RunReport>(world, "run");
  assert.equal(next.report.batches.find(({ name }) => name === "turns-2")?.state, "done");
  assert.deepEqual(started(world), ["lantern/train", "anvil/train"]);
});
