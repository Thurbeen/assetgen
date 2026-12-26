import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Manifest } from "../src/documents.ts";
import { queueRerun } from "../src/runner/local.ts";
import { type AssetVersion, versionsOf } from "../src/versions.ts";
import { scratchFolder, writePng } from "./mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";
import { pipelineSavedByAnEarlierRelease } from "./saved-pipeline.ts";

const manifestOf = (world: World, asset = "lantern") => readManifestJson(world, asset) as unknown as Manifest;
const versions = (world: World, asset?: string) => versionsOf(manifestOf(world, asset));
const shown = ({ number, from, comment, steps }: AssetVersion) => ({
  number,
  ...(from === undefined ? {} : { from }),
  ...(comment === undefined ? {} : { comment }),
  steps: steps.map((step) => `${step.stage} ${step.round}${step.kept ? ` kept from ${step.version}` : ""}`),
});

const picture = (level = 50) => ({
  copies: { "front.png": writePng(scratchFolder(), "front", 2, 2, () => [level, 100, 50, 255]) },
});
const twoSteps = () => [stage("picture", { params: picture() }), stage("shape", { needs: ["picture"] })];
const threeSteps = () => [...twoSteps(), stage("reduce", { needs: ["shape"] })];

function ran(stages = threeSteps()): World {
  const world = makeWorld();
  run(world, "b1", stages);
  return world;
}

function run(world: World, name: string, stages: ReturnType<typeof stage>[], round = "r1") {
  const added = addBatch(world, batch(world, name, ["lantern"], stages, { round }));
  assert.equal(added.code, 0, added.stderr);
  assert.equal(cli(world, "run").code, 0);
}

function rerun(world: World, stage: string, params: Record<string, unknown>) {
  const { queued } = queueRerun(world.store, { asset: "lantern", stage, params }, undefined);
  const { code } = cli(world, "run", "--batch", queued.batch.name);
  assert.equal(code, params.fail ? 1 : 0);
}

function askToRedo(world: World, stage: string, comment: string, round = "r1") {
  const outputs = readManifestJson(world, "lantern").rounds[round]?.stages[stage]?.outputs ?? {};
  review(world, [{ asset: "lantern", round, stage, decision: "redo", outputs, comment }]);
}

const FIRST = { number: 1, steps: ["picture r1", "shape r1", "reduce r1"] };

test("a picture and the shape made from it are one version, in the order they ran, whatever a saved pipeline says", () => {
  const world = ran(twoSteps());
  const expected = [{ number: 1, steps: ["picture r1", "shape r1"] }];
  assert.deepEqual(versions(world).map(shown), expected);
  const reversed = ["shape", "picture"].map((id) => ({ id, label: `${id} stage`, kind: "run" as const, steps: [id] }));
  pipelineSavedByAnEarlierRelease(world.store, reversed);
  assert.deepEqual(versions(world).map(shown), expected);
});

