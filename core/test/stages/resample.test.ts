import assert from "node:assert/strict";
import { test } from "node:test";
import { BICUBIC, BILINEAR, resample } from "../../src/stages/cutout/resample.ts";

const WIDTH = 6;
const HEIGHT = 4;
const picture = {
  width: WIDTH,
  height: HEIGHT,
  channels: 1,
  data: Uint8Array.from(
    { length: WIDTH * HEIGHT },
    (_, pixel) => ((pixel % WIDTH) * 37 + Math.floor(pixel / WIDTH) * 91) % 256,
  ),
};

const PILLOW_13_BILINEAR_3X2 = [86, 126, 140, 109, 95, 132];
const PILLOW_13_BICUBIC_9X7 = [
  0, 8, 36, 61, 86, 110, 134, 174, 201, 23, 38, 68, 101, 127, 152, 181, 158, 128, 82, 99, 128, 159, 185, 212, 249, 128,
  11, 150, 176, 178, 94, 93, 127, 159, 102, 43, 175, 207, 190, 24, 2, 42, 67, 99, 120, 68, 90, 103, 62, 71, 100, 125,
  158, 181, 2, 18, 49, 90, 118, 141, 166, 194, 211,
];

test("shrinking with the bilinear filter gives the pixels Pillow gives, as the PyTorch stage prepares its input", () => {
  assert.deepEqual([...resample(picture, 3, 2, BILINEAR).data], PILLOW_13_BILINEAR_3X2);
});

test("growing with the bicubic filter gives the pixels Pillow gives, as the PyTorch stage sizes its matte", () => {
  assert.deepEqual([...resample(picture, 9, 7, BICUBIC).data], PILLOW_13_BICUBIC_9X7);
});

const PILLOW_13_BICUBIC_9X2 = [61, 80, 102, 104, 123, 151, 181, 140, 95, 100, 124, 131, 67, 70, 103, 129, 138, 139];
const PILLOW_13_BILINEAR_3X7 = [
  26, 93, 159, 59, 126, 152, 111, 178, 141, 145, 118, 113, 163, 55, 91, 89, 89, 143, 43, 110, 176,
];

test("growing one side while shrinking the other gives the pixels Pillow gives, whichever side shrinks", () => {
  assert.deepEqual([...resample(picture, 9, 2, BICUBIC).data], PILLOW_13_BICUBIC_9X2);
  assert.deepEqual([...resample(picture, 3, 7, BILINEAR).data], PILLOW_13_BILINEAR_3X7);
});
