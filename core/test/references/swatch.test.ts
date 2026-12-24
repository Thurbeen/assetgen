import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { swatchOf, TILES_ACROSS } from "../../src/references/swatch.ts";
import { tempDir } from "../runner/support.ts";

for (const [name, across, down] of [
  ["square", TILES_ACROSS, TILES_ACROSS],
  ["portrait", TILES_ACROSS, TILES_ACROSS + 2],
  ["landscape", TILES_ACROSS + 5, TILES_ACROSS],
] as const)
  test(`a ${name} swatch keeps every tile and no two that touched, so no figure survives in it`, async () => {
    const side = 4;
    const [width, height] = [across * side, down * side];
    const numbered = Uint8Array.from(
      { length: width * height },
      (_, at) => Math.floor(at / width / side) * across + Math.floor((at % width) / side),
    );
    const path = join(tempDir("swatch"), "tiles.png");
    writeFileSync(
      path,
      await sharp(numbered, { raw: { width, height, channels: 1 } })
        .png()
        .toBuffer(),
    );
    const { data, info } = await sharp(await swatchOf(path))
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [width, height]);
    const tile = (x: number, y: number) => data[(y * side * width + x * side) * info.channels] as number;
    const tiles = Array.from({ length: across * down }, (_, at) => tile(at % across, Math.floor(at / across)));
    assert.equal(new Set(tiles).size, across * down);
    const touched = tiles.filter((from, at) => {
      const [right, below] = [tiles[at + 1], tiles[at + across]];
      const isRowEnd = at % across === across - 1;
      return (!isRowEnd && Math.abs((right ?? -9) - from) === 1) || Math.abs((below ?? -999) - from) === across;
    });
    assert.deepEqual(touched, []);
  });
