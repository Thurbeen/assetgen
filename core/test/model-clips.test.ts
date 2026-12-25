import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { clipsOfModel } from "../src/model-clips.ts";
import { CLIPS_AT_24_FRAMES, writeRiggedModel } from "./mesh/rigged.ts";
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
