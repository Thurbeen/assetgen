import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { readProject } from "../src/project/index.ts";
import type { Batch } from "../src/runner/schema.ts";
import {
  bakeStage,
  bakeWorker,
  blenderStage,
  blenderWorker,
  rigParams,
  rigStage,
} from "../src/workers/blender/index.ts";
import { addBatch, CLI, makeWorld, stage, type World } from "../test/runner/support.ts";

const REPOSITORY = join(import.meta.dirname, "..", "..");
const FIXTURES = join(REPOSITORY, "workers", "blender", "fixtures");
const SOURCE_WORKER = join(import.meta.dirname, "fixture-source-worker.ts");
const EXAMPLE = readProject(join(REPOSITORY, "examples", "tabletop", "project.json"));
const RIG_RUN_TIMEOUT_MS = 600_000;
const SHARED_CLIPS = ["idle", "walk"];
const HUMANOID_BONES = 17;
const BAKED_MAP_SIDE = 32;

type StageRecord = {
  state: string;
  error?: string;
  metrics: Record<string, unknown>;
  checks?: { name: string; passed: boolean; value: number | null }[];
};
type Gltf = {
  skins?: { joints: number[] }[];
  animations?: { name: string; channels: { target: { node: number } }[] }[];
};

const source = {
  transport: { kind: "subprocess" as const, argv: [process.execPath, SOURCE_WORKER] },
  tool: { name: "source-fixture", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 } },
};

function rigBatch(asset: { id: string; kind: string }, script: string, rigAs = asset.id): Batch {
  return {
    version: 2,
    name: asset.id,
    project: "Tabletop",
    round: "r1",
    workers: { source, blender: blenderWorker() },
    stages: [
      stage("code", { worker: "source", params: { files: { "model.py": join(FIXTURES, script) } } }),
      blenderStage("model", { needs: ["code"], params: { script: "code/model.py" } }),
      rigStage(rigParams(EXAMPLE, { ...asset, id: rigAs }), { needs: ["model"] }),
    ],
    assets: [{ id: asset.id, kind: asset.kind, params: {} }],
  };
}

function bakedRiderBatch(asset: { id: string; kind: string }, script: string): Batch {
  return {
    version: 2,
    name: asset.id,
    project: "Tabletop",
    round: "r1",
    workers: { source, blender: blenderWorker(), bake: bakeWorker() },
    stages: [
      stage("code", { worker: "source", params: { files: { "model.py": join(FIXTURES, script) } } }),
      { ...blenderStage("model", { needs: ["code"], params: { script: "code/model.py" } }), stage: "retopo" },
      blenderStage("unwrap", { needs: ["retopo"] }),
      bakeStage({ high: "retopo/model.glb", low: "uvs/unwrapped.glb", size: BAKED_MAP_SIDE }),
      rigStage(rigParams(EXAMPLE, { ...asset, id: "beetle-rider" })),
    ],
    assets: [{ id: asset.id, kind: asset.kind, params: {} }],
  };
}

const stageOf = (world: World, asset: string, name: string): StageRecord => {
  const manifest = JSON.parse(readFileSync(join(world.store, asset, "manifest.json"), "utf8")) as {
    rounds: Record<string, { stages: Record<string, StageRecord> }>;
  };
  const record = manifest.rounds.r1?.stages[name];
  assert.ok(record, `${asset} has no ${name} stage in round r1`);
  return record;
};

function gltfOf(world: World, asset: string): Gltf {
  const glb = readFileSync(join(world.store, asset, "rig", "r1", "rigged.glb"));
  return JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8")) as Gltf;
}

let world: World;

