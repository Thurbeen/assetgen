import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { cube, cubeWithoutTopFace, grid, quad, scratchFolder, writeGlb, writePalette, writePng } from "./shapes.ts";

const CLI = join(import.meta.dirname, "..", "..", "src", "cli.ts");

function assetsmith(...args: string[]) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

function report(stdout: string): {
  check: string;
  passed: boolean;
  metrics: Record<string, unknown>;
  verdicts: { name: string; passed: boolean }[];
} {
  return JSON.parse(stdout);
}

test("check mesh --json prints the metrics and exits 0 when every threshold holds", async () => {
  const run = assetsmith(
    "check",
    "mesh",
    await writeGlb(scratchFolder(), "cube", [cube()]),
    "--threshold",
    "maxBoundaryEdges=0",
    "--threshold",
    "maxTriangles=12",
    "--json",
  );
  assert.equal(run.status, 0, run.stderr);
  const result = report(run.stdout);
  assert.deepEqual(
    [result.check, result.passed, result.metrics.triangles, result.verdicts.length],
    ["mesh", true, 12, 2],
  );
});

test("check mesh exits 1 and names the failed threshold", async () => {
  const file = await writeGlb(scratchFolder(), "open", [cubeWithoutTopFace()]);
  const json = assetsmith("check", "mesh", file, "--threshold", "maxBoundaryEdges=0", "--json");
  assert.equal(json.status, 1);
  assert.deepEqual(report(json.stdout).verdicts, [
    {
      name: "maxBoundaryEdges",
      passed: false,
      value: 4,
      limit: 0,
      message: "boundary edges 4 exceeds maxBoundaryEdges 0",
    },
  ]);
  const text = assetsmith("check", "mesh", file, "--threshold", "maxBoundaryEdges=0");
  assert.equal(text.status, 1);
  assert.match(text.stdout, /FAIL\s+boundary edges 4 exceeds maxBoundaryEdges 0/);
  assert.match(text.stdout, /FAILED: mesh, 1 of 1 thresholds/);
});

test("check uv needs a texture size and a padding, and reports stretch", async () => {
  const file = await writeGlb(scratchFolder(), "stretched", [quad([0, 0, 0], 1, [0, 0], [0.8, 0.2])]);
  const run = assetsmith(
    "check",
    "uv",
    file,
    "--texture-size",
    "128x64",
    "--padding",
    "4",
    "--threshold",
    "maxAnisotropy=2",
    "--json",
  );
  assert.equal(run.status, 1, run.stderr);
  const result = report(run.stdout);
  assert.deepEqual(result.metrics.textureSize, { width: 128, height: 64 });
  assert.ok(
    Math.abs((result.metrics.anisotropyMax as number) - 8) < 1e-5,
    "0.8 by 0.2 of a 128x64 texture is 102.4 by 12.8 pixels",
  );
  const missing = assetsmith("check", "uv", file, "--padding", "4");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--texture-size/);
});

test("check texture and check silhouette read PNG files", async () => {
  const folder = scratchFolder();
  const palette = writePalette(folder, ["#ff0000"]);
  const red = writePng(folder, "red", 4, 4, () => [255, 0, 0, 255]);
  const texture = assetsmith(
    "check",
    "texture",
    red,
    "--palette",
    palette,
    "--threshold",
    "maxPaletteDistanceMax=0.01",
    "--json",
  );
  assert.equal(texture.status, 0, texture.stderr);
  assert.equal(report(texture.stdout).metrics.paletteDistanceMax, 0);

  const half = writePng(folder, "half", 4, 4, (x) => [255, 0, 0, x < 2 ? 255 : 0]);
  const silhouette = assetsmith(
    "check",
    "silhouette",
    red,
    half,
    "--palette",
    palette,
    "--threshold",
    "minIou=0.9",
    "--json",
  );
  assert.equal(silhouette.status, 1, silhouette.stderr);
  assert.deepEqual(
    [report(silhouette.stdout).metrics.iou, report(silhouette.stdout).metrics.paletteHistogramDistance],
    [0.5, 0],
  );
});

