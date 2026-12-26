import assert from "node:assert/strict";
import fs, { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, test } from "node:test";
import { clipFactsOf, clipsOfModel, movedBetween } from "../src/model-clips.ts";
import { CLIPS_AT_24_FRAMES, type Clip, writeRiggedModel } from "./mesh/rigged.ts";
import { scratchFolder } from "./mesh/shapes.ts";

function modelHolding(json: unknown): string {
  const text = Buffer.from(JSON.stringify(json));
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "latin1");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + text.length, 8);
  header.writeUInt32LE(text.length, 12);
  header.write("JSON", 16, "latin1");
  const path = join(scratchFolder(), "odd.glb");
  writeFileSync(path, Buffer.concat([header, text]));
  return path;
}

test("the clips of a model are named as its file names them", async () => {
  const path = await writeRiggedModel(scratchFolder(), CLIPS_AT_24_FRAMES);
  assert.deepEqual(clipsOfModel(path), ["sway", "hop", "topple"]);
});

test("a malformed model has no clips and stops nothing", () => {
  assert.deepEqual(clipsOfModel(modelHolding(null)), []);
  assert.deepEqual(clipsOfModel(modelHolding({ asset: {}, animations: {} })), []);
  assert.deepEqual(clipsOfModel(modelHolding({ asset: {}, animations: [null] })), ["clip 1"]);
  assert.deepEqual(clipsOfModel("/nowhere/none.glb"), []);
});

const WITHOUT_ITS_KEYS = 40;
const turning = (name: string, seconds: number, angle = Math.PI / 8): Clip => ({
  name,
  target: "rotation",
  times: [0, seconds],
  values: [0, 0, 0, 1, Math.sin(angle), 0, 0, Math.cos(angle)],
});
const factsOf = async (...clips: Clip[]) =>
  clipFactsOf(await writeRiggedModel(scratchFolder(), clips)) ?? assert.fail("the clips are not read");

test("each clip has its length and a hash of its keys, whatever else the file holds", async () => {
  const [walk, idle] = await factsOf(turning("walk", 1), turning("idle", 2));
  assert.deepEqual([walk?.name, walk?.seconds, idle?.name, idle?.seconds], ["walk", 1, "idle", 2]);
  assert.notEqual(walk?.keys, idle?.keys);
  const [, , sameWalk] = await factsOf(turning("wave", 0.5), turning("idle", 2), turning("walk", 1));
  assert.equal(sameWalk?.keys, walk?.keys, "its place in the file is no difference");
  const [stiffer] = await factsOf(turning("walk", 1, Math.PI / 6));
  assert.notEqual(stiffer?.keys, walk?.keys, "another movement of the same length differs");
});

test("a file that is not a model has no facts, and a model without clips has none to list", async () => {
  assert.equal(clipFactsOf("/nowhere/none.glb"), null);
  assert.deepEqual(clipFactsOf(modelHolding({ asset: {} })), []);
  assert.equal(clipFactsOf(modelHolding(null)), null);
  assert.deepEqual(
    clipFactsOf(modelHolding({ asset: {}, animations: [null] }))?.map(({ name, seconds }) => [name, seconds]),
    [["clip 1", 0]],
  );
});

const holding = (animation: object, more: object = {}) =>
  modelHolding({ asset: {}, animations: [animation], bufferViews: [{ buffer: 0, byteOffset: 0 }], ...more });
const channel = { sampler: 0, target: { node: 0, path: "rotation" } };
const FLOATS = { bufferView: 0, componentType: 5126, count: 1, type: "SCALAR" };

