import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { decode, encode } from "fast-png";
import { failureOf, makeStill, type ModelFile, stillOf } from "../src/model-still.ts";
import { sha256Of } from "../src/references/library.ts";
import { cube, type Rgba, type Shape, scratchFolder, writeGlb, writePng } from "../test/mesh/shapes.ts";
import { tempDir } from "../test/runner/support.ts";

let model: { sha256: string; file: string };
const DARK_GREY = 48;
const MID_GREY = 90;
const NEAR_WHITE = 235;
const WHITE = 255;
const DARK_BRIGHTNESS_FLOOR = 70;
const LIGHT_BRIGHTNESS_CEILING = 245;
const LEAST_COVERED_SHARE = 0.7;
const BURNT_OUT = 255;

const stillFile = ({ sha256, file }: ModelFile) => stillOf(sha256, () => file)?.made ?? assert.fail("no still is made");
const hashed = (file: string) => ({ file, sha256: sha256Of(readFileSync(file)) });

before(async () => {
  process.env.XDG_CACHE_HOME = tempDir("still-cache");
  model = hashed(await writeGlb(scratchFolder(), "anvil", [cube()]));
});

test("a model is drawn once, on a transparent ground, and its file is left as it was", async () => {
  const before = readFileSync(model.file);
  assert.deepEqual(await Promise.all([makeStill(model), makeStill(model)]), [undefined, undefined]);
  assert.ok(stillOf(model.sha256, () => model.file));
  const { width, height, channels, data } = decode(readFileSync(stillFile(model)));
  assert.deepEqual([width, height, channels], [640, 640, 4]);
  const alphaAt = (x: number, y: number) => data[(y * width + x) * 4 + 3];
  assert.deepEqual([alphaAt(2, 2), alphaAt(320, 320)], [0, 255]);
  assert.deepEqual(readFileSync(model.file), before);
  const drawnAt = statSync(stillFile(model)).mtimeMs;
  await makeStill(model);
  assert.equal(statSync(stillFile(model)).mtimeMs, drawnAt);
  assert.deepEqual(readdirSync(join(process.env.XDG_CACHE_HOME ?? "", "thurcast", "model-still-jobs")), []);
});

const GLOW_PIXELS = 64;
const greyPixel = (grey: number): Rgba => [grey, grey, grey, 255];
const textureOf = (pixel: (x: number, y: number) => Rgba) =>
  readFileSync(writePng(scratchFolder(), "texture", GLOW_PIXELS, GLOW_PIXELS, pixel));
const patchOnTheFrontFace = (x: number, y: number) => greyPixel(x >= 48 && x < 52 && y >= 28 && y < 32 ? WHITE : 0);

type Glow = Pick<Shape, "glowPng" | "glowFactor" | "hasMixedGlowWrapping">;

function deepGrey(grey: number): Uint8Array {
  const data = new Uint16Array(GLOW_PIXELS * GLOW_PIXELS * 4).map((_, at) => (at % 4 === 3 ? 65_535 : grey * 257));
  return encode({ width: GLOW_PIXELS, height: GLOW_PIXELS, data, channels: 4, depth: 16 });
}

