import assert from "node:assert/strict";
import { test } from "node:test";
import { CheckError, checkUvs, ModelError } from "../../src/mesh/index.ts";
import { cube, grid, quad, scratchFolder, type Shape, writeGlb } from "./shapes.ts";

const TEXTURE_64 = { textureSize: { width: 64, height: 64 }, paddingPx: 4 };

function near(actual: number | null, expected: number, tolerance = 1e-6) {
  assert.ok(actual !== null && Math.abs(actual - expected) <= tolerance, `${actual} should be ${expected}`);
}

test("uniform UVs report a stretch of 1", async () => {
  const { metrics, passed } = await checkUvs(
    await writeGlb(scratchFolder(), "plane", [quad([0, 0, 0], 2, [0, 0], [0.5, 0.5])]),
    { maxStretchL2: 1.001, maxStretchLinf: 1.001, maxAnisotropy: 1.001 },
    TEXTURE_64,
  );
  near(metrics.stretchL2, 1);
  near(metrics.stretchLinf, 1);
  near(metrics.anisotropyMax, 1);
  assert.equal(passed, true);
});

test("a plane whose UVs are stretched by 4 reports 4 as its stretch", async () => {
  const result = await checkUvs(
    await writeGlb(scratchFolder(), "stretched", [quad([0, 0, 0], 1, [0, 0], [0.8, 0.2])]),
    { maxStretchL2: 1.2, maxStretchLinf: 1.5, maxAnisotropy: 2 },
    TEXTURE_64,
  );
  near(result.metrics.anisotropyMax, 4, 1e-5);
  near(result.metrics.anisotropyMean, 4, 1e-5);
  near(result.metrics.stretchLinf, 2, 1e-5);
  near(result.metrics.stretchL2, Math.sqrt((4 + 1 / 4) / 2), 1e-5);
  assert.deepEqual(
    result.verdicts.map((verdict) => verdict.passed),
    [false, false, false],
  );
});

test("a cube unwrapped face by face at one scale has no stretch, no overlap and six islands", async () => {
  const { metrics } = await checkUvs(
    await writeGlb(scratchFolder(), "cube", [cube()]),
    {},
    { textureSize: { width: 256, height: 256 }, paddingPx: 2 },
  );
  near(metrics.stretchL2, 1, 1e-5);
  near(metrics.anisotropyMax, 1, 1e-5);
  assert.deepEqual(
    [metrics.islands, metrics.overlapPixels, metrics.overlappingIslandPairs, metrics.islandPairsWithinPadding],
    [6, 0, 0, 0],
  );
});

test("texel density is pixels per unit of length, and its spread is zero at one scale", async () => {
  const { metrics } = await checkUvs(
    await writeGlb(scratchFolder(), "plane", [quad([0, 0, 0], 2, [0, 0], [0.5, 0.5])]),
    {},
    { textureSize: { width: 256, height: 256 }, paddingPx: 0 },
  );
  near(metrics.texelDensityMean, 64, 1e-4);
  near(metrics.texelDensityMin, 64, 1e-4);
  near(metrics.texelDensitySpread, 0, 1e-6);
});

test("two parts at different scales spread the texel density", async () => {
  const dense = quad([0, 0, 0], 1, [0, 0], [0.4, 0.4]);
  const sparse = quad([5, 0, 0], 1, [0.5, 0.5], [0.1, 0.1]);
  const result = await checkUvs(
    await writeGlb(scratchFolder(), "scales", [dense, sparse]),
    { maxTexelDensitySpread: 0.1, minTexelDensity: 30 },
    { textureSize: { width: 100, height: 100 }, paddingPx: 0 },
  );
  near(result.metrics.texelDensityMax, 40, 1e-4);
  near(result.metrics.texelDensityMin, 10, 1e-4);
  near(result.metrics.texelDensityMean, 25, 1e-4);
  near(result.metrics.texelDensitySpread, 0.6, 1e-4);
  assert.deepEqual(
    result.verdicts
      .filter((verdict) => !verdict.passed)
      .map((verdict) => verdict.name)
      .sort(),
    ["maxTexelDensitySpread", "minTexelDensity"],
  );
});

test("two overlapping UV islands are reported as overlapping", async () => {
  const first = quad([0, 0, 0], 1, [0.1, 0.1], [0.4, 0.4]);
  const second = quad([5, 0, 0], 1, [0.3, 0.3], [0.4, 0.4]);
  const result = await checkUvs(
    await writeGlb(scratchFolder(), "overlap", [first, second]),
    { maxOverlapPixels: 0, maxOverlappingIslandPairs: 0 },
    TEXTURE_64,
  );
  assert.equal(result.passed, false);
  assert.deepEqual(
    [result.metrics.islands, result.metrics.overlappingIslandPairs, result.metrics.overlapPixels],
    [2, 1, 169],
  );
  assert.deepEqual(result.metrics.overlaps, [{ islands: [0, 1], pixels: 169 }]);
});

