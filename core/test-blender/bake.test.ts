import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { decodePng, readPng } from "../src/mesh/image.ts";
import { loadModel } from "../src/mesh/model.ts";
import { coloursOnPalette, paletteOf } from "../src/mesh/palette.ts";
import type { Batch } from "../src/runner/schema.ts";
import { bakeStage, bakeWorker, blenderStage, blenderWorker } from "../src/workers/blender/index.ts";
import { addBatch, CLI, makeWorld, stage, type World } from "../test/runner/support.ts";

const FIXTURES = join(import.meta.dirname, "..", "..", "workers", "blender", "fixtures");
const SOURCE_WORKER = join(import.meta.dirname, "fixture-source-worker.ts");
const BAKE_RUN_TIMEOUT_MS = 600_000;
const MAP_SIDE = 64;
const NORTH_AND_SOUTH = ["#d01212", "#1030d0"];
const LEAST_SHARE_OF_EACH_COLOUR = 0.3;
const OUTWARD_BLUE = 200;
const ROUGHNESS_BYTE = Math.round(0.8 * 255);
const METALLIC_BYTE = Math.round(0.4 * 255);
const LEAST_NORMAL_COLOURS = 20;
const LEAST_SHARE_FACING_OUT = 0.9;

type StageRecord = {
  state: string;
  error?: string;
  outputs: Record<string, string>;
  metrics: Record<string, unknown>;
  checks?: { name: string; passed: boolean }[];
};

const source = {
  transport: { kind: "subprocess" as const, argv: [process.execPath, SOURCE_WORKER] },
  tool: { name: "source-fixture", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 } },
};

function orbBatch(
  name: string,
  asset: string,
  low: "retopo/model.glb" | "uvs/unwrapped.glb",
  high = "textured_orb_model.py",
): Batch {
  const model = (stageName: string, script: string) => ({
    ...blenderStage("model", { needs: ["code"], params: { script } }),
    stage: stageName,
  });
  return {
    version: 2,
    name,
    project: "Fixture",
    round: "r1",
    workers: { source, blender: blenderWorker(), bake: bakeWorker() },
    stages: [
      stage("code", {
        worker: "source",
        params: {
          files: {
            "high.py": join(FIXTURES, high),
            "textured.py": join(FIXTURES, "textured_orb_model.py"),
            "low.py": join(FIXTURES, "plain_orb_model.py"),
          },
        },
      }),
      model("texture", "code/high.py"),
      model("retopo", "code/low.py"),
      ...(low === "uvs/unwrapped.glb" ? [blenderStage("unwrap", { needs: ["retopo"] })] : []),
      bakeStage({
        high: "texture/model.glb",
        low,
        size: MAP_SIDE,
        texture_checks: { maxPaletteDistanceMean: 0.05 },
        palette: NORTH_AND_SOUTH,
      }),
    ],
    assets: [{ id: asset, kind: "prop", params: {} }],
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

let world: World;

before(
  () => {
    world = makeWorld();
    assert.equal(addBatch(world, orbBatch("unwrapped", "orb", "uvs/unwrapped.glb")).code, 0);
    assert.equal(addBatch(world, orbBatch("bare", "bare-orb", "retopo/model.glb")).code, 0);
    assert.equal(addBatch(world, orbBatch("stray", "stray-orb", "uvs/unwrapped.glb", "stray_orb_model.py")).code, 0);
    const done = spawnSync(process.execPath, [CLI, "run", "--all", "--json", "--store", world.store], {
      env: world.env,
      encoding: "utf8",
      timeout: BAKE_RUN_TIMEOUT_MS,
    });
    assert.equal(done.signal, null, `the run did not end within ${BAKE_RUN_TIMEOUT_MS} ms`);
  },
  { timeout: BAKE_RUN_TIMEOUT_MS },
);

test("a textured high orb bakes onto the unwrapped low orb: the maps land on its UVs and pass the texture checks", async () => {
  const bake = stageOf(world, "orb", "bake");
  assert.equal(bake.state, "checked", JSON.stringify(bake.checks ?? bake.error));
  assert.deepEqual(
    Object.keys(bake.outputs).sort(),
    ["baked.glb", "base_color.png", "metallic.png", "normal.png", "roughness.png"].map((file) => `bake/r1/${file}`),
  );
  assert.ok(bake.checks?.length);
  assert.deepEqual(
    bake.checks?.filter((check) => !check.passed),
    [],
  );
  const baked = await loadModel(join(world.store, "orb", "bake", "r1", "baked.glb"));
  assert.equal(baked.materials, 1);
  const [colour] = baked.baseColourImages;
  assert.ok(colour, "the baked model carries its base colour map");
  const image = decodePng(colour.bytes, "base colour");
  assert.deepEqual([image.width, image.height], [MAP_SIDE, MAP_SIDE]);
  const counts = coloursOnPalette(image, paletteOf(NORTH_AND_SOUTH), (alpha) => alpha > 0);
  const total = counts.reduce((sum, each) => sum + each.pixels, 0);
  for (const index of [0, 1]) {
    const pixels = counts.filter((each) => each.nearest.index === index).reduce((sum, each) => sum + each.pixels, 0);
    assert.ok(
      pixels / total >= LEAST_SHARE_OF_EACH_COLOUR,
      `${NORTH_AND_SOUTH[index]} covers ${pixels} of ${total} baked pixels`,
    );
  }
  const roughness = readPng(join(world.store, "orb", "bake", "r1", "roughness.png"));
  const roughValues = new Set<number>();
  for (let red = 0; red < roughness.rgba.length; red += 4) roughValues.add(roughness.rgba[red] ?? 0);
  assert.deepEqual([...roughValues], [ROUGHNESS_BYTE], "the high material's roughness of 0.8 fills the roughness map");
  const metallic = readPng(join(world.store, "orb", "bake", "r1", "metallic.png"));
  const metalValues = new Set<number>();
  for (let red = 0; red < metallic.rgba.length; red += 4) metalValues.add(metallic.rgba[red] ?? 0);
  assert.deepEqual([...metalValues], [METALLIC_BYTE], "the high material's metallic of 0.4 fills the metallic map");
  const normal = readPng(join(world.store, "orb", "bake", "r1", "normal.png"));
  let facingOut = 0;
  for (let blue = 2; blue < normal.rgba.length; blue += 4) if ((normal.rgba[blue] ?? 0) >= OUTWARD_BLUE) facingOut += 1;
  assert.ok(
    facingOut / (normal.width * normal.height) >= LEAST_SHARE_FACING_OUT,
    `${facingOut} of ${normal.width * normal.height} normal pixels face out from the low surface`,
  );
  const normalColours = new Set<string>();
  for (let at = 0; at < normal.rgba.length; at += 4) normalColours.add(normal.rgba.slice(at, at + 3).join());
  assert.ok(
    normalColours.size >= LEAST_NORMAL_COLOURS,
    `the normal map holds ${normalColours.size} colours, not a flat fill`,
  );
});

test("a low orb with no UV set fails the bake job and names the missing UVs", () => {
  const bake = stageOf(world, "bare-orb", "bake");
  assert.equal(bake.state, "failed");
  assert.match(bake.error ?? "", /no UV set/);
});

test("a bake whose rays never reach the high mesh fails its coverage check", () => {
  const bake = stageOf(world, "stray-orb", "bake");
  assert.equal(bake.state, "produced");
  assert.ok(
    bake.checks?.some((check) => check.name === "minBakedShare" && !check.passed),
    JSON.stringify(bake.checks),
  );
});