async function stillOfABox(name: string, colour: number | Uint8Array | null, glow: Glow = {}) {
  const baseColourPng = typeof colour === "number" ? textureOf(() => greyPixel(colour)) : (colour ?? undefined);
  const box = hashed(
    await writeGlb(scratchFolder(), name, [{ ...cube(), ...(baseColourPng && { baseColourPng }), ...glow }]),
  );
  assert.equal(await makeStill(box), undefined);
  const { width, height, data } = decode(readFileSync(stillFile(box)));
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

test("a model that glows in one small patch is lit like one without glow, and the patch is bright", async () => {
  const plain = await stillOfABox("anvil", MID_GREY);
  const glowPng = textureOf(patchOnTheFrontFace);
  const glowAlone = await stillOfABox("glow-alone", glowPng);
  const lantern = await stillOfABox("lantern", MID_GREY, { glowPng });
  assert.ok(
    lantern.mean >= plain.mean && lantern.mean <= LIGHT_BRIGHTNESS_CEILING,
    `its mean brightness is ${lantern.mean.toFixed(1)}, and ${plain.mean.toFixed(1)} without glow`,
  );
  assert.ok(lantern.mean >= DARK_BRIGHTNESS_FLOOR);
  assert.ok(lantern.mean < plain.mean * 1.1, "the patch is small");
  assert.ok(lantern.brightest >= glowAlone.brightest, `the patch is ${lantern.brightest} of ${glowAlone.brightest}`);
});

test("a model that glows all over does not burn out", async () => {
  const { mean, brightest } = await stillOfABox("oil-lamp", MID_GREY, {
    glowPng: textureOf(() => greyPixel(NEAR_WHITE)),
  });
  assert.ok(mean <= LIGHT_BRIGHTNESS_CEILING, `its mean brightness is ${mean.toFixed(1)}`);
  assert.ok(brightest < BURNT_OUT, `its brightest pixel is ${brightest}`);
});

test("a glow texture that the material turns off is not shown", async () => {
  const plain = await stillOfABox("unlit-anvil", MID_GREY);
  const unlit = await stillOfABox("unlit-lantern", MID_GREY, {
    glowPng: textureOf(patchOnTheFrontFace),
    glowFactor: [0, 0, 0],
  });
  assert.deepEqual(unlit, plain);
});

test("a glowing model whose colour texture has hidden alpha keeps its whole surface", async () => {
  const halfHidden = textureOf((x) => [MID_GREY, MID_GREY, MID_GREY, x < GLOW_PIXELS / 2 ? 0 : 255]);
  const plain = await stillOfABox("hidden-anvil", halfHidden);
  const lantern = await stillOfABox("hidden-lantern", halfHidden, { glowPng: textureOf(() => greyPixel(0)) });
  assert.deepEqual(lantern, plain);
});

test("a glowing model with 16-bit textures is as bright as one with 8-bit textures", async () => {
  const shallow = await stillOfABox("shallow-lantern", MID_GREY, { glowPng: textureOf(() => greyPixel(0)) });
  const deep = await stillOfABox("deep-lantern", deepGrey(MID_GREY), { glowPng: deepGrey(0) });
  assert.ok(Math.abs(deep.mean - shallow.mean) < 2, `${deep.mean.toFixed(1)} and ${shallow.mean.toFixed(1)}`);
});

test("a glow that cannot be laid over the colour never replaces it", async () => {
  const glowPng = textureOf(() => greyPixel(0));
  const lantern = await stillOfABox("bare-lantern", null, { glowPng, hasMixedGlowWrapping: true });
  assert.ok(lantern.mean >= DARK_BRIGHTNESS_FLOOR, `its mean brightness is ${lantern.mean.toFixed(1)}`);
});

test("a model coloured only at its vertices is drawn in its colour", async () => {
  const green = hashed(await writeGlb(scratchFolder(), "green-box", [{ ...cube(), vertexColour: [0, 0.6, 0] }]));
  assert.equal(await makeStill(green), undefined);
  const { data } = decode(readFileSync(stillFile(green)));
  const [red = 255, greenest = 0] = data.subarray((320 * 640 + 320) * 4);
  assert.ok(greenest > 100 && red < 40, `its middle is ${red}, ${greenest}`);
});

test("a file Blender cannot open says why, and is tried again only once it has changed", async () => {
  const good = readFileSync(model.file);
  const broken = { ...model, file: join(scratchFolder(), "broken.glb") };
  rmSync(stillFile(model));
  writeFileSync(broken.file, "a glb in name only");
  const why = await makeStill(broken);
  assert.match(why ?? "", /^Blender could not draw the model: /);
  assert.equal(failureOf(broken), why);
  assert.equal(await makeStill(broken), why);
  writeFileSync(broken.file, good);
  assert.equal(failureOf(broken), undefined);
  assert.equal(await makeStill(broken), undefined);
  assert.ok(stillOf(broken.sha256, () => broken.file));
});