test("check texture without a palette measures the maps and leaves out the palette distance", async () => {
  const folder = scratchFolder();
  const red = writePng(folder, "red", 4, 4, () => [255, 0, 0, 255]);
  const run = assetsmith("check", "texture", red, "--threshold", "maxAtlasSize=4", "--json");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(report(run.stdout).metrics.paletteDistanceMax, null);
});

test("check lod takes one budget per file", async () => {
  const folder = scratchFolder();
  const run = assetsmith(
    "check",
    "lod",
    await writeGlb(folder, "lod0", [grid(4)]),
    await writeGlb(folder, "lod1", [grid(3)]),
    "--budgets",
    "32,8",
    "--json",
  );
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(
    report(run.stdout).verdicts.map((verdict) => [verdict.name, verdict.passed]),
    [
      ["budgets[0]", true],
      ["budgets[1]", false],
    ],
  );
});

test("wrong usage exits 2 and says what is wrong", async () => {
  const file = await writeGlb(scratchFolder(), "cube", [cube()]);
  const unknownThreshold = assetsmith("check", "mesh", file, "--threshold", "maxHoles=0");
  assert.equal(unknownThreshold.status, 2);
  assert.match(unknownThreshold.stderr, /maxHoles.*maxBoundaryEdges/s);
  const notANumber = assetsmith("check", "mesh", file, "--threshold", "maxTriangles=many");
  assert.equal(notANumber.status, 2);
  assert.match(notANumber.stderr, /maxTriangles=many/);
  const unknownCheck = assetsmith("check", "rig", file);
  assert.equal(unknownCheck.status, 2);
  assert.match(unknownCheck.stderr, /rig/);
  const missingFile = assetsmith("check", "mesh", join(scratchFolder(), "nothing.glb"));
  assert.equal(missingFile.status, 2);
  assert.match(missingFile.stderr, /nothing\.glb/);
  assert.equal(assetsmith("check", "--help").status, 0);
});

test("a value that is not one number, an option of another check, or a size too large to draw is wrong usage", async () => {
  const file = await writeGlb(scratchFolder(), "cube", [cube()]);
  const twoValues = assetsmith("check", "mesh", file, "--threshold", "maxTriangles=5=6");
  assert.equal(twoValues.status, 2);
  assert.match(twoValues.stderr, /maxTriangles=5=6/);
  const twice = assetsmith("check", "mesh", file, "--threshold", "maxTriangles=1", "--threshold", "maxTriangles=99");
  assert.equal(twice.status, 2);
  assert.match(twice.stderr, /maxTriangles.*twice/);
  const hexadecimal = assetsmith("check", "mesh", file, "--threshold", "maxTriangles=0x10");
  assert.equal(hexadecimal.status, 2);
  assert.match(hexadecimal.stderr, /0x10/);
  const overflowing = assetsmith("check", "mesh", file, "--threshold", "maxTriangles=1e999");
  assert.equal(overflowing.status, 2);
  assert.match(overflowing.stderr, /1e999/);
  const foreignOption = assetsmith("check", "mesh", file, "--padding", "4");
  assert.equal(foreignOption.status, 2);
  assert.match(foreignOption.stderr, /--padding.*check mesh/);
  const unusedPalette = assetsmith("check", "mesh", file, "--palette", join(scratchFolder(), "nothing.json"));
  assert.equal(unusedPalette.status, 2);
  assert.match(unusedPalette.stderr, /--palette.*check mesh/);
  const huge = assetsmith("check", "uv", file, "--texture-size", "100000", "--padding", "2");
  assert.equal(huge.status, 2);
  assert.match(huge.stderr, /100000x100000/);
  const cutoff = assetsmith("check", "silhouette", file, file, "--alpha-cutoff", "300");
  assert.equal(cutoff.status, 2);
  assert.match(cutoff.stderr, /300/);
});

test("verify still answers next to check", () => {
  const run = assetsmith("verify", "--store", join(scratchFolder(), "missing"));
  assert.equal(run.status, 2);
  assert.match(run.stderr, /is not a folder/);
});