test("steps with no need between them are in the order they started, not in the order they are listed", () => {
  const world = ran([stage("picture"), stage("bake", { needs: ["picture"] }), stage("cutout", { needs: ["picture"] })]);
  const path = join(world.store, "lantern", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const { bake, cutout } = manifest.rounds.r1.stages;
  [bake.run.started_at, cutout.run.started_at] = [cutout.run.started_at, bake.run.started_at];
  assert.deepEqual(versionsOf(manifest).map(shown), [{ number: 1, steps: ["picture r1", "cutout r1", "bake r1"] }]);
});

test("a rerun of the first step starts a version that holds only what was run for it", () => {
  const world = ran();
  const before = manifestOf(world).rounds.r1;
  rerun(world, "picture", { ...picture(90), seed: 8 });
  assert.deepEqual(versions(world).map(shown), [FIRST, { number: 2, from: 1, steps: ["picture r1-2"] }]);
  assert.deepEqual(manifestOf(world).rounds.r1, before);
  assert.equal(manifestOf(world).rounds["r1-2"]?.version, 2);
});

test("a rerun of the last step keeps the earlier steps, as the records of the version it started from", () => {
  const world = ran();
  rerun(world, "reduce", { triangles: 6000 });
  const [first, second] = versions(world);
  assert.deepEqual(shown(second as AssetVersion), {
    number: 2,
    from: 1,
    steps: ["picture r1 kept from 1", "shape r1 kept from 1", "reduce r1-2"],
  });
  assert.equal(second?.steps[0]?.record, first?.steps[0]?.record);
});

test("a redo starts a version with its comment, and the steps after it join that version", () => {
  const world = ran();
  askToRedo(world, "picture", "the handle is too thick");
  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual(versions(world).map(shown), [
    FIRST,
    {
      number: 2,
      from: 1,
      comment: "the handle is too thick",
      steps: ["picture r1-2", "shape r1-2", "reduce r1-2"],
    },
  ]);
});

test("a rerun with other settings of a step asked to be redone carries the comment of that redo", () => {
  const world = ran([stage("picture", { params: picture() })]);
  askToRedo(world, "picture", "too dark");
  rerun(world, "picture", { seed: 9 });
  assert.deepEqual(versions(world).map(shown).at(-1), {
    number: 2,
    from: 1,
    comment: "too dark",
    steps: ["picture r1-2"],
  });
});

test("a step that runs for the first time after a redo joins the version of the picture it was made from", () => {
  const world = ran([stage("picture", { params: picture() })]);
  rerun(world, "picture", { ...picture(90), seed: 2 });
  run(world, "b2", [stage("picture", { params: { ...picture(90), seed: 3 } }), stage("shape", { needs: ["picture"] })]);
  assert.deepEqual(versions(world).map(shown), [
    { number: 1, steps: ["picture r1"] },
    { number: 2, from: 1, steps: ["picture r1-2"] },
    { number: 3, from: 2, steps: ["picture r1-3", "shape r1-3"] },
  ]);
});

test("a rerun of an earlier version's step does not land in the round of another version", () => {
  const world = ran(twoSteps());
  rerun(world, "picture", { ...picture(90), seed: 2 });
  rerun(world, "shape", { seed: 4 });
  assert.deepEqual(versions(world).map(shown), [
    { number: 1, steps: ["picture r1", "shape r1"] },
    { number: 2, from: 1, steps: ["picture r1-2"] },
    { number: 3, from: 1, steps: ["picture r1 kept from 1", "shape r1-3"] },
  ]);
});

test("one batch that runs two steps again makes one version", () => {
  const drawn = picture();
  const branches = (seed: number) => [
    stage("picture", { params: drawn }),
    stage("shape", { needs: ["picture"], params: { seed } }),
    stage("icon", { needs: ["picture"], params: { seed } }),
  ];
  const world = ran(branches(1));
  run(world, "b2", branches(2), "r2");
  assert.deepEqual(versions(world).map(shown).at(-1), {
    number: 2,
    from: 1,
    steps: ["picture r1 kept from 1", "shape r2", "icon r2"],
  });
});

test("a failed rerun is a version, and running it again with other settings stays in it", () => {
  const world = ran(twoSteps());
  rerun(world, "shape", { fail: "out of memory" });
  rerun(world, "shape", { seed: 5 });
  const found = versions(world);
  assert.equal(found.length, 2);
  assert.deepEqual(
    found.at(-1)?.steps.map(({ record }) => record.state),
    ["checked", "checked"],
  );
});

test("a redo asked after a failed rerun is a version of its own, with its comment", () => {
  const world = ran();
  rerun(world, "reduce", { fail: "out of memory" });
  askToRedo(world, "reduce", "handle too thick");
  cli(world, "run", "--batch", "b1");
  const newest = versions(world).at(-1);
  assert.deepEqual([newest?.number, newest?.from, newest?.comment], [3, 1, "handle too thick"]);
  assert.equal(manifestOf(world).rounds["r1-3"]?.redo_of, "r1");
});

test("a redo answered with other settings after a failed attempt stays in the version of that redo", () => {
  const drawn = stage("picture", { params: picture() });
  const shapeWith = (params: Record<string, unknown>) => [drawn, stage("shape", { needs: ["picture"], params })];
  const world = ran(shapeWith({}));
  askToRedo(world, "shape", "too thick");
  for (const [name, params] of [["b2", { fail: "x" }] as const, ["b3", { seed: 5 }] as const]) {
    addBatch(world, batch(world, name, ["lantern"], shapeWith(params)));
    cli(world, "run", "--batch", name);
  }
  assert.deepEqual(versions(world).map(shown).slice(1), [
    { number: 2, from: 1, comment: "too thick", steps: ["picture r1 kept from 1", "shape r1-2"] },
  ]);
});

test("a redo of the first step after a failed rerun keeps its comment when other settings answer it", () => {
  const world = ran([stage("picture")]);
  rerun(world, "picture", { fail: "x" });
  askToRedo(world, "picture", "too dark");
  addBatch(world, batch(world, "b3", ["lantern"], [stage("picture", { params: { seed: 5 } })]));
  cli(world, "run", "--batch", "b3");
  const newest = versions(world).at(-1);
  assert.deepEqual([newest?.number, newest?.from, newest?.comment], [3, 1, "too dark"]);
});

test("a redo made from a newer picture says it started from the version of that picture", () => {
  const world = ran(twoSteps());
  askToRedo(world, "shape", "too thick");
  const redrawn = stage("picture", { params: picture(90) });
  addBatch(world, batch(world, "b2", ["lantern"], [redrawn]));
  cli(world, "run", "--batch", "b2");
  addBatch(
    world,
    batch(world, "b3", ["lantern"], [redrawn, stage("shape", { needs: ["picture"], params: { seed: 5 } })]),
  );
  cli(world, "run", "--batch", "b3");
  assert.deepEqual(shown(versions(world).at(-1) as AssetVersion), {
    number: 3,
    from: 2,
    comment: "too thick",
    steps: ["picture r1-2 kept from 2", "shape r1-3"],
  });
});

test("an answer that did not pass its checks leaves the redo open for the next one", () => {
  const drawn = stage("picture", { params: picture() });
  const shapeWith = (params: Record<string, unknown>) => [drawn, stage("shape", { needs: ["picture"], params })];
  const world = ran(shapeWith({}));
  askToRedo(world, "shape", "too thick");
  cli(world, "run");
  const path = join(world.store, "lantern", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const failedCheck = { name: "holes", passed: false, value: 3, limit: 0, message: "3 holes" };
  Object.assign(manifest.rounds["r1-2"].stages.shape, { state: "produced", checks: [failedCheck] });
  writeFileSync(path, JSON.stringify(manifest));
  addBatch(world, batch(world, "b3", ["lantern"], shapeWith({ seed: 5 })));
  cli(world, "run", "--batch", "b3");
  const newest = versions(world).at(-1);
  assert.deepEqual([newest?.number, newest?.from, newest?.comment], [3, 1, "too thick"]);
});

test("a store written before versions gets them by the same rule, also when a step after a redo went into the first round", () => {
  const world = ran(twoSteps());
  askToRedo(world, "picture", "too dark");
  assert.equal(cli(world, "run").code, 0);
  const manifest = JSON.parse(JSON.stringify(manifestOf(world)));
  for (const round of Object.values(manifest.rounds) as {
    version?: number;
    stages: Record<string, { run?: object }>;
  }[]) {
    delete round.version;
    for (const record of Object.values(round.stages)) delete record.run;
  }
  const { r1 } = manifest.rounds;
  r1.created_at = "2026-12-01T10:00:00.000Z";
  manifest.rounds["r1-2"].created_at = "2026-12-02T10:00:00.000Z";
  assert.deepEqual(versionsOf(manifest).map(shown), [
    { number: 1, steps: ["picture r1", "shape r1"] },
    { number: 2, from: 1, comment: "too dark", steps: ["picture r1-2", "shape r1-2"] },
  ]);
  r1.stages.shape = manifest.rounds["r1-2"].stages.shape;
  delete manifest.rounds["r1-2"].stages.shape;
  assert.deepEqual(versionsOf(manifest).map(shown), [
    { number: 1, steps: ["picture r1"] },
    { number: 2, from: 1, comment: "too dark", steps: ["picture r1-2", "shape r1"] },
  ]);
});

test("the totals of a version count its own steps, and how many recorded no cost or time", () => {
  const world = ran(twoSteps());
  rerun(world, "shape", { seed: 4 });
  const manifest = manifestOf(world);
  const [first, second] = [manifest.rounds.r1, manifest.rounds["r1-2"]];
  assert.ok(first?.stages.picture?.run && first.stages.shape && second?.stages.shape?.run);
  Object.assign(first.stages.picture.run, { seconds: 60, cost: { usd: 0.25 } });
  delete first.stages.shape.run;
  Object.assign(second.stages.shape.run, { seconds: 30, cost: { usd: 0.5 } });
  assert.deepEqual(
    versionsOf(manifest).map(({ totals }) => totals),
    [
      { steps: 2, seconds: 60, cost: 0.25, without_seconds: 1, without_cost: 1 },
      { steps: 1, seconds: 30, cost: 0.5, without_seconds: 0, without_cost: 0 },
    ],
  );
});

test("a round holds its version in the manifest, and reading an older one writes nothing", () => {
  const world = ran();
  assert.equal(manifestOf(world).rounds.r1?.version, 1);
  const path = join(world.store, "lantern", "manifest.json");
  const older = readFileSync(path, "utf8").replace(/\n\s*"version": 1,/, "");
  writeFileSync(path, older);
  versions(world);
  assert.equal(readFileSync(path, "utf8"), older);
});

test("a step made from hundreds of files is placed at once", () => {
  const hashOf = (index: number) => index.toString(16).padStart(64, "0");
  const files = (folder: string, first: number) =>
    Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`${folder}/r1/${index}.png`, hashOf(first + index)]));
  const record = (inputs: Record<string, string>, outputs: Record<string, string>) => ({
    state: "checked",
    job_key: hashOf(0),
    inputs,
    params: {},
    tool: { name: "fake", version: "1.0.0" },
    image: null,
    outputs,
    metrics: {},
    provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "unknown" },
  });
  const sheets = files("sheets", 1);
  const manifest = {
    version: 2,
    project: "props",
    id: "lantern",
    kind: "prop",
    rounds: {
      r1: {
        created_at: "2026-01-01T00:00:00.000Z",
        stages: { sheets: record({}, sheets), series: record(sheets, files("series", 1000)) },
      },
    },
  } as unknown as Manifest;
  const started = performance.now();
  const [only, ...others] = versionsOf(manifest);
  assert.deepEqual(others, []);
  assert.deepEqual(
    only?.steps.map(({ stage }) => stage),
    ["sheets", "series"],
  );
  assert.ok(performance.now() - started < 1000, `placing took ${Math.round(performance.now() - started)} ms`);
});
