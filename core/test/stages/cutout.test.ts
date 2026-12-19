import { readFindings } from "../../src/runner/findings.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { decode, encode } from "fast-png";
import type { RunReport } from "../../src/runner/runner.ts";
import type { Batch } from "../../src/runner/schema.ts";
import { addBatch, batch, cli, cliJson, cliStart, makeWorld, stage, tempDir, type World } from "../runner/support.ts";
import { decodeRgb } from "../../src/stages/cutout/matte.ts";
import { standInModel } from "./stand-in-model.ts";

const IMAGE_WORKER = join(import.meta.dirname, "image-worker.ts");
const MODEL = standInModel(32);
const MODEL_REVISION = "stand-in-revision";
const WIDTH = 48;
const HEIGHT = 40;
const BACKGROUND = [10, 20, 30] as const;
const SUBJECT = [250, 240, 230] as const;

type Box = { left: number; top: number; right: number; bottom: number };

const BODY: Box = { left: 12, top: 8, right: 36, bottom: 32 };
const STRAY: Box[] = [
  { left: 2, top: 2, right: 6, bottom: 6 },
  { left: 42, top: 34, right: 46, bottom: 38 },
];

function picture(boxes: Box[]): Uint8Array {
  const rgb = new Uint8Array(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      const inside = boxes.some((box) => x >= box.left && x < box.right && y >= box.top && y < box.bottom);
      rgb.set(inside ? SUBJECT : BACKGROUND, (y * WIDTH + x) * 3);
    }
  return encode({ width: WIDTH, height: HEIGHT, data: rgb, channels: 3, depth: 8 });
}

const cacheOf = (world: World) => join(world.env["HOME"] ?? "", ".cache", "assetsmith", "models");

function seedModelCache(world: World) {
  mkdirSync(cacheOf(world), { recursive: true });
  writeFileSync(join(cacheOf(world), `${MODEL.sha256}.onnx`), MODEL.bytes);
}

const model = (url = "http://127.0.0.1:9/never-fetched.onnx", sha256 = MODEL.sha256) => ({
  name: "stand-in",
  url,
  revision: MODEL_REVISION,
  sha256,
  size: MODEL.size,
});

function cutoutBatch(world: World, name: string, png: Uint8Array, params: Record<string, unknown>): Batch {
  const source = join(tempDir("picture"), "concept.png");
  writeFileSync(source, png);
  return batch(
    world,
    name,
    ["anvil"],
    [
      stage("concept", { worker: "images", params: { images: { "concept.png": source } } }),
      stage("cutout", { worker: "cutout", needs: ["concept"], params }),
    ],
    {
      workers: {
        images: {
          transport: { kind: "subprocess", argv: [process.execPath, IMAGE_WORKER] },
          tool: { name: "fixture-images", version: "1.0.0" },
          image: null,
          variants: { default: { min_vram_mib: 0 } },
        },
        cutout: {
          transport: { kind: "in-process", stage: "cutout" },
          tool: { name: "assetsmith-cutout", version: "1.0.0" },
          image: null,
          variants: { default: { min_vram_mib: 0 }, cuda: { min_vram_mib: 6000 } },
        },
      },
    },
  );
}

type CutoutRecord = {
  state: string;
  error?: string;
  outputs: Record<string, string>;
  metrics: {
    execution_provider: string;
    model_sha256: string;
    images: Record<
      string,
      {
        width: number;
        height: number;
        inference_ms: number;
        alpha_coverage: number;
        stray_islands: number;
        largest_stray_island_pixels: number;
      }
    >;
  };
  checks: { name: string; passed: boolean; value: number; limit: number; message: string }[];
  provenance: { model_revision: string; tool_versions: Record<string, string>; assetgen_commit: string };
};

function cutoutRecord(world: World): CutoutRecord {
  const manifest = JSON.parse(readFileSync(join(world.store, "anvil", "manifest.json"), "utf8")) as {
    rounds: Record<string, { stages: Record<string, CutoutRecord> }>;
  };
  const record = manifest.rounds["r1"]?.stages["cutout"];
  assert.ok(record, "the manifest holds no cutout record in round r1");
  return record;
}

const sha256Of = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const pixelOf = (image: { width: number; data: ArrayLike<number>; channels: number }, x: number, y: number) =>
  Array.from({ length: image.channels }, (_, channel) => image.data[(y * image.width + x) * image.channels + channel]);

