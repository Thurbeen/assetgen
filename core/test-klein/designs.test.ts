import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type BatchATemplate, type Picked, pickDesign } from "../src/gate-1.ts";
import { readQueue } from "../src/runner/queue.ts";
import { recordReview } from "../src/runner/reviews.ts";
import { applyReviews, loadManifests, planBatch, readReviews } from "../src/runner/plan.ts";
import { previewBatch } from "../src/workers/klein/designs.ts";
import type { KleinAsset } from "../src/workers/klein/index.ts";
import { workflowReport } from "../src/workflow.ts";
import { readManifestJson, type World } from "../test/runner/support.ts";
import { SETTINGS_FILE } from "../src/rental/settings.ts";
import { PROFILE, queue, run, world as emptyWorld } from "./support.ts";

const hero: KleinAsset = {
  id: "hero",
  kind: "hero",
  prompt: "One hero, facing the viewer",
  seed: 7,
  width: 512,
  height: 640,
};

const BATCH_A: BatchATemplate = {
  name: "a1",
  project: "Fixture",
  rental: {
    image: "example/klein:1",
    gpu_type: "NVIDIA GeForce RTX 4090",
    port: 8188,
    startup_seconds: 60,
    seconds_per_job: 30,
  },
};

async function newWorld() {
  const made = await emptyWorld();
  mkdirSync(join(made.world.store, "_pipeline"), { recursive: true });
  writeFileSync(
    join(made.world.store, SETTINGS_FILE),
    JSON.stringify({ version: 2, rentals: { enabled: true, ceiling: 5 } }),
  );
  return made;
}

function queuedBy(picked: Picked) {
  assert.ok(picked.queued, "the pick queued batch A");
  return picked.queued;
}

const sha256OfFile = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const previewOf = (world: World) => {
  const record = readManifestJson(world, "hero").rounds.r1?.stages.preview;
  assert.ok(record, "the preview stage has a record");
  return record;
};

const gateOne = (world: World) =>
  workflowReport(world.store)
    .gates.find((gate) => gate.id === "gate-1")
    ?.waiting.map((position) => position.asset);

const queued = (world: World) => readQueue(world.store).map((entry) => entry.batch.name);

const pick = (world: World, design: number, profile = PROFILE) =>
  pickDesign(world.store, { asset: "hero", round: "r1", design, by: "owner", profile, batchA: BATCH_A });

async function previewed(designs?: number) {
  const { world, worker } = await newWorld();
  const profile = designs === undefined ? PROFILE : { ...PROFILE, designs };
  queue(
    world,
    previewBatch({ name: "previews", project: "Fixture", round: "r1", url: worker.url, profile, assets: [hero] }),
  );
  assert.deepEqual((await run(world)).failed, []);
  return world;
}

test("the preview stage draws the project's designs per asset, three by default, each its own seed, at the draft tier", async () => {
  const world = await previewed();
  const record = previewOf(world);
  assert.deepEqual(Object.keys(record.outputs), [
    "preview/r1/design-1.png",
    "preview/r1/design-2.png",
    "preview/r1/design-3.png",
  ]);
  assert.equal(new Set(Object.values(record.outputs)).size, 3, "three different pictures");
  assert.equal(record.params.variant, "default");
  assert.deepEqual(gateOne(world), ["hero"]);

  assert.equal(Object.keys(previewOf(await previewed(2)).outputs).length, 2);
});

test("a preview run asks for 1 to 4 designs in place of the project's number", async () => {
  const { world, worker } = await newWorld();
  queue(
    world,
    previewBatch({
      name: "previews",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      profile: PROFILE,
      designs: 2,
      assets: [hero],
    }),
  );
  assert.deepEqual((await run(world)).failed, []);
  assert.deepEqual(Object.keys(previewOf(world).outputs), ["preview/r1/design-1.png", "preview/r1/design-2.png"]);
  for (const designs of [0, 5, 1.5])
    assert.throws(
      () => previewBatch({ name: "p", project: "Fixture", round: "r1", profile: PROFILE, designs, assets: [hero] }),
      /a preview run draws 1 to 4 designs/,
    );
});