for (const [what, path] of Object.entries({
  "a null channel": () => holding({ channels: [null], samplers: [] }),
  "channels that are no list": () => holding({ channels: {}, samplers: [] }),
  "a null sampler": () => holding({ channels: [channel], samplers: [null] }),
  "an offset that is no number": () =>
    holding({ channels: [channel], samplers: [{ input: 0 }] }, { accessors: [{ ...FLOATS, byteOffset: "x" }] }),
  "a negative offset": () =>
    holding({ channels: [channel], samplers: [{ input: 0 }] }, { accessors: [{ ...FLOATS, byteOffset: -9 }] }),
  "keys past the end of the file": () =>
    holding({ channels: [channel], samplers: [{ input: 0 }] }, { accessors: [{ ...FLOATS, count: 1e12 }] }),
  "keys in another buffer": () =>
    holding(
      { channels: [channel], samplers: [{ input: 0 }] },
      { accessors: [{ ...FLOATS, count: 0 }], bufferViews: [{ buffer: 1 }] },
    ),
  "a length that is no number": () =>
    holding({ channels: [], samplers: [{ input: 0 }] }, { accessors: [{ ...FLOATS, max: ["x"] }] }),
}))
  test(`a model with ${what} has clips that are not read, and stops nothing`, () =>
    assert.equal(clipFactsOf(path()), null));

test("a file that is only partly here has clips that are not read", async () => {
  const path = await writeRiggedModel(scratchFolder(), [turning("walk", 1)]);
  const whole = readFileSync(path);
  writeFileSync(path, whole.subarray(0, WITHOUT_ITS_KEYS + whole.readUInt32LE(12)));
  assert.equal(clipFactsOf(path), null);
});

test("many channels on the same keys read them once", () => {
  const keys = Buffer.alloc(4 * 1024 * 1024);
  const path = holding(
    { channels: Array.from({ length: 200 }, () => channel), samplers: [{ input: 0, output: 0 }] },
    { accessors: [{ ...FLOATS, count: keys.length / 4 }] },
  );
  appendFileSync(path, Buffer.concat([Buffer.alloc(8), keys]));
  const read = mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    assert.equal(clipFactsOf(path)?.length, 1);
    assert.ok(read.mock.callCount() < 10, `${read.mock.callCount()} reads`);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("a file that asks for its bytes again and again is not read to the end", () => {
  const keys = Buffer.alloc(8 * 1024 * 1024);
  const accessors = Array.from({ length: 40 }, () => ({ ...FLOATS, count: keys.length / 4 }));
  const samplers = accessors.map((_, input) => ({ input }));
  const channels = samplers.map((_, sampler) => ({ ...channel, sampler }));
  const path = holding({ channels, samplers }, { accessors });
  appendFileSync(path, Buffer.concat([Buffer.alloc(8), keys]));
  assert.equal(clipFactsOf(path), null);
});

test("keys that replace a few of the others count as another movement", () => {
  const withKeys = (key: number) => {
    const sparse = {
      count: 1,
      indices: { bufferView: 0, componentType: 5121 },
      values: { bufferView: 0, byteOffset: 4 },
    };
    const path = holding(
      { channels: [channel], samplers: [{ input: 0, output: 0 }] },
      { accessors: [{ componentType: 5126, count: 3, type: "SCALAR", max: [1], sparse }] },
    );
    const bytes = Buffer.alloc(16);
    bytes.writeFloatLE(key, 12);
    appendFileSync(path, bytes);
    return clipFactsOf(path)?.[0]?.keys;
  };
  assert.ok(withKeys(1));
  assert.equal(withKeys(1), withKeys(1));
  assert.notEqual(withKeys(1), withKeys(2));
});

test("between two models the clips are added, replaced, the same or removed", async () => {
  const before = await factsOf(turning("walk", 1), turning("idle", 2));
  const after = await factsOf(turning("walk", 1.5), turning("idle", 2), turning("wave", 0.5));
  assert.deepEqual(movedBetween(before, after), {
    added: [{ name: "wave", seconds: 0.5 }],
    replaced: [{ name: "walk", old: 1, new: 1.5 }],
    same: [{ name: "idle", seconds: 2 }],
    removed: [],
  });
  assert.deepEqual(movedBetween(after, before).removed, [{ name: "wave", seconds: 0.5 }]);
});

test("two clips of one name are told apart by their order", async () => {
  const before = await factsOf(turning("walk", 1), turning("walk", 2));
  const after = await factsOf(turning("walk", 1));
  assert.deepEqual(movedBetween(before, after), {
    added: [],
    replaced: [],
    same: [{ name: "walk", seconds: 1 }],
    removed: [{ name: "walk", seconds: 2 }],
  });
});
