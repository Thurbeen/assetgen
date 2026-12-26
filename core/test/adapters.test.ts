import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { adapterReport } from "../src/adapters.ts";
import { readQueue } from "../src/runner/queue.ts";
import { recordReview } from "../src/runner/reviews.ts";
import { readReviews } from "../src/runner/review-log.ts";
import { workflowReport } from "../src/workflow.ts";
import {
  addBatch,
  batch,
  cli,
  fakeWorker,
  makeWorld,
  readManifestJson,
  stage,
  tempDir,
  type World,
} from "./runner/support.ts";

const ADAPTER_INPUT = "adapter/turn.safetensors";

function trainerMetrics(verdict: "keep" | "drop") {
  return {
    verdict: `${verdict}: near-copy views 3 -> ${verdict === "keep" ? 1 : 3}`,
    evaluation: { near_copy_views: { baseline: 3, candidate: verdict === "keep" ? 1 : 3 } },
    settings: { seed: 5 },
    dataset: { files: [{ path: "pairs/crate-left.png", sha256: "a".repeat(64), held_out: true }] },
  };
}

function roundTemplate(world: World, verdict: "keep" | "drop", gate: "checks" | "owner" = "checks") {
  return {
    version: 2,
    name: "adapters-turn",
    project: "Fixture",
    workers: { fake: fakeWorker(world) },
    stages: [
      stage("turn-lora", { gate, params: { files: ["adapter.safetensors"], metrics: trainerMetrics(verdict) } }),
    ],
  };
}

function initLoop(
  world: World,
  every: number,
  verdict: "keep" | "drop",
  gate: "checks" | "owner" = "checks",
  loop = "turn",
) {
  const file = join(tempDir("template"), "turn.json");
  writeFileSync(file, JSON.stringify(roundTemplate(world, verdict, gate)));
  const done = cli(world, "adapters", "init", loop, file, "--every", String(every));
  assert.equal(done.code, 0, done.stderr);
}

function trainNextRoundsTo(world: World, verdict: "keep" | "drop") {
  const path = join(world.store, "_pipeline", "adapters.json");
  const registry = JSON.parse(readFileSync(path, "utf8"));
  registry.loops.turn.template = roundTemplate(world, verdict);
  writeFileSync(path, JSON.stringify(registry));
}

function drawnConcepts(world: World, count: number) {
  const ids = Array.from({ length: count }, (_, index) => `prop-${index + 1}`);
  const added = addBatch(world, batch(world, "draws", ids, [stage("concept", { gate: "owner" })]));
  assert.equal(added.code, 0, added.stderr);
  const ran = cli(world, "run");
  assert.equal(ran.code, 0, ran.stderr);
  return ids;
}

const approve = (world: World, asset: string) =>
  recordReview(world.store, { asset, round: "r1", stage: "concept", decision: "approved", comment: "", by: "owner" });

const roundBatches = (world: World) =>
  readQueue(world.store)
    .map((entry) => entry.batch.name)
    .filter((name) => name.startsWith("adapters-"));

type ViewRecord = { job_key: string; inputs: Record<string, string> };

function viewRecords(world: World, asset: string): ViewRecord[] {
  const manifest = readManifestJson(world, asset) as unknown as {
    rounds: Record<string, { stages: Record<string, ViewRecord> }>;
  };
  return Object.values(manifest.rounds).flatMap((round) => (round.stages.views ? [round.stages.views] : []));
}

function drawViews(world: World, asset: string): ViewRecord[] {
  const added = addBatch(
    world,
    batch(world, `views-${asset}`, [asset], [stage("views", { params: { adapter: "turn" } })]),
  );
  assert.equal(added.code, 0, added.stderr);
  assert.equal(cli(world, "run").code, 0);
  return viewRecords(world, asset);
}

const settled = (world: World) =>
  (
    JSON.parse(readFileSync(join(world.store, "_pipeline", "adapters.json"), "utf8")) as {
      loops: { turn: { rounds: { state?: string; sha256?: string }[] } };
    }
  ).loops.turn.rounds.map((round) => [round.state, round.sha256]);