before(
  () => {
    world = makeWorld();
    assert.equal(addBatch(world, rigBatch({ id: "scout", kind: "meeple" }, "humanoid_model.py")).code, 0);
    assert.equal(addBatch(world, rigBatch({ id: "beetle-rider", kind: "meeple" }, "rider_model.py")).code, 0);
    assert.equal(
      addBatch(world, bakedRiderBatch({ id: "packed-rider", kind: "meeple" }, "packed_rider_model.py")).code,
      0,
    );
    assert.equal(
      addBatch(world, rigBatch({ id: "thin-rider", kind: "meeple" }, "thin_rider_model.py", "beetle-rider")).code,
      0,
    );
    assert.equal(
      addBatch(world, rigBatch({ id: "saddled-rider", kind: "meeple" }, "saddled_rider_model.py", "beetle-rider")).code,
      0,
    );
    const done = spawnSync(process.execPath, [CLI, "run", "--all", "--json", "--store", world.store], {
      env: world.env,
      encoding: "utf8",
      timeout: RIG_RUN_TIMEOUT_MS,
    });
    assert.equal(done.signal, null, `the run did not end within ${RIG_RUN_TIMEOUT_MS} ms`);
  },
  { timeout: RIG_RUN_TIMEOUT_MS },
);

const noInvertedFace = (record: StageRecord) =>
  assert.deepEqual(
    record.checks?.map((check) => [check.name, check.passed, check.value]),
    [
      ["maxInvertedFaces", true, 0],
      ["maxUnweightedVertices", true, 0],
    ],
  );

test("a humanoid of the example project is rigged on the shared humanoid in its T pose and plays the shared clips with no inverted face", () => {
  const rig = stageOf(world, "scout", "rig");
  assert.equal(rig.state, "checked", JSON.stringify(rig.error ?? rig.checks));
  noInvertedFace(rig);
  assert.deepEqual([rig.metrics.body, rig.metrics.pose], ["humanoid", "T"]);
  const gltf = gltfOf(world, "scout");
  assert.equal(gltf.skins?.length, 1);
  assert.deepEqual(gltf.animations?.map((clip) => clip.name).sort(), SHARED_CLIPS);
});

test("a rider of the example project gets two skeletons: the rider plays the shared clips, the mount stays at rest", () => {
  const rig = stageOf(world, "beetle-rider", "rig");
  assert.equal(rig.state, "checked", JSON.stringify(rig.error ?? rig.checks));
  noInvertedFace(rig);
  assert.deepEqual([rig.metrics.body, rig.metrics.pose], ["rider", "T"]);
  assert.deepEqual(Object.keys(rig.metrics.skeletons as object).sort(), ["mount-rig", "rider-rig"]);
  const gltf = gltfOf(world, "beetle-rider");
  assert.equal(gltf.skins?.length, 2);
  assert.deepEqual(gltf.animations?.map((clip) => clip.name).sort(), SHARED_CLIPS);
  const riderJoints = new Set(gltf.skins?.find((skin) => skin.joints.length === HUMANOID_BONES)?.joints);
  const driven = gltf.animations?.flatMap((clip) => clip.channels.map((channel) => channel.target.node)) ?? [];
  assert.deepEqual(
    driven.filter((node) => !riderJoints.has(node)),
    [],
    "the clips drive only the rider's joints",
  );
});

test("a creature of the example project is refused by the rig stage, which names what it lacks", () => {
  assert.throws(
    () => rigParams(EXAMPLE, { id: "dung-beetle", kind: "beetle" }),
    /creature needs a skeleton of its own/,
  );
  assert.throws(() => rigParams(EXAMPLE, { id: "coin-token", kind: "token" }), /not animated/);
});

test("a rider with a part that is neither the rider nor the mount is refused, and names the part", () => {
  const rig = stageOf(world, "saddled-rider", "rig");
  assert.equal(rig.state, "failed");
  assert.match(rig.error ?? "", /saddle/);
});

test("a rider too thin at the hips folds triangles in walk, and maxInvertedFaces fails", () => {
  const rig = stageOf(world, "thin-rider", "rig");
  const inverted = rig.checks?.find((check) => check.name === "maxInvertedFaces");
  assert.equal(inverted?.passed, false, JSON.stringify(rig.checks));
});

test("a rider with two rider parts, baked before it is rigged, keeps its parts apart and gets two skeletons", () => {
  const rig = stageOf(world, "packed-rider", "rig");
  assert.equal(rig.state, "checked", rig.error ?? JSON.stringify(rig.checks));
  assert.equal(gltfOf(world, "packed-rider").skins?.length, 2);
});