test("picking design 2 at gate 1 approves the preview and queues batch A with design 2's hash as the edit reference", async () => {
  const world = await previewed();
  const design = "preview/r1/design-2.png";

  const entry = queuedBy(pick(world, 2));

  const [asset] = entry.batch.assets;
  assert.deepEqual(asset?.inputs, {
    concept: { "preview/design-2.png": { file: design, sha256: sha256OfFile(join(world.store, "hero", design)) } },
  });
  assert.deepEqual(asset?.approved, [{ stage: "preview", round: "r1" }]);
  const concept = asset?.params.concept as { width: number; height: number; draws: { prompt: string }[] };
  assert.deepEqual([concept.width, concept.height], [768, 960], "batch A keeps the asset's canvas at the final tier");
  assert.match(concept.draws[0]?.prompt ?? "", /One hero, facing the viewer/);
  assert.deepEqual(queued(world), ["previews", "a1-hero"]);
  await run(world);
  assert.equal(previewOf(world).state, "approved");
  assert.deepEqual(gateOne(world), []);
});

test("the plain approval the dashboard sends for one stage is refused at gate 1, because it picks no design", async () => {
  const world = await previewed();
  assert.throws(
    () =>
      recordReview(world.store, {
        asset: "hero",
        round: "r1",
        stage: "preview",
        decision: "approved",
        comment: "",
        by: "owner",
      }),
    /picking one of its designs/,
  );
});

test("rejecting every design asks for new previews and queues nothing", async () => {
  const world = await previewed();
  recordReview(world.store, {
    asset: "hero",
    round: "r1",
    stage: "preview",
    decision: "redo",
    comment: "none of these",
    by: "owner",
  });
  assert.deepEqual(queued(world), ["previews"]);
});

test("changing a design after the pick voids gate 1, and batch A waits for a new pick", async () => {
  const world = await previewed();
  pick(world, 2);
  writeFileSync(join(world.store, "hero", "preview", "r1", "design-2.png"), "not the picked picture");

  await run(world);

  assert.equal(previewOf(world).state, "checked");
  assert.deepEqual(gateOne(world), ["hero"]);
  const entry = readQueue(world.store).find((queued) => queued.batch.name === "a1-hero");
  assert.ok(entry);
  const manifests = loadManifests(world.store, [entry]);
  const { decisions } = applyReviews(world.store, manifests, readReviews(world.store));
  const concept = planBatch(world.store, entry.batch, manifests, decisions).find((plan) => plan.stage === "concept");
  assert.equal(concept?.kind, "waiting");
  assert.match(
    concept?.kind === "waiting" ? concept.reason : "",
    /preview in round r1 is checked: this batch waits for its approval/,
  );
});

test("picking another design replaces the queued batch A, so one design per round goes on", async () => {
  const world = await previewed();
  pick(world, 1);

  const entry = queuedBy(pick(world, 3));

  assert.deepEqual(queued(world), ["previews", "a1-hero"]);
  assert.deepEqual(Object.keys(entry.batch.assets[0]?.inputs?.concept ?? {}), ["preview/design-3.png"]);
  assert.deepEqual(
    readQueue(world.store).find((e) => e.batch.name === "a1-hero")?.batch.assets[0]?.inputs?.concept,
    entry.batch.assets[0]?.inputs?.concept,
  );
});

test("a pick whose batch A cannot be built records nothing, so gate 1 still waits", async () => {
  const { world, worker } = await newWorld();
  const profile = { ...PROFILE, kinds: { ...PROFILE.kinds, badge: { body: "object" as const, views: [] } } };
  const badge = { id: "badge", kind: "badge", prompt: "One badge", seed: 3 };
  queue(
    world,
    previewBatch({ name: "previews", project: "Fixture", round: "r1", url: worker.url, profile, assets: [badge] }),
  );
  assert.deepEqual((await run(world)).failed, []);

  assert.throws(
    () => pickDesign(world.store, { asset: "badge", round: "r1", design: 1, by: "owner", profile, batchA: BATCH_A }),
    /no views/,
  );
  assert.deepEqual(
    workflowReport(world.store)
      .gates.find((gate) => gate.id === "gate-1")
      ?.waiting.map((w) => w.asset),
    ["badge"],
  );
  assert.deepEqual(queued(world), ["previews"]);
});

