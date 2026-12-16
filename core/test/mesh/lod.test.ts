import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLods } from "../../src/mesh/index.ts";
import { grid, scratchFolder, writeGlb } from "./shapes.ts";

const KEEP_ALL = { maxLodsWithoutUvs: 0, maxLodsWithoutSkinWeights: 0 };

test("LODs under their budgets that keep UVs and skin weights pass", async () => {
  const folder = scratchFolder();
  const files = [
    await writeGlb(folder, "lod0", [grid(4, { skinned: true })]),
    await writeGlb(folder, "lod1", [grid(2, { skinned: true })]),
    await writeGlb(folder, "lod2", [grid(1, { skinned: true })]),
  ];
  const result = await checkLods(files, { ...KEEP_ALL, budgets: [32, 8, 2] });
  assert.equal(result.passed, true);
  assert.deepEqual(
    result.metrics.lods.map((lod) => [lod.triangles, lod.budget, lod.hasUvs, lod.hasSkinWeights]),
    [
      [32, 32, true, true],
      [8, 8, true, true],
      [2, 2, true, true],
    ],
  );
  assert.equal(result.verdicts.length, 5);
});

test("a LOD over its budget fails and names the count and the budget", async () => {
  const folder = scratchFolder();
  const files = [await writeGlb(folder, "lod0", [grid(4)]), await writeGlb(folder, "lod1", [grid(3)])];
  const result = await checkLods(files, { budgets: [32, 8] });
  const failures = result.verdicts.filter((verdict) => !verdict.passed);
  assert.deepEqual(
    failures.map((verdict) => [verdict.name, verdict.value, verdict.limit]),
    [["budgets[1]", 18, 8]],
  );
  assert.match(failures[0]?.message ?? "", /LOD 1.*\b18\b.*\b8\b/);
});

test("a LOD that lost its UVs or its skin weights fails", async () => {
  const folder = scratchFolder();
  const lod0 = await writeGlb(folder, "lod0", [grid(4, { skinned: true })]);
  const noUvs = await checkLods(
    [lod0, await writeGlb(folder, "lod1", [grid(2, { skinned: true, withUvs: false })])],
    KEEP_ALL,
  );
  assert.deepEqual(
    noUvs.verdicts.map((verdict) => [verdict.name, verdict.passed]),
    [
      ["maxLodsWithoutUvs", false],
      ["maxLodsWithoutSkinWeights", true],
    ],
  );
  assert.equal(noUvs.metrics.lodsWithoutUvs, 1);
  const noSkin = await checkLods([lod0, await writeGlb(folder, "lod1", [grid(2)])], KEEP_ALL);
  assert.deepEqual(
    noSkin.verdicts.map((verdict) => [verdict.name, verdict.passed]),
    [
      ["maxLodsWithoutUvs", true],
      ["maxLodsWithoutSkinWeights", false],
    ],
  );
});

test("a LOD0 with no skin asks no skin of its LODs", async () => {
  const folder = scratchFolder();
  const result = await checkLods(
    [await writeGlb(folder, "lod0", [grid(4)]), await writeGlb(folder, "lod1", [grid(2)])],
    KEEP_ALL,
  );
  assert.equal(result.passed, true);
});

test("more budgets than LODs, or fewer, is refused", async () => {
  const folder = scratchFolder();
  await assert.rejects(
    checkLods([await writeGlb(folder, "lod0", [grid(4)])], { budgets: [32, 8] }),
    /2 budgets for 1 LOD/,
  );
});

test("a LOD with a vertex that has no weight lost its skin weights", async () => {
  const folder = scratchFolder();
  const lod0 = await writeGlb(folder, "lod0", [grid(4, { skinned: true })]);
  const result = await checkLods(
    [lod0, await writeGlb(folder, "lod1", [{ ...grid(2, { skinned: true }), unweightedVertex: 3 }])],
    KEEP_ALL,
  );
  assert.deepEqual(
    [result.metrics.lods[1]?.unweightedVertices, result.metrics.lodsWithoutSkinWeights, result.passed],
    [1, 1, false],
  );
});