test("islands closer than the padding are reported, and islands at the padding are not", async () => {
  const first = quad([0, 0, 0], 1, [0, 0], [0.25, 0.25]);
  const second = quad([5, 0, 0], 1, [0.25 + 2 / 64, 0], [0.25, 0.25]);
  const file = await writeGlb(scratchFolder(), "padding", [first, second]);
  const tight = await checkUvs(file, { maxIslandPairsWithinPadding: 0 }, { ...TEXTURE_64, paddingPx: 4 });
  assert.equal(tight.passed, false);
  assert.deepEqual(tight.metrics.closeIslands, [{ islands: [0, 1], gapPx: 2 }]);
  assert.deepEqual(
    [tight.metrics.islandPairsWithinPadding, tight.metrics.minIslandGapPx, tight.metrics.overlapPixels],
    [1, 2, 0],
  );
  const enough = await checkUvs(file, { maxIslandPairsWithinPadding: 0 }, { ...TEXTURE_64, paddingPx: 2 });
  assert.equal(enough.passed, true);
  assert.deepEqual([enough.metrics.islandPairsWithinPadding, enough.metrics.minIslandGapPx], [0, null]);
});

test("a mesh with no UVs cannot be measured, so a UV threshold fails on it", async () => {
  const result = await checkUvs(
    await writeGlb(scratchFolder(), "bare", [grid(2, { withUvs: false })]),
    { maxStretchL2: 2, maxUnmappedTriangles: 0 },
    TEXTURE_64,
  );
  assert.deepEqual([result.metrics.unmappedTriangles, result.metrics.stretchL2], [8, null]);
  assert.deepEqual(
    result.verdicts.map((verdict) => verdict.passed),
    [false, false],
  );
});

test("triangles squeezed to one point of the texture are counted, not measured", async () => {
  const swatch = quad([0, 0, 0], 1, [0.5, 0.5], [0, 0]);
  const { metrics } = await checkUvs(await writeGlb(scratchFolder(), "swatch", [swatch]), {}, TEXTURE_64);
  assert.deepEqual([metrics.zeroAreaUvTriangles, metrics.stretchL2, metrics.texelDensityMean], [2, null, null]);
});

function triangle(z: number, uvs: Shape["uvs"]): Shape {
  return {
    positions: [
      [0, 0, z],
      [1, 0, z],
      [0, 1, z],
    ],
    triangles: [[0, 1, 2]],
    ...(uvs ? { uvs } : {}),
  };
}

test("two islands that share only an edge do not overlap", async () => {
  const lower = triangle(0, [
    [0, 0],
    [0.5, 0],
    [0.5, 0.5],
  ]);
  const upper = triangle(3, [
    [0, 0],
    [0.5, 0.5],
    [0, 0.5],
  ]);
  const { metrics } = await checkUvs(await writeGlb(scratchFolder(), "abutting", [lower, upper]), {}, TEXTURE_64);
  assert.deepEqual([metrics.islands, metrics.overlapPixels, metrics.overlappingIslandPairs], [2, 0, 0]);
});

test("three islands stacked on one place are three overlapping pairs", async () => {
  const stacked = [0, 3, 6].map((z) => quad([0, 0, z], 1, [0.25, 0.25], [0.25, 0.25]));
  const { metrics } = await checkUvs(await writeGlb(scratchFolder(), "stacked", stacked), {}, TEXTURE_64);
  assert.deepEqual([metrics.islands, metrics.overlapPixels, metrics.overlappingIslandPairs], [3, 256, 3]);
  assert.deepEqual(metrics.overlaps, [
    { islands: [0, 1], pixels: 256 },
    { islands: [0, 2], pixels: 256 },
    { islands: [1, 2], pixels: 256 },
  ]);
});

test("triangles with UVs outside 0 to 1 are counted", async () => {
  const result = await checkUvs(
    await writeGlb(scratchFolder(), "tiled", [quad([0, 0, 0], 1, [1.1, 0], [0.4, 0.4])]),
    { maxUvTrianglesOutsideUnitSquare: 0 },
    TEXTURE_64,
  );
  assert.deepEqual([result.metrics.uvTrianglesOutsideUnitSquare, result.passed], [2, false]);
});