test("the cutout stage run through the runner writes the matte and the cut-out into a new round with sha256, provenance and metrics", () => {
  const world = makeWorld();
  seedModelCache(world);
  assert.equal(
    addBatch(
      world,
      cutoutBatch(world, "b1", picture([BODY]), {
        model: model(),
        checks: { min_alpha_coverage: 0.2, max_alpha_coverage: 0.4, max_stray_islands: 0 },
      }),
    ).stderr,
    "",
  );

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, JSON.stringify(run.report.failed));
  assert.equal(run.report.ran, 2);

  const record = cutoutRecord(world);
  assert.equal(record.state, "checked");
  assert.deepEqual(Object.keys(record.outputs).sort(), ["cutout/r1/concept.cutout.png", "cutout/r1/concept.matte.png"]);
  for (const [path, sha256] of Object.entries(record.outputs))
    assert.equal(sha256Of(join(world.store, "anvil", path)), sha256);
  assert.equal(cli(world, "verify").code, 0);

  assert.equal(record.provenance.model_revision, `stand-in@${MODEL_REVISION}`);
  assert.equal(record.provenance.tool_versions["onnxruntime-node"], "1.31.1");
  assert.equal(record.provenance.assetgen_commit, "testcommit");
  assert.equal(record.metrics.execution_provider, "cpu");
  assert.equal(record.metrics.model_sha256, MODEL.sha256);

  const measured = record.metrics.images["concept.png"];
  assert.ok(measured);
  assert.deepEqual([measured.width, measured.height], [WIDTH, HEIGHT]);
  assert.ok(Math.abs(measured.alpha_coverage - 0.3) < 0.03, `coverage ${measured.alpha_coverage}`);
  assert.equal(measured.stray_islands, 0);
  assert.ok(measured.inference_ms >= 0);
  assert.deepEqual(
    record.checks.map((check) => [check.name, check.passed]),
    [
      ["concept.png min_alpha_coverage", true],
      ["concept.png max_alpha_coverage", true],
      ["concept.png max_stray_islands", true],
    ],
  );

  const matte = decode(readFileSync(join(world.store, "anvil", "cutout/r1/concept.matte.png")));
  assert.deepEqual([matte.width, matte.height, matte.channels], [WIDTH, HEIGHT, 1]);
  assert.deepEqual(pixelOf(matte, 24, 20), [255]);
  assert.deepEqual(pixelOf(matte, 1, 1), [0]);
  const cutout = decode(readFileSync(join(world.store, "anvil", "cutout/r1/concept.cutout.png")));
  assert.deepEqual([cutout.width, cutout.height, cutout.channels], [WIDTH, HEIGHT, 4]);
  assert.deepEqual(pixelOf(cutout, 24, 20), [...SUBJECT, 255]);
  assert.deepEqual(pixelOf(cutout, 1, 1), [...BACKGROUND, 0]);
});

test("an image whose matte has stray islands opens a finding, stops the stage at produced and keeps its matte for inspection", () => {
  const world = makeWorld();
  seedModelCache(world);
  addBatch(
    world,
    cutoutBatch(world, "b1", picture([BODY, ...STRAY]), { model: model(), checks: { max_stray_islands: 0 } }),
  );

  const run = cliJson<RunReport>(world, "run");
  assert.deepEqual(run.report.failed, []);
  assert.deepEqual(
    readFindings(world.store).findings.map((finding) => [finding.stage, finding.source, finding.what]),
    [["cutout", "check", "concept.png: stray islands 2 exceeds max_stray_islands 0"]],
  );

  const record = cutoutRecord(world);
  assert.equal(record.state, "produced");
  assert.equal(record.metrics.images["concept.png"]?.stray_islands, 2);
  assert.ok((record.metrics.images["concept.png"]?.largest_stray_island_pixels ?? 0) > 0);
  assert.deepEqual(
    record.checks.map((check) => [check.name, check.passed, check.value, check.limit]),
    [["concept.png max_stray_islands", false, 2, 0]],
  );
  assert.ok(existsSync(join(world.store, "anvil", "cutout/r1/concept.matte.png")));
  assert.equal(cli(world, "verify").code, 0);
});

test("the same stray islands pass when no threshold is given, and are still measured", () => {
  const world = makeWorld();
  seedModelCache(world);
  addBatch(world, cutoutBatch(world, "b1", picture([BODY, ...STRAY]), { model: model() }));
  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  const record = cutoutRecord(world);
  assert.equal(record.state, "checked");
  assert.equal(record.metrics.images["concept.png"]?.stray_islands, 2);
});

