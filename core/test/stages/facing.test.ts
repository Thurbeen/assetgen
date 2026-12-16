import assert from "node:assert/strict";
import { test } from "node:test";
import { facesOpposite, silhouette } from "../../src/workers/klein/facing.ts";
import { figure, pattern } from "./pictures.ts";

test("a left view and a right view that face opposite edges face opposite ways", () => {
  assert.equal(facesOpposite(figure("left"), figure("right")), true);
  assert.equal(facesOpposite(figure("right"), figure("left")), true);
});

test("two views that face the same edge do not face opposite ways", () => {
  assert.equal(facesOpposite(figure("left"), figure("left")), false);
  assert.equal(facesOpposite(figure("right"), figure("right")), false);
});

test("two views with no facing at all do not count as opposite", () => {
  assert.equal(facesOpposite(figure("front"), figure("front")), false);
});

const PILLOW_13_SILHOUETTE_ROW_SUMS = [
  54, 52, 47, 44, 48, 47, 47, 50, 46, 46, 46, 47, 51, 48, 48, 46, 53, 48, 48, 45, 49, 51, 50, 52, 45, 47, 48, 45, 49,
  45, 44, 41, 44, 42, 40, 42, 44, 41, 41, 42, 46, 51, 47, 52, 50, 49, 45, 51, 52, 49, 52, 52, 48, 45, 50, 45, 51, 52,
  50, 46, 47, 47, 43, 43, 46, 50, 45, 47, 48, 49, 43, 47, 51, 55, 54, 50, 50, 46, 43, 48, 43, 47, 48, 45, 48, 46, 50,
  47, 48, 49, 46, 45, 50, 51, 51, 50, 48, 50, 50, 57, 45, 50, 56, 56, 56, 53, 49, 49, 48, 48, 47, 42, 48, 51, 49, 45,
  50, 50, 51, 63, 56, 52, 51, 56, 56, 55, 56, 53,
];

test("the silhouette is the one the Python stage takes with Pillow and NumPy", () => {
  const mask = silhouette(pattern());
  const rowSums = Array.from({ length: mask.height }, (_, y) =>
    mask.data.subarray(y * mask.width, (y + 1) * mask.width).reduce((sum, value) => sum + value, 0),
  );
  assert.deepEqual(rowSums, PILLOW_13_SILHOUETTE_ROW_SUMS);
});
