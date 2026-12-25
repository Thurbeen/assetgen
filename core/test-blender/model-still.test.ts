import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { decode } from "fast-png";
import { failureOf, isStillMade, makeStill, stillFile } from "../src/model-still.ts";
import { sha256Of } from "../src/references/library.ts";
import { cube, scratchFolder, writeGlb } from "../test/mesh/shapes.ts";
import { tempDir } from "../test/runner/support.ts";

let model: { sha256: string; file: string };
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
