import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { inflateSync } from "node:zlib";
import type { RunReport } from "../src/runner/runner.ts";
import type { Batch } from "../src/runner/schema.ts";
import { spawnSync } from "node:child_process";
import { BLENDER_VERSION, blenderStage, blenderWorker, findBlender } from "../src/workers/blender/index.ts";
import { addBatch, CLI, cli, makeWorld, stage, type World } from "../test/runner/support.ts";

const FIXTURES = join(import.meta.dirname, "..", "..", "workers", "blender", "fixtures");
const SOURCE_WORKER = join(import.meta.dirname, "fixture-source-worker.ts");
const WALKER = ["walker_model.py", "walker_parts.py"];
const RENDER_SIZE = 96;
const CLEARLY_OFF_CENTRE_PIXELS = 0.25;
const TURNTABLE_FRAMES = 3;
const VIEWS = ["front", "back", "left", "right"];
const BLENDER_RUN_TIMEOUT_MS = 600_000;

type Counts = { triangles: number; parts: number; materials: number; bones: number; clips: number };
type StageRecord = {
  state: string;
  error?: string;
  outputs: Record<string, string>;
  metrics: Record<string, unknown>;
  provenance: { tool_versions: Record<string, string> };
  tool: { name: string; version: string };
};
type Gltf = {
  meshes: { primitives: { attributes: Record<string, number> }[] }[];
  skins?: unknown[];
  animations?: unknown[];
};

const source = {
  transport: { kind: "subprocess" as const, argv: [process.execPath, SOURCE_WORKER] },
  tool: { name: "source-fixture", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 } },
};

const installedBlenderVersion = (blender: string) =>
  /^Blender (\S+)/m.exec(spawnSync(blender, ["--version"], { encoding: "utf8" }).stdout ?? "")?.[1];

function batch(
  name: string,
  asset: string,
  scripts: string | string[],
  stages: Batch["stages"],
  worker = blenderWorker(),
): Batch {
  const [script = "", ...imported] = [scripts].flat();
  const files = Object.fromEntries([
    ["model.py", join(FIXTURES, script)],
    ...imported.map((file) => [file, join(FIXTURES, file)]),
  ]);
  return {
    version: 2,
    name,
    project: "Fixture",
    round: "r1",
    workers: { source, blender: worker },
    stages: [stage("code", { worker: "source", params: { files } }), ...stages],
    assets: [{ id: asset, kind: "character", params: {} }],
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

const stored = (world: World, asset: string, path: string) => readFileSync(join(world.store, asset, path));

function gltfOf(glb: Buffer): Gltf {
  assert.equal(glb.subarray(0, 4).toString("latin1"), "glTF");
  assert.equal(glb.readUInt32LE(8), glb.length);
  return JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8")) as Gltf;
}

const RGBA = 6;
const BYTES_PER_PIXEL = 4;

function paeth(left: number, up: number, upLeft: number): number {
  const [toLeft, toUp, toUpLeft] = [Math.abs(up - upLeft), Math.abs(left - upLeft), Math.abs(left + up - 2 * upLeft)];
  return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
}

function pngOf(png: Buffer) {
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.deepEqual({ bitDepth: png[24], colourType: png[25] }, { bitDepth: 8, colourType: RGBA });
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at))
    if (png.subarray(at + 4, at + 8).toString("latin1") === "IDAT")
      data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const filtered = inflateSync(Buffer.concat(data));
  const stride = width * BYTES_PER_PIXEL;
  const pixels = Buffer.alloc(height * stride);
  for (let row = 0; row < height; row += 1) {
    const filter = filtered[row * (stride + 1)];
    for (let at = 0; at < stride; at += 1) {
      const left = at >= BYTES_PER_PIXEL ? (pixels[row * stride + at - BYTES_PER_PIXEL] ?? 0) : 0;
      const up = row > 0 ? (pixels[(row - 1) * stride + at] ?? 0) : 0;
      const upLeft = row > 0 && at >= BYTES_PER_PIXEL ? (pixels[(row - 1) * stride + at - BYTES_PER_PIXEL] ?? 0) : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter ?? 0] ?? 0;
      pixels[row * stride + at] = ((filtered[row * (stride + 1) + 1 + at] ?? 0) + predicted) & 0xff;
    }
  }
  let [covered, columns, light] = [0, 0, 0];
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if ((pixels[pixel * BYTES_PER_PIXEL + 3] ?? 0) < 128) continue;
    covered += 1;
    columns += pixel % width;
    light +=
      ((pixels[pixel * BYTES_PER_PIXEL] ?? 0) +
        (pixels[pixel * BYTES_PER_PIXEL + 1] ?? 0) +
        (pixels[pixel * BYTES_PER_PIXEL + 2] ?? 0)) /
      3;
  }
  return {
    width,
    height,
    topLeftAlpha: pixels[3],
    massRightOfCentre: columns / covered - (width - 1) / 2,
    meanLight: light / covered,
  };
}