async function serving(body: Uint8Array, use: (url: string) => Promise<void>) {
  const server = createServer((_, response) => response.end(body));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/model.onnx`);
  } finally {
    server.close();
  }
}

test("the weights are downloaded once into the cache folder outside the store, and refused when they are not the pinned file", async () => {
  await serving(MODEL.bytes, async (url) => {
    const world = makeWorld();
    addBatch(world, cutoutBatch(world, "b1", picture([BODY]), { model: model(url) }));
    assert.equal(await cliStart(world, "run").exited, 0);
    assert.equal(sha256Of(join(cacheOf(world), `${MODEL.sha256}.onnx`)), MODEL.sha256);

    const other = makeWorld();
    addBatch(other, cutoutBatch(other, "b1", picture([BODY]), { model: model(url, "0".repeat(64)) }));
    assert.equal(await cliStart(other, "run").exited, 1);
    assert.match(
      cutoutRecord(other).error ?? "",
      /is not the pinned model: its sha256 is [0-9a-f]{64}, the model is pinned to 0{64}/,
    );
    assert.equal(existsSync(join(cacheOf(other), `${"0".repeat(64)}.onnx`)), false);
  });
});

test("a batch that names an in-process stage the core does not have is refused", () => {
  const world = makeWorld();
  const spec = cutoutBatch(world, "b1", picture([BODY]), {});
  const worker = spec.workers["cutout"];
  assert.ok(worker);
  spec.workers["cutout"] = { ...worker, transport: { kind: "in-process", stage: "matting" } };
  const added = addBatch(world, spec);
  assert.equal(added.code, 1);
  assert.match(
    added.stderr,
    /stage cutout runs the in-process stage matting, which the core does not have; it has cutout/,
  );
});

test("a cutout threshold the stage does not know fails the job with its name", () => {
  const world = makeWorld();
  seedModelCache(world);
  addBatch(world, cutoutBatch(world, "b1", picture([BODY]), { model: model(), checks: { max_islands: 0 } }));
  assert.equal(cliJson<RunReport>(world, "run").code, 1);
  assert.match(cutoutRecord(world).error ?? "", /\/checks\/max_islands is not a field of the contract/);
});

test("a fault inside the stage fails its job and the run goes on to the next asset", () => {
  const world = makeWorld();
  seedModelCache(world);
  const blocked = join(tempDir("blocked"), "a-file");
  writeFileSync(blocked, "");
  const spec = cutoutBatch(world, "b1", picture([BODY]), { model: model() });
  spec.assets.push({ id: "barrel", kind: "prop", params: {} });
  addBatch(world, spec);

  const run = cliJson<RunReport>({ ...world, env: { ...world.env, ASSETSMITH_CACHE: blocked } }, "run");
  assert.equal(run.code, 1);
  assert.equal(run.report.ran, 2);
  assert.deepEqual(run.report.failed.map((failure) => failure.asset).sort(), ["anvil", "barrel"]);
  assert.match(cutoutRecord(world).error ?? "", /^the in-process stage cutout failed: ENOTDIR/);
});

test("a GPU job asks ONNX Runtime for CUDA and fails when CUDA cannot start", () => {
  const world = makeWorld();
  seedModelCache(world);
  addBatch(world, cutoutBatch(world, "b1", picture([BODY]), { model: model(), variant: "cuda" }));
  const run = cliJson<RunReport>({ ...world, env: { ...world.env, CUDA_VISIBLE_DEVICES: "" } }, "run");
  assert.equal(run.code, 1);
  assert.match(cutoutRecord(world).error ?? "", /cuda execution provider/);
  assert.deepEqual(cutoutRecord(world).outputs, {});
});

test("a model whose input side is beyond the bound is refused before anything is resized", () => {
  const world = makeWorld();
  seedModelCache(world);
  addBatch(world, cutoutBatch(world, "b1", picture([BODY]), { model: { ...model(), size: 100_000 } }));
  assert.equal(cliJson<RunReport>(world, "run").code, 1);
  assert.match(cutoutRecord(world).error ?? "", /\/model\/size/);
});

test("a download killed half way leaves no file behind once the next job has run", async () => {
  await serving(MODEL.bytes, async (url) => {
    const world = makeWorld();
    mkdirSync(cacheOf(world), { recursive: true });
    const deadPid = 2 ** 22 + 1;
    writeFileSync(join(cacheOf(world), `${MODEL.sha256}.onnx.${deadPid}.tmp`), "half");
    addBatch(world, cutoutBatch(world, "b1", picture([BODY]), { model: model(url) }));
    assert.equal(await cliStart(world, "run").exited, 0);
    assert.deepEqual(readdirSync(cacheOf(world)), [`${MODEL.sha256}.onnx`]);
  });
});

test("a 16-bit image and a grey image with alpha are read as 8-bit RGB", () => {
  const deep = decodeRgb(
    encode({ width: 1, height: 1, data: Uint16Array.from([0xffff, 0x8000, 0x0100]), channels: 3, depth: 16 }),
    "deep.png",
  );
  assert.deepEqual([...deep.data], [255, 128, 1]);
  const grey = decodeRgb(
    encode({ width: 2, height: 1, data: Uint8Array.from([200, 0, 7, 255]), channels: 2, depth: 8 }),
    "grey.png",
  );
  assert.deepEqual([...grey.data], [200, 200, 200, 7, 7, 7]);
});

test("a model address that answers 404 with a page that never ends fails the job and the run ends at once", async () => {
  const server = createServer((_, response) => void response.writeHead(404).write("an error page that never ends"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const world = makeWorld();
    addBatch(
      world,
      cutoutBatch(world, "b1", picture([BODY]), {
        model: model(`http://127.0.0.1:${(server.address() as AddressInfo).port}/model.onnx`),
      }),
    );
    const started = Date.now();
    assert.equal(await cliStart(world, "run").exited, 1);
    assert.ok(Date.now() - started < 20_000, `the run took ${Date.now() - started} ms to end`);
    assert.match(cutoutRecord(world).error ?? "", /the server answered 404/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
