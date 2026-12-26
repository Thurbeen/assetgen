import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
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
    clipFactsOf(modelHolding({ asset: {}, animations: [null, { channels: [{}], samplers: [{ input: 7 }] }] }))?.map(
      ({ name, seconds }) => [name, seconds],
    ),
    [
      ["clip 1", 0],
      ["clip 2", 0],
    ],
  );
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
