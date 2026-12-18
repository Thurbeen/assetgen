import assert from "node:assert/strict";
import { test } from "node:test";
import { checkQuads, fanTriangles, ObjError, parseObj } from "../../src/mesh/polygons.ts";

const QUAD_AND_TRIANGLE = "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv 2 0 0\nf 1 2 3 4\nf 2/1/1 5 3\n";

test("a mesh half quads, half triangles is not quad-dominant", () => {
  const checked = checkQuads(parseObj(QUAD_AND_TRIANGLE, "mixed.obj"), { minQuadFraction: 0.9 });
  assert.equal(checked.passed, false);
  assert.deepEqual(checked.metrics, { faces: 2, quads: 1, quadFraction: 0.5 });
  assert.equal(checked.verdicts[0]?.message, "the fraction of faces that are quads 0.5 is under minQuadFraction 0.9");
});

test("a face is split in a fan of triangles from its first corner", () => {
  assert.deepEqual(
    fanTriangles([
      [0, 1, 2, 3],
      [1, 4, 2],
    ]),
    [0, 1, 2, 0, 2, 3, 1, 4, 2],
  );
});

test("a face that names a missing vertex is refused", () => {
  assert.throws(() => parseObj("v 0 0 0\nf 1 2 3\n", "broken.obj"), ObjError);
});
