import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMesh, type CheckResult, type MeshThresholds } from "../../src/mesh/index.ts";
import { cube, cubeWithFinOnAnEdge, cubeWithFlippedTopFace, cubeWithoutTopFace, cubeWithZeroAreaTriangle, quad, scratchFolder, writeGlb } from "./shapes.ts";

const STRICT: MeshThresholds = {
  maxNonManifoldEdges: 0,
  maxBoundaryEdges: 0,
  maxInconsistentEdges: 0,
  maxDegenerateTriangles: 0,
  maxTriangles: 16,
  maxSymmetryRelativeError: 1e-6,
  maxParts: 1,
  maxMaterials: 1,
  maxPrimitives: 1,
};

function failed(result: CheckResult<unknown>): string[] {
  return result.verdicts.filter((verdict) => !verdict.passed).map((verdict) => verdict.name);
}

test("a closed cube passes every mesh check", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "cube", [cube()]), STRICT);
  assert.deepEqual(failed(result), []);
  assert.equal(result.passed, true);
  assert.equal(result.verdicts.length, Object.keys(STRICT).length);
  const { metrics } = result;
  assert.deepEqual(
    [metrics.triangles, metrics.vertices, metrics.weldedVertices, metrics.parts, metrics.materials, metrics.primitives, metrics.meshNodes],
    [12, 24, 8, 1, 1, 1, 1],
  );
  assert.deepEqual([metrics.nonManifoldEdges, metrics.boundaryEdges, metrics.inconsistentEdges, metrics.degenerateTriangles], [0, 0, 0, 0]);
  assert.equal(metrics.symmetryMaxError, 0);
  assert.deepEqual(metrics.manifold3d, { status: "NoError", agrees: true });
});

test("a cube with a face removed fails only the boundary check", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "open", [cubeWithoutTopFace()]), STRICT);
  assert.deepEqual(failed(result), ["maxBoundaryEdges"]);
  assert.equal(result.passed, false);
  assert.equal(result.metrics.boundaryEdges, 4);
  assert.deepEqual(result.metrics.manifold3d, { status: "NotManifold", agrees: true });
});

test("a cube with one flipped face fails only the winding check", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "flipped", [cubeWithFlippedTopFace()]), STRICT);
  assert.deepEqual(failed(result), ["maxInconsistentEdges"]);
  assert.equal(result.metrics.inconsistentEdges, 4);
  assert.deepEqual(result.metrics.manifold3d, { status: "NotManifold", agrees: true });
});

test("an edge shared by three faces fails the non-manifold check", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "fin", [cubeWithFinOnAnEdge()]), STRICT);
  assert.ok(failed(result).includes("maxNonManifoldEdges"), failed(result).join(","));
  assert.equal(result.metrics.nonManifoldEdges, 1);
  assert.equal(result.metrics.boundaryEdges, 2);
  assert.equal(result.metrics.manifold3d.agrees, true);
});

test("a zero-area triangle fails only the degenerate check", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "degenerate", [cubeWithZeroAreaTriangle()]), STRICT);
  assert.deepEqual(failed(result), ["maxDegenerateTriangles"]);
  assert.equal(result.metrics.degenerateTriangles, 1);
  assert.equal(result.metrics.triangles, 13);
});

test("three points on one line are a degenerate triangle too", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "sliver", [{ positions: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], triangles: [[0, 1, 2]] }]));
  assert.equal(result.metrics.degenerateTriangles, 1);
});

test("a mesh over its triangle budget fails the budget check and names the count and the budget", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "cube", [cube()]), { ...STRICT, maxTriangles: 8 });
  assert.deepEqual(failed(result), ["maxTriangles"]);
  const verdict = result.verdicts.find((candidate) => candidate.name === "maxTriangles");
  assert.deepEqual([verdict?.value, verdict?.limit], [12, 8]);
  assert.match(verdict?.message ?? "", /\b12\b.*\b8\b/);
});

test("a check with no threshold reports its metrics and passes", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "open", [cubeWithoutTopFace()]));
  assert.deepEqual([result.passed, result.verdicts.length, result.metrics.boundaryEdges], [true, 0, 4]);
});

test("a shape that is not mirrored across the plane reports the distance to its mirror image", async () => {
  const lopsided = cube();
  lopsided.positions = lopsided.positions.map(([x, y, z]) => [x > 0 ? x + 0.5 : x, y, z]);
  const result = await checkMesh(await writeGlb(scratchFolder(), "lopsided", [lopsided]), STRICT);
  assert.deepEqual(failed(result), ["maxSymmetryRelativeError"]);
  assert.ok(Math.abs(result.metrics.symmetryMaxError - 0.5) < 1e-6, String(result.metrics.symmetryMaxError));
  const centred = await checkMesh(await writeGlb(scratchFolder(), "lopsided", [lopsided]), STRICT, { symmetryPlaneX: 0.25 });
  assert.deepEqual(failed(centred), []);
});

test("parts, materials and primitives are counted", async () => {
  const left = { ...quad([-2, 0, 0], 1, [0, 0], [0.2, 0.2]), material: "cloth" };
  const right = { ...quad([1, 0, 0], 1, [0.5, 0], [0.2, 0.2]), material: "metal" };
  const result = await checkMesh(await writeGlb(scratchFolder(), "two", [left, right]), { maxParts: 1, maxMaterials: 1, maxPrimitives: 1 });
  assert.deepEqual(failed(result), ["maxParts", "maxMaterials", "maxPrimitives"]);
  assert.deepEqual([result.metrics.parts, result.metrics.materials, result.metrics.primitives], [2, 2, 2]);
});