const run = (world: World) => {
  const done = spawnSync(process.execPath, [CLI, "run", "--all", "--json", "--store", world.store], {
    env: world.env,
    encoding: "utf8",
    timeout: BLENDER_RUN_TIMEOUT_MS,
  });
  assert.equal(done.signal, null, `the run did not end within ${BLENDER_RUN_TIMEOUT_MS} ms`);
  assert.match(done.stdout, /^\{/, `the run printed no report (exit ${done.status}): ${done.stderr}`);
  return { code: done.status, report: JSON.parse(done.stdout) as RunReport, stderr: done.stderr };
};

let box: World;
let boxRun: ReturnType<typeof run>;

before(
  () => {
    assert.equal(
      installedBlenderVersion(findBlender()),
      BLENDER_VERSION,
      `the tests need Blender ${BLENDER_VERSION}: install it or set THURCAST_BLENDER`,
    );
    box = makeWorld();
    const stages = [
      blenderStage("render", { needs: ["model"], params: { size: RENDER_SIZE, turntable_frames: TURNTABLE_FRAMES } }),
      blenderStage("unwrap", { needs: ["model"] }),
      blenderStage("intersections", { needs: ["model"] }),
    ];
    assert.equal(
      addBatch(
        box,
        batch("box", "walker", WALKER, [
          blenderStage("model", { needs: ["code"], params: { script: "code/model.py" } }),
          ...stages,
        ]),
      ).code,
      0,
    );
    boxRun = run(box);
  },
  { timeout: BLENDER_RUN_TIMEOUT_MS },
);

test("a model script that imports a file beside it, run through the runner and the Blender worker lands a valid glb in a new round with its sha256, the Blender version in provenance and the counts in its metrics", () => {
  assert.deepEqual(boxRun.report.failed, []);
  assert.equal(boxRun.code, 0, boxRun.stderr);
  const model = stageOf(box, "walker", "model");
  assert.equal(model.state, "checked");
  const glb = stored(box, "walker", "model/r1/model.glb");
  const gltf = gltfOf(glb);
  assert.equal(gltf.meshes.length, 2);
  assert.equal(model.outputs["model/r1/model.glb"], createHash("sha256").update(glb).digest("hex"));
  assert.deepEqual(model.tool, { name: "blender", version: BLENDER_VERSION });
  assert.equal(model.provenance.tool_versions.blender, BLENDER_VERSION);
  assert.match(model.provenance.tool_versions.python ?? "", /^3\.\d+\.\d+$/);
  const expected: Counts = { triangles: 24, parts: 2, materials: 2, bones: 2, clips: 1 };
  assert.deepEqual((model.metrics.models as Record<string, Counts>)["model.glb"], expected);
  assert.equal(cli(box, "verify").code, 0);
});

test("render gives the four orthographic views and a turntable, each with an alpha channel at the requested size and a transparent background", () => {
  const review = stageOf(box, "walker", "review");
  assert.equal(review.state, "checked");
  const frames = Array.from(
    { length: TURNTABLE_FRAMES },
    (_, index) => `turntable_${String(index).padStart(3, "0")}.png`,
  );
  const expected = [...VIEWS.map((view) => `view_${view}.png`), ...frames];
  assert.deepEqual(Object.keys(review.outputs).sort(), expected.map((file) => `review/r1/${file}`).sort());
  const pictures = Object.fromEntries(
    expected.map((file) => [file, pngOf(stored(box, "walker", `review/r1/${file}`))]),
  );
  for (const [file, picture] of Object.entries(pictures))
    assert.deepEqual(
      { width: picture.width, height: picture.height, topLeftAlpha: picture.topLeftAlpha },
      { width: RENDER_SIZE, height: RENDER_SIZE, topLeftAlpha: 0 },
      file,
    );
  const headSide = (file: string) => {
    const offCentre = pictures[file]?.massRightOfCentre ?? 0;
    return Math.abs(offCentre) > CLEARLY_OFF_CENTRE_PIXELS ? Math.sign(offCentre) : 0;
  };
  const headIsToTheWalkersLeftAndFront = {
    "view_front.png": 1,
    "view_back.png": -1,
    "view_left.png": -1,
    "view_right.png": 1,
    "turntable_000.png": 1,
  };
  assert.deepEqual(
    Object.fromEntries(Object.keys(headIsToTheWalkersLeftAndFront).map((file) => [file, headSide(file)])),
    headIsToTheWalkersLeftAndFront,
  );
  assert.equal(review.metrics.engine, "workbench");
  assert.match(String(review.metrics.renderer), /llvmpipe/, "the worker draws on the CPU, never on a graphics card");
  const coverage = review.metrics.coverage as Record<string, number>;
  for (const view of VIEWS)
    assert.ok(
      (coverage[view] ?? 0) > 0.02 && (coverage[view] ?? 1) < 0.9,
      `${view} covers ${coverage[view]} of the picture`,
    );
  assert.ok(
    (coverage.left ?? 0) < (coverage.front ?? 0),
    "the walker is wider than deep, so its side view covers less than its front view",
  );
});

test("unwrap gives every mesh a UV map and keeps the triangles, parts, materials, bones and clips", () => {
  const uvs = stageOf(box, "walker", "uvs");
  assert.equal(uvs.state, "checked");
  const gltf = gltfOf(stored(box, "walker", "uvs/r1/unwrapped.glb"));
  for (const mesh of gltf.meshes)
    for (const primitive of mesh.primitives) assert.ok("TEXCOORD_0" in primitive.attributes);
  assert.equal(gltf.skins?.length, 1);
  assert.equal(gltf.animations?.length, 1);
  assert.equal(uvs.metrics.method, "MINIMUM_STRETCH");
  assert.deepEqual(
    uvs.metrics.after,
    (stageOf(box, "walker", "model").metrics.models as Record<string, Counts>)["model.glb"],
  );
});

test("intersections counts no self-intersection in a model whose parts are clean", () => {
  const record = stageOf(box, "walker", "intersections");
  assert.equal(record.metrics.self_intersections, 0);
  assert.deepEqual(JSON.parse(stored(box, "walker", "intersections/r1/intersections.json").toString("utf8")), {
    self_intersections: 0,
    parts: { body: 0, head: 0 },
  });
});

test("a glb the model script exported itself is the model: intersections counts the triangle pairs that cross inside its one part, and EEVEE renders it", {
  timeout: BLENDER_RUN_TIMEOUT_MS,
}, () => {
  const world = makeWorld();
  const stages = [
    blenderStage("model", { needs: ["code"] }),
    blenderStage("intersections", { needs: ["model"] }),
    blenderStage("render", { needs: ["model"], params: { engine: "eevee", size: 32, turntable_frames: 0 } }),
  ];
  addBatch(world, batch("crossed", "knot", "crossed_boxes_model.py", stages));
  const done = run(world);
  assert.deepEqual(done.report.failed, []);
  assert.deepEqual(
    Object.keys(stageOf(world, "knot", "review").outputs).sort(),
    VIEWS.map((view) => `review/r1/view_${view}.png`).sort(),
  );
  const front = pngOf(stored(world, "knot", "review/r1/view_front.png"));
  assert.equal(front.topLeftAlpha, 0);
  assert.match(String(stageOf(world, "knot", "review").metrics.renderer), /llvmpipe/);
  assert.ok(front.meanLight > 90, `EEVEE lit the default grey material to ${front.meanLight} of 255`);
  assert.deepEqual(
    (stageOf(world, "knot", "intersections").metrics.parts as Record<string, number>).stack,
    0,
    "a box that rests on another touches it and crosses nothing",
  );
  assert.deepEqual(Object.keys(stageOf(world, "knot", "model").outputs), ["model/r1/knot.glb"]);
  assert.equal(
    stageOf(world, "knot", "intersections").metrics.self_intersections,
    6,
    "two unit cubes half a unit apart on every axis cross in six triangle pairs, each through a face's diagonal",
  );
});

test("a model script that raises fails the job with the script's error, and the runner records the stage as failed", {
  timeout: BLENDER_RUN_TIMEOUT_MS,
}, () => {
  const world = makeWorld();
  addBatch(
    world,
    batch("broken", "hatless", "raising_model.py", [
      blenderStage("model", { needs: ["code"] }),
      blenderStage("render", { needs: ["model"] }),
    ]),
  );
  const done = run(world);
  assert.equal(done.code, 1);
  assert.match(
    done.report.failed[0]?.error ?? "",
    /the model script code\/model\.py raised ValueError: the hat has no brim \(model\.py line 1\)/,
  );
  const model = stageOf(world, "hatless", "model");
  assert.equal(model.state, "failed");
  assert.match(model.error ?? "", /ValueError: the hat has no brim/);
  assert.deepEqual(model.outputs, {});
});

test("a job that pins another Blender version than the one that runs it is failed", {
  timeout: BLENDER_RUN_TIMEOUT_MS,
}, () => {
  const world = makeWorld();
  const pinnedElsewhere = { ...blenderWorker(), tool: { name: "blender", version: "5.2.6" } };
  addBatch(world, batch("pinned", "walker", WALKER, [blenderStage("model", { needs: ["code"] })], pinnedElsewhere));
  const done = run(world);
  assert.equal(done.code, 1);
  assert.match(
    done.report.failed[0]?.error ?? "",
    new RegExp(`the job pins blender 5\\.2\\.6 and this is Blender ${BLENDER_VERSION.replaceAll(".", "\\.")}`),
  );
});

test("an input Blender cannot read fails the job with a result that names the operation and the error", {
  timeout: BLENDER_RUN_TIMEOUT_MS,
}, () => {
  const world = makeWorld();
  addBatch(
    world,
    batch("unreadable", "hatless", "raising_model.py", [
      blenderStage("render", { needs: ["code"], params: { model: "code/model.py" } }),
    ]),
  );
  const done = run(world);
  assert.equal(done.code, 1);
  assert.match(done.report.failed[0]?.error ?? "", /^the render operation broke: \w+: /);
});
