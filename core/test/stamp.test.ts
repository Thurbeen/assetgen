import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NodeIO } from "@gltf-transform/core";
import { decode } from "fast-png";
import { NAME } from "../src/compat.ts";
import { readStamp, type Stamp, stampFile } from "../src/stamp.ts";
import { cube, scratchFolder, writeGlb, writePng } from "./mesh/shapes.ts";

const STAMP: Stamp = {
  run: "props-1",
  round: "r1",
  stage: "shape",
  asset: "lantern",
  job_key: "a".repeat(64),
  params_sha256: "b".repeat(64),
  tool: { name: "fake", version: "1.0.0" },
  tool_versions: { fake: "1.0.0", torch: "2.9.0" },
};

test("a PNG carries its provenance in a text chunk, and its pixels are unchanged", () => {
  const path = writePng(scratchFolder(), "front", 4, 3, (x, y) => [x * 60, y * 80, 10, 255]);
  const pixels = decode(readFileSync(path)).data;
  assert.equal(readStamp(path), undefined);

  assert.equal(stampFile(path, STAMP), true);
  assert.deepEqual(readStamp(path), STAMP);
  const decoded = decode(readFileSync(path));
  assert.deepEqual(decoded.data, pixels);
  assert.deepEqual(JSON.parse(decoded.text[NAME] ?? "null"), STAMP);

  assert.equal(stampFile(path, { ...STAMP, round: "r1-2" }), true);
  assert.equal(readStamp(path)?.round, "r1-2");
  assert.equal(Object.keys(decode(readFileSync(path)).text).length, 1, "a second stamp replaces the first");
});

test("a .glb carries its provenance in asset.extras, and its mesh is unchanged", async () => {
  const path = await writeGlb(scratchFolder(), "lantern", [cube()]);
  assert.equal(readStamp(path), undefined);

  assert.equal(stampFile(path, STAMP), true);
  assert.deepEqual(readStamp(path), STAMP);
  const document = await new NodeIO().read(path);
  assert.deepEqual((document.getRoot().getAsset().extras as Record<string, unknown> | undefined)?.[NAME], STAMP);
  assert.equal(document.getRoot().listMeshes()[0]?.listPrimitives()[0]?.getAttribute("POSITION")?.getCount(), 24);

  assert.equal(stampFile(path, { ...STAMP, stage: "retopo" }), true);
  assert.equal(readStamp(path)?.stage, "retopo");
  assert.equal(readFileSync(path).readUInt32LE(8), readFileSync(path).length, "the header length matches the file");
});

test("a PNG with no end chunk and a .glb whose JSON chunk runs past the file are left as they are", async () => {
  const folder = scratchFolder();
  const png = writePng(folder, "cut", 4, 4, () => [0, 0, 0, 255]);
  const glbPath = await writeGlb(folder, "cut", [cube()]);
  const pngBytes = readFileSync(png);
  writeFileSync(png, pngBytes.subarray(0, pngBytes.length - 12));
  const glbBytes = Buffer.from(readFileSync(glbPath));
  glbBytes.writeUInt32LE(glbBytes.length * 2, 12);
  writeFileSync(glbPath, glbBytes);
  for (const path of [png, glbPath]) {
    const before = readFileSync(path);
    assert.equal(stampFile(path, STAMP), false, path);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(readStamp(path), undefined);
  }
});

test("a file of another format, or one that is not what its name says, is left as it is", () => {
  const folder = scratchFolder();
  for (const [name, bytes] of [
    ["notes.txt", "plain text"],
    ["broken.png", "not a png"],
    ["broken.glb", "not a glb"],
  ]) {
    const path = join(folder, name as string);
    writeFileSync(path, bytes as string);
    assert.equal(stampFile(path, STAMP), false, name);
    assert.equal(readFileSync(path, "utf8"), bytes);
    assert.equal(readStamp(path), undefined);
  }
});

test("a stamp without its tools is not read as one, so a hand-written chunk cannot break the panel", () => {
  const path = writePng(scratchFolder(), "partial", 2, 2, () => [0, 0, 0, 255]);
  const { tool: _tool, tool_versions: _versions, ...partial } = STAMP;
  assert.equal(stampFile(path, partial as Stamp), true);
  assert.equal(readStamp(path), undefined);
});
