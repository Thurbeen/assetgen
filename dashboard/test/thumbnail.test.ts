import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { decodePng, thumbnail } from "../src/thumbnail.ts";

const SUB_FILTER = 1;
const UP_FILTER = 2;

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length, 0);
  frame.writeUInt32BE(crc32(body), 4);
  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
}

function png(width: number, height: number, channels: 3 | 4, filter: number, pixel: (x: number, y: number) => number[], options: { depth?: number; interlace?: number } = {}): Buffer {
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
      const predicted = filter === SUB_FILTER ? left : filter === UP_FILTER ? up : 0;
      rows[y * (stride + 1) + 1 + i] = (raw[y * stride + i] - predicted) & 255;
    }
  }
  const half = Math.ceil(rows.length / 2);
  const packed = deflateSync(rows);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", packed.subarray(0, half)), chunk("IDAT", packed.subarray(half)), chunk("IEND", Buffer.alloc(0))]);
}

const leftRedRightBlue = (x: number) => (x < 8 ? [200, 0, 0] : [0, 0, 100]);

test("a thumbnail is a smaller PNG whose pixels average the ones they cover", () => {
  for (const filter of [0, SUB_FILTER, UP_FILTER]) {
    const small = decodePng(thumbnail(png(16, 8, 3, filter, leftRedRightBlue), 4));
    assert.deepEqual([small?.width, small?.height, small?.channels], [4, 2, 3], `filter ${filter}`);
    assert.deepEqual([...(small?.pixels ?? [])].slice(0, 12), [200, 0, 0, 200, 0, 0, 0, 0, 100, 0, 0, 100], `filter ${filter}`);
  }
  const chequered = decodePng(thumbnail(png(4, 4, 4, 0, (x, y) => ((x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255])), 2));
  assert.deepEqual([...(chequered?.pixels ?? [])].slice(0, 4), [128, 128, 128, 255]);
});

test("an image the thumbnailer cannot shrink is served as it is", () => {
  const tiny = png(4, 4, 3, 0, () => [9, 9, 9]);
  assert.equal(thumbnail(tiny, 8), tiny, "already small enough");
  for (const odd of [Buffer.from("\x89PNG fixture", "latin1"), Buffer.alloc(0), png(16, 16, 3, 0, () => [1, 2, 3], { depth: 16 }), png(16, 16, 3, 0, () => [1, 2, 3], { interlace: 1 })]) {
    assert.equal(thumbnail(odd, 4), odd);
  }
  const truncated = png(16, 16, 3, 0, () => [1, 2, 3]).subarray(0, 60);
  assert.equal(thumbnail(truncated, 4), truncated);
});
