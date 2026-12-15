import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CheckError, checkMesh, type CheckResult, type MeshThresholds, ModelError } from "../../src/mesh/index.ts";
import { type Shape, cube, cubeWithFinOnAnEdge, cubeWithFlippedTopFace, cubeWithoutTopFace, cubeWithZeroAreaTriangle, quad, scratchFolder, writeGlb } from "./shapes.ts";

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
  assert.deepEqual(failed(result), ["maxNonManifoldEdges", "maxBoundaryEdges", "maxSymmetryRelativeError"]);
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

test("a node's translation and scale move the mesh before it is measured", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "placed", [cube()], { translation: [5, 0, 0], scale: [2, 1, 1] }), STRICT, { symmetryPlaneX: 5 });
  assert.deepEqual(failed(result), []);
  assert.deepEqual([result.metrics.boundsMin, result.metrics.boundsMax], [[3, -1, -1], [7, 1, 1]]);
});

test("a mirror plane far from the mesh reports the exact distance to the mirror image", async () => {
  const { metrics } = await checkMesh(await writeGlb(scratchFolder(), "cube", [cube()]), {}, { symmetryPlaneX: 5 });
  assert.deepEqual([metrics.symmetryMaxError, metrics.symmetryMeanError], [10, 9]);
});

test("a primitive with no index list is read three vertices to a triangle", async () => {
  const result = await checkMesh(await writeGlb(scratchFolder(), "soup", [{ ...cube(), withoutIndices: true }]), STRICT);
  assert.deepEqual(failed(result), []);
  assert.deepEqual([result.metrics.triangles, result.metrics.vertices, result.metrics.weldedVertices], [12, 36, 8]);
});

test("a weld tolerance closes a seam whose two sides are a hair apart", async () => {
  const cracked = cube();
  const [x = 0, y = 0, z = 0] = cracked.positions[0] ?? [];
  cracked.positions[0] = [x, y + 1e-5, z];
  const file = await writeGlb(scratchFolder(), "cracked", [cracked]);
  assert.ok((await checkMesh(file)).metrics.boundaryEdges > 0);
  assert.equal((await checkMesh(file, {}, { weldTolerance: 1e-3 })).metrics.boundaryEdges, 0);
  await assert.rejects(checkMesh(file, {}, { weldTolerance: -1 }), CheckError);
});

test("two closed shells that touch along an edge: our pass reports the edge, manifold-3d accepts the mesh", async () => {
  const second = cube();
  second.positions = second.positions.map(([x, y, z]) => [x + 2, y + 2, z]);
  const { metrics } = await checkMesh(await writeGlb(scratchFolder(), "touching", [cube(), second]));
  assert.deepEqual([metrics.nonManifoldEdges, metrics.boundaryEdges, metrics.parts], [1, 0, 1]);
  assert.deepEqual(metrics.manifold3d, { status: "NoError", agrees: false });
});

test("a model that requires an extension, or indexes a vertex it does not have, is refused", async () => {
  const folder = scratchFolder();
  const compressed = join(folder, "compressed.gltf");
  writeFileSync(compressed, JSON.stringify({ asset: { version: "2.0" }, extensionsUsed: ["KHR_draco_mesh_compression"], extensionsRequired: ["KHR_draco_mesh_compression"] }));
  await assert.rejects(checkMesh(compressed), (error: unknown) => error instanceof ModelError && /KHR_draco_mesh_compression/.test(error.message));
  const broken: Shape = { positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], triangles: [[0, 1, 7]] };
  await assert.rejects(checkMesh(await writeGlb(folder, "broken", [broken])), (error: unknown) => error instanceof ModelError && /vertex 7/.test(error.message));
});
