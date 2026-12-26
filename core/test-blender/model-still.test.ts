import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { decode } from "fast-png";
import { failureOf, isStillMade, makeStill, stillFile } from "../src/model-still.ts";
import { sha256Of } from "../src/references/library.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../test/mesh/shapes.ts";
import { tempDir } from "../test/runner/support.ts";

let model: { sha256: string; file: string };
const DARK_GREY = 48;
const NEAR_WHITE = 235;
const DARK_BRIGHTNESS_FLOOR = 70;
const LIGHT_BRIGHTNESS_CEILING = 245;
const LEAST_COVERED_SHARE = 0.7;
const BURNT_OUT = 255;

const hashed = (file: string) => ({ file, sha256: sha256Of(readFileSync(file)) });

before(async () => {
  process.env.XDG_CACHE_HOME = tempDir("still-cache");
  model = hashed(await writeGlb(scratchFolder(), "anvil", [cube()]));
});

test("a model is drawn once, on a transparent ground, and its file is left as it was", async () => {
  const before = readFileSync(model.file);
  assert.deepEqual(await Promise.all([makeStill(model), makeStill(model)]), [undefined, undefined]);
  assert.ok(isStillMade(model.sha256));
  const { width, height, channels, data } = decode(readFileSync(stillFile(model.sha256)));
  assert.deepEqual([width, height, channels], [640, 640, 4]);
  const alphaAt = (x: number, y: number) => data[(y * width + x) * 4 + 3];
  assert.deepEqual([alphaAt(2, 2), alphaAt(320, 320)], [0, 255]);
  assert.deepEqual(readFileSync(model.file), before);
  const drawnAt = statSync(stillFile(model.sha256)).mtimeMs;
  await makeStill(model);
  assert.equal(statSync(stillFile(model.sha256)).mtimeMs, drawnAt);
  assert.deepEqual(readdirSync(join(process.env.XDG_CACHE_HOME ?? "", "thurcast", "model-still-jobs")), []);
});

async function stillOfABox(name: string, grey: number) {
  const folder = scratchFolder();
  const baseColourPng = readFileSync(writePng(folder, name, 8, 8, () => [grey, grey, grey, 255]));
  const box = hashed(await writeGlb(folder, name, [{ ...cube(), baseColourPng }]));
  assert.equal(await makeStill(box), undefined);
  const { width, height, data } = decode(readFileSync(stillFile(box.sha256)));
  const brightness: number[] = [];
  const [columns, rows] = [new Set<number>(), new Set<number>()];
  for (let pixel = 0; pixel < width * height; pixel++) {
    const [red = 0, green = 0, blue = 0, alpha = 0] = data.subarray(pixel * 4, pixel * 4 + 4);
    if (alpha < BURNT_OUT) continue;
    brightness.push((red + green + blue) / 3);
    columns.add(pixel % width);
    rows.add(Math.floor(pixel / width));
  }
  return {
    mean: brightness.reduce((sum, each) => sum + each, 0) / brightness.length,
    brightest: brightness.reduce((most, each) => Math.max(most, each), 0),
    covered: brightness.length / (width * height),
    longestSide: Math.max(columns.size / width, rows.size / height),
  };
}

test("a dark model is lit well enough to see, and fills the frame", async () => {
  const { mean, covered, longestSide } = await stillOfABox("dark-box", DARK_GREY);
  assert.ok(mean >= DARK_BRIGHTNESS_FLOOR, `its mean brightness is ${mean.toFixed(1)}`);
  assert.ok(covered >= LEAST_COVERED_SHARE, `it covers ${covered.toFixed(2)} of the frame`);
  assert.ok(longestSide > 0.9 && longestSide < 1, `its longest side is ${longestSide.toFixed(2)} of the frame`);
});

test("a light model does not burn out", async () => {
  const { mean, brightest } = await stillOfABox("light-box", NEAR_WHITE);
  assert.ok(mean <= LIGHT_BRIGHTNESS_CEILING, `its mean brightness is ${mean.toFixed(1)}`);
  assert.ok(brightest < BURNT_OUT, `its brightest pixel is ${brightest}`);
});

test("a model coloured only at its vertices is drawn in its colour", async () => {
  const green = hashed(await writeGlb(scratchFolder(), "green-box", [{ ...cube(), vertexColour: [0, 0.6, 0] }]));
  assert.equal(await makeStill(green), undefined);
  const { data } = decode(readFileSync(stillFile(green.sha256)));
  const [red = 255, greenest = 0] = data.subarray((320 * 640 + 320) * 4);
  assert.ok(greenest > 100 && red < 40, `its middle is ${red}, ${greenest}`);
});

test("a file Blender cannot open says why, and is tried again only once it has changed", async () => {
  const good = readFileSync(model.file);
  const broken = { ...model, file: join(scratchFolder(), "broken.glb") };
  rmSync(stillFile(model.sha256));
  writeFileSync(broken.file, "a glb in name only");
  const why = await makeStill(broken);
  assert.match(why ?? "", /^Blender could not draw the model: /);
  assert.equal(failureOf(broken), why);
  assert.equal(await makeStill(broken), why);
  writeFileSync(broken.file, good);
  assert.equal(failureOf(broken), undefined);
  assert.equal(await makeStill(broken), undefined);
  assert.ok(isStillMade(broken.sha256));
});
