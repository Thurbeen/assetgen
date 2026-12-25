import assert from "node:assert/strict";
import { test } from "node:test";
import * as three from "three";
import { dressModel, readModel } from "../web/model-look.ts";

const inFile = { bytes: 0, clips: [], unreadTextures: 0, materialInFile: () => undefined };

test("without its texture, each material keeps the sides it shows", () => {
  const body = new three.Mesh(new three.BoxGeometry(), new three.MeshStandardMaterial({ side: three.FrontSide }));
  const leaf = new three.Mesh(new three.PlaneGeometry(), new three.MeshStandardMaterial({ side: three.DoubleSide }));
  const root = new three.Group().add(leaf, body);
  const { meshes, facts } = readModel(three, root, inFile);
  const dress = dressModel(three, root, meshes, facts);
  const sides = () => [leaf, body].map(({ material }) => material.side);
  dress.apply({ surface: "plain", triangleLines: false, backFaces: false, bones: false }, new Set());
  assert.deepEqual(sides(), [three.DoubleSide, three.FrontSide]);
  dress.apply({ surface: "plain", triangleLines: false, backFaces: true, bones: false }, new Set());
  assert.deepEqual(sides(), [three.DoubleSide, three.DoubleSide]);
});

test("the lines of a model drawn many times lie on every copy, and every copy counts", () => {
  const crates = new three.InstancedMesh(new three.BoxGeometry(), new three.MeshStandardMaterial(), 3);
  for (const copy of [0, 1, 2]) crates.setMatrixAt(copy, new three.Matrix4().makeTranslation(copy * 4, 0, 0));
  const root = new three.Group().add(crates);
  const { meshes, facts } = readModel(three, root, inFile);
  assert.deepEqual([facts.triangles, facts.vertices, facts.meshes], [36, 72, 3]);
  assert.deepEqual(facts.size, { width: 9, height: 1, depth: 1 });
  const dress = dressModel(three, root, meshes, facts);
  dress.apply({ surface: "plain", triangleLines: true, backFaces: false, bones: false }, new Set());
  const lines = crates.children[0] as three.InstancedMesh;
  assert.equal(lines.count, 3);
  assert.equal(lines.instanceMatrix, crates.instanceMatrix);
});

test("two meshes that share their points count each point once per mesh that draws it", () => {
  const whole = new three.BoxGeometry();
  const halves = [whole.index?.array.slice(0, 18), whole.index?.array.slice(18)].map((corners) => {
    const half = new three.BufferGeometry();
    half.setAttribute("position", whole.getAttribute("position"));
    half.setIndex([...(corners ?? [])]);
    return new three.Mesh(half, new three.MeshStandardMaterial());
  });
  assert.equal(readModel(three, new three.Group().add(...halves), inFile).facts.vertices, 24);
});
