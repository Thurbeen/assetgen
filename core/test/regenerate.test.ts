import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Manifest } from "../src/documents.ts";
import { type Asked, planRegenerate, regenerateBatches } from "../src/regenerate.ts";
import { queueRerun, queueStageOnly } from "../src/runner/local.ts";
import { planBatch } from "../src/runner/plan.ts";
import { addToQueue, readQueue } from "../src/runner/queue.ts";
import type { Batch } from "../src/runner/schema.ts";
import { changed } from "../src/setting-changes.ts";
import { versionsOf } from "../src/versions.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";

const FILES = 420;
const hashOf = (index: number) => index.toString(16).padStart(64, "0");
const filesOf = (step: string, first: number) =>
  Object.fromEntries(Array.from({ length: FILES }, (_, index) => [`${step}/r1/${index}.png`, hashOf(first + index)]));

function seriesOfHundreds() {
  const world = makeWorld();
  const spec = batch(world, "b1", ["lantern"], [stage("sheets"), stage("series", { needs: ["sheets"] })]);
  assert.equal(addBatch(world, spec).code, 0);
  const { tool, image } = Object.values(spec.workers)[0] as (typeof spec.workers)[string];
  const record = (index: number, inputs: Record<string, string>, outputs: Record<string, string>) => ({
    state: "checked",
    job_key: hashOf(index),
    inputs,
    params: { seed: 1 },
    tool,
    image,
    outputs,
    metrics: {},
    provenance: { model_revision: null, tool_versions: {}, seed: 1, assetgen_commit: "unknown" },
  });
  const sheets = filesOf("sheets", 1000);
  const taken = Object.fromEntries(Object.entries(sheets).map(([path, sha256]) => [path.replace("/r1/", "/"), sha256]));
  const stages = { sheets: record(1, {}, sheets), series: record(2, taken, filesOf("series", 5000)) };
  const manifest = {
    version: 2,
    project: "Fixture",
    id: "lantern",
    kind: "prop",
    rounds: { r1: { created_at: "2026-01-01T00:00:00.000Z", stages } },
  };
  mkdirSync(join(world.store, "lantern"));
  writeFileSync(join(world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
  return world.store;
}

test("a step of hundreds of files is planned at once, and takes every new file under its old name", () => {
  const store = seriesOfHundreds();
  const started = performance.now();
  const plan = planRegenerate(store, "lantern", { sets: [], newSeed: true });
  const took = performance.now() - started;

  assert.deepEqual(
    plan.steps.map(({ step, does }) => [step, does]),
    [
      ["sheets", "runs"],
      ["series", "runs"],
    ],
  );
  assert.ok(took < 1500, `planning took ${Math.round(took)} ms`);
  const [made] = regenerateBatches(store, [plan], "flat");
  assert.deepEqual(made?.stages[1]?.needs, ["sheets"]);
  assert.equal(made?.assets[0]?.inputs, undefined);
});

const NEW_SEED = { sets: [], newSeed: true };
const drawn = (seed = 1) => ({ params: { seed, draws_from: ["seed"] } });
const twoSteps = (more: Partial<Batch["stages"][number]> = {}) => [
  stage("picture", { ...drawn(), ...more }),
  stage("shape", { ...drawn(4), needs: ["picture"] }),
];

function queue(world: World, name: string, stages: Batch["stages"], more: Partial<Batch["assets"][number]> = {}) {
  const spec = batch(world, name, [{ id: "lantern", kind: "prop", params: {}, ...more }], stages);
  assert.equal(addBatch(world, spec).code, 0);
}

function regenerate(world: World, asked: Partial<Asked> = {}, comment = "too dark") {
  const [made] = regenerateBatches(
    world.store,
    [planRegenerate(world.store, "lantern", { ...NEW_SEED, ...asked })],
    comment,
  );
  addToQueue(world.store, made, "the new version");
  return made?.name ?? "";
}

const run = (world: World, name: string) => cli(world, "run", "--batch", name);
const manifestOf = (world: World) => readManifestJson(world, "lantern") as unknown as Manifest;
const recordsOf = (world: World) =>
  versionsOf(manifestOf(world)).map(({ number, steps }) => [
    number,
    ...steps.map(({ stage, record, kept }) => `${stage} ${kept ? "kept" : record.state}`),
  ]);

function decide(world: World, round: string, decision: "approved" | "redo") {
  const outputs = manifestOf(world).rounds[round]?.stages.picture?.outputs ?? {};
  review(world, [{ asset: "lantern", round, stage: "picture", decision, outputs, comment: "wrong object" }]);
}

function made(stages = twoSteps()) {
  const world = makeWorld();
  queue(world, "b1", stages);
  assert.equal(run(world, "b1").code, 0);
  return world;
}

test("a gate that only the batch of the next step puts on a step holds the new version too", () => {
  const world = made(twoSteps().slice(0, 1));
  queue(world, "b2", twoSteps({ gate: "owner" }));
  decide(world, "r1", "approved");
  run(world, "b2");
  assert.deepEqual(recordsOf(world), [[1, "picture approved", "shape checked"]]);

  run(world, regenerate(world));

  assert.deepEqual(recordsOf(world)[1], [2, "picture checked"]);
});

test("a kept step that was sent to redo starts nothing, from whichever version", () => {
  const world = made();
  run(world, regenerate(world, { from: "shape" }));
  decide(world, "r1", "redo");

  for (const version of [1, 2])
    assert.throws(
      () => planRegenerate(world.store, "lantern", { ...NEW_SEED, version, from: "shape" }),
      /Picture of lantern is kept and it is redo/,
    );
});

test("a kept step sent to redo while the new version waits in the queue holds it", () => {
  const world = made();
  const name = regenerate(world, { from: "shape" });
  decide(world, "r1", "redo");

  const { stdout } = cli(world, "run", "--batch", name, "--json");

  assert.match(stdout, /picture in round r1 is redo/);
  assert.equal(recordsOf(world).length, 1);
});

test("a step of the new version that is run alone first is in the same version as the rest", () => {
  const world = made();
  const name = regenerate(world);
  run(world, queueStageOnly(world.store, { asset: "lantern", stage: "picture" }, undefined).queued.batch.name);
  run(world, name);

  assert.deepEqual(recordsOf(world), [
    [1, "picture checked", "shape checked"],
    [2, "picture checked", "shape checked"],
  ]);
});

test("a later rerun of one step does not repeat what was said of the version before", () => {
  const world = made();
  run(world, regenerate(world));
  const { queued } = queueRerun(world.store, { asset: "lantern", stage: "shape", params: { seed: 77 } }, undefined);
  assert.equal(queued.batch.regenerates, undefined);
  run(world, queued.batch.name);

  assert.deepEqual(
    versionsOf(manifestOf(world)).map(({ comment }) => comment),
    [undefined, "too dark", undefined],
  );
});

test("every text added to one setting is kept, in the order it was given", () => {
  const step = { label: "Picture", recorded: { prompt: "a lantern" }, asTyped: false };
  const edits = [
    { key: "prompt", to: { added: ", thin" } },
    { key: "prompt", to: { added: ", tall" } },
  ];
  assert.deepEqual(changed(step, edits, undefined).changes, [
    { key: "prompt", old: "a lantern", new: "a lantern, thin, tall", added: ", thin, tall" },
  ]);
  const replaced = [{ key: "prompt", to: { typed: "an anvil" } }, ...edits.slice(1)];
  assert.deepEqual(changed(step, replaced, undefined).changes, [
    { key: "prompt", old: "a lantern", new: "an anvil, tall" },
  ]);
});

test("a shape that needs a new seed picked says that the one texture of the asset already ran", () => {
  const seeds = { params: { ...drawn().params, files: ["seed-1.png", "seed-2.png"] } };
  const world = made([
    stage("cutout", seeds),
    stage("shape", { ...drawn(4), needs: ["cutout"] }),
    stage("texture", { ...drawn(2), needs: ["shape"] }),
  ]);

  const { steps } = planRegenerate(world.store, "lantern", NEW_SEED);

  assert.deepEqual(
    steps.map(({ step, does, reason }) => [step, does, reason?.split(",")[0]]),
    [
      ["cutout", "runs", undefined],
      ["shape", "cannot", "the texture of lantern already ran"],
      ["texture", "waits", "waits for Shape"],
    ],
  );
});

test("the pick of a shape try is not repeated, since it starts the one texture of the asset", () => {
  const world = made([stage("shape", drawn()), stage("winner", { ...drawn(4), needs: ["shape"] })]);

  const { steps } = planRegenerate(world.store, "lantern", NEW_SEED);

  assert.deepEqual(
    steps.map(({ step, does }) => [step, does]),
    [
      ["shape", "runs"],
      ["winner", "cannot"],
    ],
  );
});

test("the one texture of an asset with shape tries is not repeated, and one without tries is", () => {
  const [shape, winner, texture] = ["shape", "winner", "texture"].map((name, at) =>
    stage(name, { ...drawn(at + 1), needs: name === "shape" ? [] : ["shape"] }),
  ) as [Batch["stages"][number], Batch["stages"][number], Batch["stages"][number]];
  const last = (world: World) => planRegenerate(world.store, "lantern", { ...NEW_SEED, from: "texture" }).steps.at(-1);

  assert.throws(() => last(made([shape, winner, texture])), /Texture: .*one texture job/);
  assert.equal(last(made([shape, texture]))?.does, "runs");
});

test("a kept step whose batch put no gate on it gets none, and still starts nothing once sent to redo", () => {
  const world = made(twoSteps().slice(0, 1));
  const [file = "", sha256 = ""] = Object.entries(manifestOf(world).rounds.r1?.stages.picture?.outputs ?? {})[0] ?? [];
  const repair = stage("repair", drawn(2));
  queue(world, "b2", [repair], { inputs: { repair: { "broken.txt": { file, sha256 } } } });
  assert.equal(run(world, "b2").code, 0);
  const manifest = manifestOf(world);
  Object.assign(manifest.rounds.r1?.stages.picture ?? {}, { state: "produced" });
  writeFileSync(join(world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
  const plan = () => planRegenerate(world.store, "lantern", { ...NEW_SEED, from: "repair" });

  assert.equal(plan().part.spec.approved, undefined);
  decide(world, "r1", "redo");
  assert.throws(plan, /Picture of lantern is kept and it is redo/);
});

test("a new version keeps the time limit its asset had in the list", () => {
  const world = makeWorld();
  queue(world, "b1", [stage("picture", drawn())], { longest_seconds: 750 });
  assert.equal(run(world, "b1").code, 0);

  regenerate(world);

  const entry = readQueue(world.store).find(({ batch }) => batch.regenerates);
  assert.equal(entry?.batch.assets[0]?.longest_seconds, 750);
});

test("a step that takes thousands of files by the names they had is planned at once", () => {
  const files = Array.from({ length: 8000 }, (_, index) => `${index}.png`);
  const world = makeWorld();
  const names = Object.fromEntries(files.map((file) => [`old/${file}`, file]));
  const stages = [stage("sheets"), stage("series", { needs: ["sheets"], takes: { sheets: names } })];
  const spec = batch(world, "b1", ["lantern"], stages);
  assert.equal(addBatch(world, spec).code, 0);
  assert.equal(run(world, "b1").code, 0);
  const manifest = manifestOf(world);
  Object.assign(manifest.rounds.r1?.stages.sheets ?? {}, {
    outputs: Object.fromEntries(files.map((file, index) => [`sheets/r1/${file}`, hashOf(index)])),
  });
  const started = performance.now();
  const series = planBatch(world.store, spec, new Map([["lantern", manifest]]), new Map()).at(-1);
  const took = performance.now() - started;
  assert.equal(series?.kind === "runnable" && series.inputs.length, files.length);
  assert.ok(took < 1500, `planning took ${Math.round(took)} ms`);
});

const approveIt = (world: World, step: string) =>
  review(world, [
    {
      asset: "lantern",
      stage: step,
      decision: "approved",
      outputs: manifestOf(world).rounds.r1?.stages[step]?.outputs ?? {},
    },
  ]);

test("a kept cutout that nobody chose is refused, and starts nothing", () => {
  const world = makeWorld();
  queue(world, "b1", [
    stage("cutout", { gate: "owner", params: { files: ["front.cutout.png"] } }),
    stage("shape", { ...drawn(4), needs: ["cutout"] }),
  ]);
  run(world, "b1");
  approveIt(world, "cutout");
  run(world, "b1");
  writeFileSync(`${world.store}/_pipeline/reviews.json`, JSON.stringify({ version: 2, entries: [] }));

  assert.throws(() => regenerate(world, { from: "shape" }), /Cutout of lantern is kept and it is checked/);
});

test("a kept picture that waits is refused, and the 3D approval of its version settles it", () => {
  const world = makeWorld();
  queue(world, "b1", [
    stage("picture", { params: { files: ["picture.png"] } }),
    stage("game", { needs: ["picture"], params: { files: ["game.glb"], seed: 4, draws_from: ["seed"] } }),
  ]);
  run(world, "b1");
  const file = `${world.store}/_pipeline/queue/b1.json`;
  const entry = JSON.parse(readFileSync(file, "utf8"));
  entry.batch.stages[0].gate = "owner";
  writeFileSync(file, JSON.stringify(entry));
  assert.throws(() => regenerate(world, { from: "game" }), /Picture of lantern is kept and it is checked/);

  approveIt(world, "game");
  run(world, regenerate(world, { from: "game" }));

  assert.deepEqual(recordsOf(world), [
    [1, "picture checked", "game approved"],
    [2, "picture kept", "game checked"],
  ]);
});