test("a texture too large to draw, or a negative padding, is refused", async () => {
  const file = await writeGlb(scratchFolder(), "cube", [cube()]);
  await assert.rejects(
    checkUvs(file, {}, { textureSize: { width: 100000, height: 100000 }, paddingPx: 2 }),
    (error: unknown) => error instanceof CheckError && /100000x100000.*8192/.test(error.message),
  );
  await assert.rejects(checkUvs(file, {}, { textureSize: { width: 64, height: 0 }, paddingPx: 2 }), CheckError);
  await assert.rejects(checkUvs(file, {}, { textureSize: { width: 64, height: 64 }, paddingPx: -1 }), CheckError);
});

test("a mirrored island that touches another along an edge does not overlap it", async () => {
  const lower = triangle(0, [
    [0, 0],
    [0.5, 0],
    [0.5, 0.5],
  ]);
  const mirrored = triangle(3, [
    [0, 0],
    [0, 0.5],
    [0.5, 0.5],
  ]);
  const { metrics } = await checkUvs(await writeGlb(scratchFolder(), "mirrored", [lower, mirrored]), {}, TEXTURE_64);
  assert.deepEqual([metrics.islands, metrics.overlapPixels, metrics.overlappingIslandPairs], [2, 0, 0]);
});

test("five islands stacked on one place are ten overlapping pairs", async () => {
  const stacked = [0, 3, 6, 9, 12].map((z) => quad([0, 0, z], 1, [0, 0], [1, 1]));
  const { metrics } = await checkUvs(
    await writeGlb(scratchFolder(), "stacked", stacked),
    {},
    { textureSize: { width: 256, height: 256 }, paddingPx: 0 },
  );
  assert.deepEqual([metrics.overlapPixels, metrics.overlappingIslandPairs], [256 * 256, 10]);
  assert.ok(metrics.overlaps.every((pair) => pair.pixels === 256 * 256));
});

test("a padding wider than the texture is searched no further than the texture", async () => {
  const first = quad([0, 0, 0], 1, [0, 0], [0.25, 0.25]);
  const second = quad([5, 0, 0], 1, [0.75, 0.75], [0.25, 0.25]);
  const { metrics } = await checkUvs(
    await writeGlb(scratchFolder(), "far", [first, second]),
    {},
    { ...TEXTURE_64, paddingPx: 1e7 },
  );
  assert.deepEqual(metrics.closeIslands, [{ islands: [0, 1], gapPx: 32 }]);
});

test("a UV that is not a number is refused", async () => {
  const broken = triangle(0, [
    [0, 0],
    [Infinity, 0.5],
    [Infinity, 0.5],
  ]);
  await assert.rejects(
    checkUvs(await writeGlb(scratchFolder(), "broken", [broken]), {}, TEXTURE_64),
    (error: unknown) => error instanceof ModelError && /TEXCOORD_0/.test(error.message),
  );
});

test("a sixth island on one place is paired with the first four, and a fold is counted once", async () => {
  const flat = [0, 3, 6, 9, 12].map((z) => quad([0, 0, z], 1, [0, 0], [1, 1]));
  const folded: Shape = {
    positions: [
      [0, 0, 15],
      [1, 0, 15],
      [1, 1, 15],
      [2, 0, 15],
    ],
    uvs: [
      [0, 0],
      [1, 0],
      [1, 1],
      [1, 0],
    ],
    triangles: [
      [0, 1, 2],
      [0, 2, 3],
    ],
  };
  const { metrics } = await checkUvs(await writeGlb(scratchFolder(), "six", [...flat, folded]), {}, TEXTURE_64);
  assert.deepEqual([metrics.islands, metrics.overlapPixels, metrics.overlappingIslandPairs], [6, 64 * 64, 14]);
  assert.deepEqual(
    metrics.overlaps.filter((pair) => pair.islands[1] === 5).map((pair) => pair.pixels),
    [2016, 2016, 2016, 2016],
  );
});

test("a model with no triangle fails every UV threshold, since nothing on it can be measured", async () => {
  const points = await writeGlb(scratchFolder(), "points", [
    {
      positions: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      triangles: [],
      uvs: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
    },
  ]);
  const result = await checkUvs(points, { maxOverlapPixels: 0, maxUnmappedTriangles: 0 }, TEXTURE_64);
  assert.deepEqual(
    result.verdicts.map((verdict) => [verdict.name, verdict.passed]),
    [
      ["maxOverlapPixels", false],
      ["maxUnmappedTriangles", false],
    ],
  );
});
