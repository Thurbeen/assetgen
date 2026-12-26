import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { decodePng, thumbnail } from "../src/thumbnail.ts";

const SUB_FILTER = 1;
const UP_FILTER = 2;
const AVERAGE_FILTER = 3;
const PAETH_FILTER = 4;

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distances = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - upLeft)];
  return distances[0] <= distances[1] && distances[0] <= distances[2]
    ? left
    : distances[1] <= distances[2]
      ? up
      : upLeft;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length, 0);
  frame.writeUInt32BE(crc32(body), 4);
  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
}

function png(
  width: number,
  height: number,
  channels: 3 | 4,
  filter: number,
  pixel: (x: number, y: number) => number[],
  options: { depth?: number; interlace?: number } = {},
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([options.depth ?? 8, channels === 3 ? 2 : 6, 0, 0, options.interlace ?? 0], 8);
  const stride = width * channels;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * stride + x * channels);
  const rows = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    rows[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? raw[y * stride + i - channels] : 0;
      const up = y > 0 ? raw[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= channels ? raw[(y - 1) * stride + i - channels] : 0;
      const predicted =
        filter === SUB_FILTER
          ? left
          : filter === UP_FILTER
            ? up
            : filter === AVERAGE_FILTER
              ? (left + up) >> 1
              : filter === PAETH_FILTER
                ? paeth(left, up, upLeft)
                : 0;
      rows[y * (stride + 1) + 1 + i] = (raw[y * stride + i] - predicted) & 255;
    }
  }
  const half = Math.ceil(rows.length / 2);
  const packed = deflateSync(rows);
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", packed.subarray(0, half)),
    chunk("IDAT", packed.subarray(half)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const leftRedRightBlue = (x: number) => (x < 8 ? [200, 0, 0] : [0, 0, 100]);

test("a thumbnail is a smaller PNG whose pixels average the ones they cover", () => {
  for (const filter of [0, SUB_FILTER, UP_FILTER, AVERAGE_FILTER, PAETH_FILTER]) {
    const small = decodePng(thumbnail(png(16, 8, 3, filter, leftRedRightBlue), 4));
    assert.deepEqual([small?.width, small?.height, small?.channels], [4, 2, 3], `filter ${filter}`);
    assert.deepEqual(
      [...(small?.pixels ?? [])].slice(0, 12),
      [200, 0, 0, 200, 0, 0, 0, 0, 100, 0, 0, 100],
      `filter ${filter}`,
    );
  }
  const gradient = (x: number, y: number) => [(x * 7 + y * 3) & 255, (x * 5) & 255, (y * 11) & 255, 255];
  for (const filter of [AVERAGE_FILTER, PAETH_FILTER]) {
    const uneven = decodePng(thumbnail(png(37, 23, 4, filter, gradient), 12));
    assert.deepEqual([uneven?.width, uneven?.height], [12, 7], `filter ${filter}`);
    const expectedRed = Math.round(
      [0, 1, 2].flatMap((y) => [0, 1, 2].map((x) => gradient(x, y)[0])).reduce((a, b) => a + b) / 9,
    );
    assert.equal(uneven?.pixels[0], expectedRed, `filter ${filter}`);
  }
  const chequered = decodePng(
    thumbnail(
      png(4, 4, 4, 0, (x, y) => ((x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255])),
      2,
    ),
  );
  assert.deepEqual([...(chequered?.pixels ?? [])].slice(0, 4), [128, 128, 128, 255]);
});

test("an image the thumbnailer cannot shrink is served as it is", () => {
  const tiny = png(4, 4, 3, 0, () => [9, 9, 9]);
  assert.equal(thumbnail(tiny, 8), tiny, "already small enough");
  for (const odd of [
    Buffer.from("\x89PNG fixture", "latin1"),
    Buffer.alloc(0),
    png(16, 16, 3, 0, () => [1, 2, 3], { depth: 16 }),
    png(16, 16, 3, 0, () => [1, 2, 3], { interlace: 1 }),
  ]) {
    assert.equal(thumbnail(odd, 4), odd);
  }
  const flat = png(640, 3, 3, 0, () => [5, 5, 5]);
  assert.equal(thumbnail(flat, 160), flat, "a strip lower than the shrink factor would have no rows left");
  const claimsToBeHuge = png(8, 8, 3, 0, () => [5, 5, 5]);
  claimsToBeHuge.writeUInt32BE(60000, 16);
  claimsToBeHuge.writeUInt32BE(60000, 20);
  assert.equal(thumbnail(claimsToBeHuge, 160), claimsToBeHuge, "too many pixels to decode on the server");
  const truncated = png(16, 16, 3, 0, () => [1, 2, 3]).subarray(0, 60);
  assert.equal(thumbnail(truncated, 4), truncated);
});

test("the colour of a transparent pixel does not darken the edge of what is beside it", () => {
  const half = png(8, 4, 4, SUB_FILTER, (x) => (x % 4 === 1 ? [200, 100, 40, 255] : [0, 0, 0, 0]));
  const small = decodePng(thumbnail(half, 2));
  assert.deepEqual([...(small?.pixels ?? [])], [200, 100, 40, 64, 200, 100, 40, 64]);
});
