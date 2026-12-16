import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { encode } from "fast-png";
import { CheckError, checkSilhouette, checkTextures, readPalette } from "../../src/mesh/index.ts";
import { quad, type Rgba, scratchFolder, writeGlb, writePalette, writePng } from "./shapes.ts";

const RED: Rgba = [255, 0, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];
const WHITE: Rgba = [255, 255, 255, 255];
const CLEAR: Rgba = [0, 0, 0, 0];

function columns(
  folder: string,
  name: string,
  from: number,
  to: number,
  colour: (x: number) => Rgba = () => RED,
): string {
  return writePng(folder, name, 8, 8, (x) => (x >= from && x < to ? colour(x) : CLEAR));
}

test("two identical alpha images overlap fully", async () => {
  const folder = scratchFolder();
  const result = await checkSilhouette(columns(folder, "render", 0, 4), columns(folder, "concept", 0, 4), {
    minIou: 0.99,
  });
  assert.deepEqual(
    [result.metrics.iou, result.metrics.intersectionPixels, result.metrics.unionPixels, result.passed],
    [1, 32, 32, true],
  );
});

test("disjoint alpha images do not overlap", async () => {
  const folder = scratchFolder();
  const result = await checkSilhouette(columns(folder, "render", 0, 4), columns(folder, "concept", 4, 8), {
    minIou: 0.5,
  });
  assert.deepEqual([result.metrics.iou, result.passed], [0, false]);
  assert.match(result.verdicts[0]?.message ?? "", /0 .*0\.5/);
});

test("a silhouette that covers half of the other overlaps by one half", async () => {
  const folder = scratchFolder();
  const half = await checkSilhouette(columns(folder, "render", 0, 4), columns(folder, "concept", 0, 8));
  assert.equal(half.metrics.iou, 0.5);
  const shifted = await checkSilhouette(columns(folder, "render", 0, 4), columns(folder, "shifted", 2, 6));
  assert.equal(shifted.metrics.iou, 16 / 48);
});

test("images of different sizes are refused", async () => {
  const folder = scratchFolder();
  const small = writePng(folder, "small", 4, 4, () => RED);
  await assert.rejects(checkSilhouette(small, columns(folder, "concept", 0, 4)), /4x4.*8x8/);
});

test("the palette histogram distance is the share of pixels that sit on another palette colour", async () => {
  const folder = scratchFolder();
  const palette = readPalette(writePalette(folder, ["#ff0000", "#0000ff"]));
  const render = columns(folder, "render", 0, 8);
  const concept = columns(folder, "concept", 0, 8, (x) => (x < 4 ? RED : BLUE));
  const result = await checkSilhouette(render, concept, { maxPaletteHistogramDistance: 0.25 }, { palette });
  assert.equal(result.metrics.paletteHistogramDistance, 0.5);
  assert.equal(result.passed, false);
  const same = await checkSilhouette(render, render, { maxPaletteHistogramDistance: 0.25 }, { palette });
  assert.deepEqual([same.metrics.paletteHistogramDistance, same.passed], [0, true]);
  const unmeasured = await checkSilhouette(render, render, { maxPaletteHistogramDistance: 0.25 });
  assert.deepEqual([unmeasured.metrics.paletteHistogramDistance, unmeasured.passed], [null, false]);
});

test("a map painted in palette colours is at distance 0, and white is at distance 1 from black", async () => {
  const folder = scratchFolder();
  const onPalette = writePng(folder, "albedo", 4, 4, (x) => (x < 2 ? RED : BLUE));
  const exact = await checkTextures(
    [onPalette],
    { maxPaletteDistanceMean: 0.01, maxPaletteDistanceMax: 0.01 },
    { palette: readPalette(writePalette(folder, ["#ff0000", "#0000ff"])) },
  );
  assert.deepEqual([exact.metrics.paletteDistanceMean, exact.metrics.paletteDistanceMax, exact.passed], [0, 0, true]);

  const halfWhite = writePng(folder, "white", 4, 4, (x) => (x < 2 ? WHITE : [0, 0, 0, 255]));
  const off = await checkTextures(
    [halfWhite],
    { maxPaletteDistanceMean: 0.01, maxPaletteDistanceMax: 0.01 },
    { palette: readPalette(writePalette(folder, ["#000000"])) },
  );
  assert.ok(Math.abs((off.metrics.paletteDistanceMax ?? 0) - 1) < 1e-3, String(off.metrics.paletteDistanceMax));
  assert.ok(Math.abs((off.metrics.paletteDistanceMean ?? 0) - 0.5) < 1e-3, String(off.metrics.paletteDistanceMean));
  assert.deepEqual(
    off.verdicts.map((verdict) => verdict.passed),
    [false, false],
  );
});