test("a design the preview did not draw cannot be picked", async () => {
  const world = await previewed();
  assert.throws(() => pick(world, 4), /hero has no design 4 in round r1/);
  assert.deepEqual(queued(world), ["previews"]);
});

test("a pick builds batch A from the brief of the round it picks in, not from a later preview of the asset", async () => {
  const { world, worker } = await newWorld();
  const rounds = [
    { round: "r1", prompt: "One hero in a short cape" },
    { round: "r2", prompt: "One hero in a long coat" },
  ];
  for (const { round, prompt } of rounds)
    queue(
      world,
      previewBatch({
        name: `previews-${round}`,
        project: "Fixture",
        round,
        url: worker.url,
        profile: PROFILE,
        assets: [{ ...hero, prompt }],
      }),
    );
  assert.deepEqual((await run(world)).failed, []);

  const entry = queuedBy(pick(world, 1));

  const concept = entry.batch.assets[0]?.params.concept as { draws: { prompt: string }[] };
  assert.match(concept.draws[0]?.prompt ?? "", /short cape/);
});

test("after none of the designs is kept, the redrawn designs can be picked in the redo's round", async () => {
  const world = await previewed();
  recordReview(world.store, {
    asset: "hero",
    round: "r1",
    stage: "preview",
    decision: "redo",
    comment: "none of these",
    by: "owner",
  });
  assert.deepEqual((await run(world)).failed, []);
  const redrawn = Object.keys(readManifestJson(world, "hero").rounds["r1-2"]?.stages.preview?.outputs ?? {});
  assert.ok(redrawn.includes("preview/r1-2/design-2.png"), JSON.stringify(redrawn));

  const entry = queuedBy(
    pickDesign(world.store, {
      asset: "hero",
      round: "r1-2",
      design: 2,
      by: "owner",
      profile: PROFILE,
      batchA: BATCH_A,
    }),
  );

  assert.deepEqual(
    Object.values(entry.batch.assets[0]?.inputs?.concept ?? {}).map((pin) => pin.file),
    ["preview/r1-2/design-2.png"],
  );
  assert.deepEqual(gateOne(world), []);
});

test("a pick takes the brief of the batch that names its round before a batch whose redo round it could be", async () => {
  const { world, worker } = await newWorld();
  for (const { name, round, prompt } of [
    { name: "previews-a", round: "r1-2", prompt: "One hero in a short cape" },
    { name: "previews-b", round: "r1", prompt: "One hero in a long coat" },
  ])
    queue(
      world,
      previewBatch({
        name,
        project: "Fixture",
        round,
        url: worker.url,
        profile: PROFILE,
        assets: [{ ...hero, prompt }],
      }),
    );
  assert.deepEqual((await run(world)).failed, []);

  const entry = queuedBy(
    pickDesign(world.store, {
      asset: "hero",
      round: "r1-2",
      design: 1,
      by: "owner",
      profile: PROFILE,
      batchA: BATCH_A,
    }),
  );

  const concept = entry.batch.assets[0]?.params.concept as { draws: { prompt: string }[] };
  assert.match(concept.draws[0]?.prompt ?? "", /short cape/);
});

test("previews draw on distilled klein 4B and batch A on base 4B, and a project sets either lane's model", async () => {
  const world = await previewed();
  const record = previewOf(world);
  assert.equal(record.params.model, "klein-4b");
  assert.equal(record.provenance.model_revision, "stand-in@1/klein-4b");
  const concept = queuedBy(pick(world, 2)).batch.assets[0]?.params.concept as { model?: string };
  assert.equal(concept.model, "klein-base-4b");

  const swapped = {
    ...PROFILE,
    workflow: { models: { previews: "klein-base-4b" as const, "batch-a": "klein-4b" as const } },
  };
  const preview = previewBatch({ name: "p", project: "Fixture", round: "r1", profile: swapped, assets: [hero] });
  assert.equal((preview.assets[0]?.params.preview as { model?: string } | undefined)?.model, "klein-base-4b");
  const repicked = queuedBy(pick(world, 1, swapped)).batch.assets[0]?.params.concept as { model?: string };
  assert.equal(repicked.model, "klein-4b");
});