describe("adapter loop", () => {
  test("two loops made from the same template each queue and train their own rounds", () => {
    const world = makeWorld();
    initLoop(world, 1, "keep");
    initLoop(world, 1, "keep", "checks", "style");
    const ids = drawnConcepts(world, 1);
    approve(world, ids[0] as string);
    assert.deepEqual(roundBatches(world).sort(), ["adapters-style-1", "adapters-turn-1"]);
    assert.equal(cli(world, "run").code, 0);
    assert.deepEqual(
      adapterReport(world.store).map((loop) => [loop.loop, loop.kept?.round]),
      [
        ["turn", 1],
        ["style", 1],
      ],
    );
  });

  test("a round whose training waits at its gate is not settled and keeps no adapter until the gate passes", () => {
    const world = makeWorld();
    initLoop(world, 1, "keep", "owner");
    const ids = drawnConcepts(world, 1);
    approve(world, ids[0] as string);
    assert.equal(cli(world, "run").code, 0);
    let [loop] = adapterReport(world.store);
    assert.equal(loop?.rounds[0]?.state, "training");
    assert.equal(loop?.kept, null);
    assert.deepEqual(settled(world), [[undefined, undefined]]);
    recordReview(world.store, {
      asset: "turn-1",
      round: "r1",
      stage: "turn-lora",
      decision: "approved",
      comment: "",
      by: "owner",
    });
    assert.equal(cli(world, "run").code, 0);
    [loop] = adapterReport(world.store);
    assert.equal(loop?.rounds[0]?.state, "keep");
    assert.equal(loop?.kept?.round, 1);
  });

  test("a stage redone and approved stays done when its approval keeps a new adapter", () => {
    const world = makeWorld();
    initLoop(world, 1, "keep");
    const views = addBatch(
      world,
      batch(world, "views-hero", ["hero"], [stage("views", { gate: "owner", params: { adapter: "turn" } })]),
    );
    assert.equal(views.code, 0, views.stderr);
    assert.equal(cli(world, "run").code, 0);
    recordReview(world.store, {
      asset: "hero",
      round: "r1",
      stage: "views",
      decision: "redo",
      comment: "again",
      by: "owner",
    });
    assert.equal(cli(world, "run").code, 0);
    const before = viewRecords(world, "hero");
    assert.equal(before.length, 2);
    recordReview(world.store, {
      asset: "hero",
      round: "r1-2",
      stage: "views",
      decision: "approved",
      comment: "",
      by: "owner",
    });
    assert.equal(cli(world, "run").code, 0);
    assert.equal(adapterReport(world.store)[0]?.kept?.round, 1);
    assert.equal(viewRecords(world, "hero").length, 2, "the approved redo is not drawn again");
  });

  test("a round whose batch is already in the queue does not fail the approval that queues it", () => {
    const world = makeWorld();
    const ids = drawnConcepts(world, 1);
    const taken = addBatch(world, batch(world, "adapters-turn-1", ["other"], [stage("train")]));
    assert.equal(taken.code, 0, taken.stderr);
    initLoop(world, 1, "keep");
    approve(world, ids[0] as string);
    assert.deepEqual(
      adapterReport(world.store)[0]?.rounds.map((round) => round.batch),
      ["adapters-turn-1"],
    );
  });

  test("the 50th new approval queues a training round, the 49th does not", () => {
    const world = makeWorld();
    initLoop(world, 50, "keep");
    const ids = drawnConcepts(world, 51);
    for (const asset of ids.slice(0, 49)) approve(world, asset);
    assert.deepEqual(roundBatches(world), []);
    approve(world, ids[49] as string);
    assert.deepEqual(roundBatches(world), ["adapters-turn-1"]);
    approve(world, ids[50] as string);
    assert.deepEqual(roundBatches(world), ["adapters-turn-1"]);
    const [loop] = adapterReport(world.store);
    assert.equal(loop?.new_approvals, 1);
  });

  test("an adapter is kept only on a win, a loser is never loaded, image jobs key on the kept hash", () => {
    const world = makeWorld();
    initLoop(world, 1, "drop");
    const ids = drawnConcepts(world, 3);

    approve(world, ids[0] as string);
    assert.equal(cli(world, "run").code, 0);
    let [loop] = adapterReport(world.store);
    const lost = loop?.rounds[0];
    assert.equal(lost?.state, "drop");
    assert.match(lost?.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(lost?.seed, 5);
    assert.deepEqual(lost?.held_out, ["pairs/crate-left.png"]);
    assert.equal(loop?.kept, null);
    const before = drawViews(world, "hero");
    assert.deepEqual(
      before.map((record) => Object.keys(record.inputs)),
      [[]],
    );

    trainNextRoundsTo(world, "keep");
    approve(world, ids[1] as string);
    assert.equal(cli(world, "run").code, 0);
    [loop] = adapterReport(world.store);
    const won = loop?.rounds[1];
    assert.equal(won?.state, "keep");
    assert.equal(loop?.kept?.sha256, won?.sha256);
    assert.deepEqual(viewRecords(world, "hero"), before, "a kept adapter does not reopen a stage that already ran");
    assert.deepEqual(
      drawViews(world, "scout").map((record) => record.inputs[ADAPTER_INPUT]),
      [won?.sha256],
    );

    trainNextRoundsTo(world, "drop");
    approve(world, ids[2] as string);
    assert.equal(cli(world, "run").code, 0);
    [loop] = adapterReport(world.store);
    assert.equal(loop?.rounds[2]?.state, "drop");
    assert.equal(loop?.kept?.sha256, won?.sha256);
    assert.deepEqual(settled(world), [
      ["drop", lost?.sha256],
      ["keep", won?.sha256],
      ["drop", loop?.rounds[2]?.sha256],
    ]);
    drawViews(world, "ranger");
    const loaded = ["hero", "scout", "ranger"].flatMap((asset) =>
      viewRecords(world, asset).flatMap((record) => Object.values(record.inputs)),
    );
    assert.deepEqual(loaded, [won?.sha256, won?.sha256]);

    const lane = workflowReport(world.store).lanes.find((candidate) => candidate.id === "adapters");
    assert.deepEqual(
      lane?.adapters.map((shown) => ({ loop: shown.loop, states: shown.rounds.map((round) => round.state) })),
      [{ loop: "turn", states: ["drop", "keep", "drop"] }],
    );
  });
});

test("an approval answers as stored when the adapter rounds cannot be read, with the reason", () => {
  const world = makeWorld();
  drawnConcepts(world, 1);
  writeFileSync(join(world.store, "_pipeline", "adapters.json"), "not a document");
  assert.match(approve(world, "prop-1").rounds_not_queued ?? "", /adapters\.json/);
  assert.deepEqual(
    readReviews(world.store).map(({ asset }) => asset),
    ["prop-1"],
  );
});