test("transparent pixels do not count towards the palette distance", async () => {
  const folder = scratchFolder();
  const map = writePng(folder, "albedo", 4, 4, (x) => (x < 2 ? RED : [255, 255, 255, 0]));
  const result = await checkTextures([map], {}, { palette: readPalette(writePalette(folder, ["#ff0000"])) });
  assert.deepEqual([result.metrics.paletteDistanceMax, result.metrics.maps[0]?.opaquePixels], [0, 8]);
});

test("the atlas resolution is checked against the sizes passed in", async () => {
  const folder = scratchFolder();
  const map = writePng(folder, "albedo", 8, 4, () => RED);
  const result = await checkTextures([map], { maxAtlasSize: 4, minAtlasSize: 8 }, { palette: null });
  assert.deepEqual([result.metrics.atlasWidth, result.metrics.atlasHeight], [8, 4]);
  assert.deepEqual(
    result.verdicts.map((verdict) => [verdict.name, verdict.passed, verdict.value]),
    [
      ["maxAtlasSize", false, 8],
      ["minAtlasSize", false, 4],
    ],
  );
});

test("a model with two materials fails one material per asset, and its embedded maps are measured", async () => {
  const folder = scratchFolder();
  const albedo = readFileSync(writePng(folder, "albedo", 4, 4, () => BLUE));
  const cloth = { ...quad([0, 0, 0], 1, [0, 0], [0.5, 0.5]), material: "cloth", baseColourPng: albedo };
  const metal = { ...quad([2, 0, 0], 1, [0.5, 0.5], [0.5, 0.5]), material: "metal" };
  const palette = readPalette(writePalette(folder, ["#0000ff"]));
  const two = await checkTextures(
    [await writeGlb(folder, "two", [cloth, metal])],
    { maxMaterials: 1, maxPaletteDistanceMax: 0.01 },
    { palette },
  );
  assert.deepEqual(
    [two.metrics.materials, two.metrics.maps.length, two.metrics.atlasWidth, two.metrics.paletteDistanceMax],
    [2, 1, 4, 0],
  );
  assert.deepEqual(
    two.verdicts.filter((verdict) => !verdict.passed).map((verdict) => verdict.name),
    ["maxMaterials"],
  );
  const one = await checkTextures([await writeGlb(folder, "one", [cloth])], { maxMaterials: 1 }, { palette });
  assert.equal(one.passed, true);
});

test("a palette file that is not a list of #rrggbb colours is refused", () => {
  assert.throws(() => readPalette(writePalette(scratchFolder(), ["red"])), /#rrggbb/);
});

test("an alpha cutoff outside 0 to 255 is refused", async () => {
  const folder = scratchFolder();
  const image = columns(folder, "render", 0, 4);
  await assert.rejects(checkSilhouette(image, image, {}, { alphaCutoff: 300 }), CheckError);
  await assert.rejects(checkSilhouette(image, image, {}, { alphaCutoff: 0.5 }), CheckError);
});

test("16-bit, grey with alpha and palette PNG files are read as the same colours", async () => {
  const folder = scratchFolder();
  const save = (name: string, png: Parameters<typeof encode>[0]) => {
    const path = join(folder, `${name}.png`);
    writeFileSync(path, encode(png));
    return path;
  };
  const deep = save("deep", {
    width: 2,
    height: 1,
    depth: 16,
    channels: 4,
    data: new Uint16Array([65535, 0, 0, 65535, 0, 0, 65535, 0]),
  });
  const grey = save("grey", { width: 2, height: 1, depth: 8, channels: 2, data: new Uint8Array([255, 255, 0, 0]) });
  const indexed = save("indexed", {
    width: 2,
    height: 1,
    depth: 8,
    channels: 1,
    data: new Uint8Array([1, 0]),
    palette: [
      [0, 0, 255],
      [255, 0, 0],
    ],
  });
  const red = { palette: readPalette(writePalette(folder, ["#ff0000"])) };
  const white = { palette: readPalette(writePalette(folder, ["#ffffff"])) };
  const fromDeep = await checkTextures([deep], {}, red);
  assert.deepEqual([fromDeep.metrics.maps[0]?.opaquePixels, fromDeep.metrics.paletteDistanceMax], [1, 0]);
  const fromGrey = await checkTextures([grey], {}, white);
  assert.deepEqual([fromGrey.metrics.maps[0]?.opaquePixels, fromGrey.metrics.paletteDistanceMax], [1, 0]);
  const fromIndexed = await checkTextures([indexed], {}, red);
  assert.equal(fromIndexed.metrics.maps[0]?.opaquePixels, 2);
  assert.equal(fromIndexed.metrics.paletteDistanceMean, (fromIndexed.metrics.paletteDistanceMax ?? 0) / 2);
  assert.ok((fromIndexed.metrics.paletteDistanceMax ?? 0) > 0.1);
});
