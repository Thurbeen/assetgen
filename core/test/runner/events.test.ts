import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BOARD, fleetPublisher } from "../../src/runner/events.ts";
import { addToQueue } from "../../src/runner/queue.ts";
import { runQueue } from "../../src/runner/runner.ts";
import { batch, capture, cli, addBatch, idleGpu, makeWorld, stage, type World } from "./support.ts";

const run = (world: World, publish: ReturnType<typeof capture>["publish"]) =>
  runQueue({
    store: world.store,
    publish,
    gpu: idleGpu,
    gpuLock: world.env.THURCAST_GPU_LOCK ?? "",
    commit: "testcommit",
  });

test("a batch publishes exactly its sequence of events", async () => {
  const world = makeWorld();
  const assets = ["anvil", { id: "barrel", kind: "prop", params: { concept: { fail: "no" } } }];
  addToQueue(world.store, batch(world, "b1", assets, [stage("concept"), stage("views", { needs: ["concept"] })]));
  const { events, publish } = capture();

  const report = await run(world, publish);

  assert.equal(report.ok, false);
  assert.deepEqual(
    events.map((e) => `${e.type} ${e.subject}`),
    [
      "thurcast.batch.started b1",
      "thurcast.stage.running anvil/concept",
      "thurcast.stage.produced anvil/concept",
      "thurcast.stage.checked anvil/concept",
      "thurcast.stage.running anvil/views",
      "thurcast.stage.produced anvil/views",
      "thurcast.stage.checked anvil/views",
      "thurcast.stage.running barrel/concept",
      "thurcast.stage.failed barrel/concept",
      "thurcast.batch.finished b1",
    ],
  );
  assert.ok(events.every((e) => e.correlation === "b1"));
  assert.equal(new Set(events.map((e) => e.key)).size, events.length);
  const failed = events.find((e) => e.type === "thurcast.stage.failed");
  assert.deepEqual(
    { ...failed?.data, job_key: "" },
    { batch: "b1", asset: "barrel", stage: "concept", round: "r1", job_key: "", state: "failed", error: "no" },
  );
  assert.deepEqual(events.at(-1)?.data, { batch: "b1", state: "failed", ran: 2, failed: 1, waiting: 1 });

  const again = capture();
  await run(world, again.publish);
  assert.deepEqual(
    again.events.map((e) => `${e.type} ${e.subject}`),
    [
      "thurcast.batch.resumed b1",
      "thurcast.stage.running barrel/concept",
      "thurcast.stage.failed barrel/concept",
      "thurcast.batch.finished b1",
    ],
  );
});

test("a finished batch publishes nothing when it is run again", async () => {
  const world = makeWorld();
  addToQueue(world.store, batch(world, "b1", ["anvil"], [stage("concept")]));
  await run(world, capture().publish);
  const again = capture();
  await run(world, again.publish);
  assert.deepEqual(again.events, []);
});

test("the Fleet publisher runs fleet event publish on the board", async () => {
  const world = makeWorld();
  const publish = fleetPublisher({ PATH: world.env.PATH ?? "" });
  assert.ok(publish);
  await publish({
    type: "thurcast.stage.produced",
    subject: "anvil/concept",
    key: "b1/abc/produced",
    correlation: "b1",
    data: { batch: "b1", asset: "anvil" },
  });
  const argv = readFileSync(world.fleetLog, "utf8").trim().split("\t");
  assert.deepEqual(argv, [
    "event",
    "publish",
    "--board",
    BOARD,
    "--type",
    "thurcast.stage.produced",
    "--subject",
    "anvil/concept",
    "--key",
    "b1/abc/produced",
    "--correlation",
    "b1",
    "--data",
    '{"batch":"b1","asset":"anvil"}',
  ]);
});

test("the command line publishes through fleet when it is installed", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  assert.equal(cli(world, "run").code, 0);
  const types = readFileSync(world.fleetLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[5]);
  assert.deepEqual(types, [
    "thurcast.batch.started",
    "thurcast.stage.running",
    "thurcast.stage.produced",
    "thurcast.stage.checked",
    "thurcast.batch.finished",
  ]);
});

test("events are skipped when fleet is not installed, and the batch still runs", () => {
  const world = makeWorld({ fleet: false });
  assert.equal(fleetPublisher({ PATH: world.env.PATH ?? "" }), undefined);
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  const run = cli(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /fleet is not installed: events are not published/);
});
