import assert from "node:assert/strict";
import { test } from "node:test";
import { stepsReport } from "../../src/steps.ts";
import { rentalWorld, rentedWorker, writeSettings } from "../rental/support.ts";
import { addBatch, batch, cli, fakeWorker, makeWorld, readManifestJson, review, stage, started } from "./support.ts";

const twoStages = [stage("concept"), stage("views", { needs: ["concept"] })];

const positions = (store: string) =>
  stepsReport(store)
    .assets.flatMap((asset) =>
      asset.runs.flatMap((run) =>
        run.steps.flatMap((step) =>
          step.ahead === undefined ? [] : [{ at: `${asset.id}/${step.stage}`, ahead: step.ahead }],
        ),
      ),
    )
    .sort((a, b) => a.ahead - b.ahead);

test("each queued step counts the jobs ahead of it in the order the runner then runs them", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "a-first", ["anvil", "zebra"], [stage("concept")]));
  cli(world, "run");
  const outputs = readManifestJson(world, "zebra").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "zebra", stage: "concept", decision: "redo", outputs, comment: "too dark" }]);
  addBatch(world, batch(world, "b-second", ["newcomer", "anvil"], twoStages));
  const before = started(world).length;

  const queued = positions(world.store);
  assert.deepEqual(queued, [
    { at: "zebra/concept", ahead: 0 },
    { at: "anvil/views", ahead: 1 },
    { at: "newcomer/concept", ahead: 2 },
  ]);

  cli(world, "run");
  assert.deepEqual(
    started(world).slice(before, before + queued.length),
    queued.map(({ at }) => at),
  );
});

test("a step that is not ready to run has no place in the queue", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "a-first", ["anvil"], twoStages));
  const views = stepsReport(world.store).assets[0]?.runs[0]?.steps.find((step) => step.stage === "views");
  assert.equal(views?.ahead, undefined);
});

test("a local stage carries how many jobs its worker runs at once", () => {
  const world = makeWorld();
  const together = { ...fakeWorker(world), transport: { kind: "http" as const, url: "http://127.0.0.1:9", batch: 3 } };
  addBatch(
    world,
    batch(world, "a-first", ["anvil"], [stage("concept"), stage("views", { worker: "together", needs: ["concept"] })], {
      workers: { fake: fakeWorker(world), together },
    }),
  );
  const steps = stepsReport(world.store).assets[0]?.runs[0]?.steps ?? [];
  assert.deepEqual(
    steps.filter((step) => step.kind === "stage").map((step) => [step.stage, step.slots]),
    [
      ["concept", 1],
      ["views", 3],
    ],
  );
});

test("a failed job, which the runner does not retry in the same run, is not counted ahead", () => {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "a-first", [{ id: "jar", kind: "prop", params: { concept: { fail: "broken" } } }], [stage("concept")]),
  );
  cli(world, "run");
  addBatch(world, batch(world, "b-second", ["newcomer"], [stage("concept")]));
  assert.deepEqual(positions(world.store), [{ at: "newcomer/concept", ahead: 0 }]);
});

test("jobs a worker takes together share their place, and the jobs after them count the whole group", () => {
  const world = makeWorld();
  const together = { ...fakeWorker(world), transport: { kind: "http" as const, url: "http://127.0.0.1:9", batch: 3 } };
  addBatch(world, batch(world, "a-first", ["yak"], [stage("concept")]));
  addBatch(
    world,
    batch(world, "b-second", ["anvil", "bucket"], [stage("concept", { worker: "together" })], {
      workers: { together },
    }),
  );
  assert.deepEqual(positions(world.store), [
    { at: "yak/concept", ahead: 0 },
    { at: "anvil/concept", ahead: 1 },
    { at: "bucket/concept", ahead: 1 },
  ]);
});

test("a rented job goes alone, as the runner sends it, and local jobs of the same worker group after it", () => {
  const world = rentalWorld();
  writeSettings(world, { enabled: true, ceiling: 100, baseUrl: "http://127.0.0.1:9" });
  const worker = rentedWorker();
  const gpu = { ...worker, transport: { kind: "http" as const, url: "http://127.0.0.1:9", batch: 3 } };
  addBatch(
    world,
    batch(
      world,
      "a-first",
      ["anvil", "bucket"],
      [stage("shape", { worker: "gpu", placement: "rented" }), stage("preview", { worker: "gpu" })],
      {
        workers: { gpu },
      },
    ),
  );
  assert.deepEqual(positions(world.store), [
    { at: "anvil/shape", ahead: 0 },
    { at: "anvil/preview", ahead: 1 },
    { at: "bucket/preview", ahead: 1 },
    { at: "bucket/shape", ahead: 3 },
  ]);
});
