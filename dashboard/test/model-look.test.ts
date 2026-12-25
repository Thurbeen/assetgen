import assert from "node:assert/strict";
import { test } from "node:test";
import * as three from "three";
import { dressModel, readModel } from "../web/model-look.ts";

test("without its texture, each material keeps the sides it shows", () => {
  const body = new three.Mesh(new three.BoxGeometry(), new three.MeshStandardMaterial({ side: three.FrontSide }));
  const leaf = new three.Mesh(new three.PlaneGeometry(), new three.MeshStandardMaterial({ side: three.DoubleSide }));
  const root = new three.Group().add(leaf, body);
  const { meshes, facts } = readModel(three, root, { bytes: 0, clips: [], materialInFile: () => undefined });
  const dress = dressModel(three, root, meshes, facts);
  const sides = () => [leaf, body].map(({ material }) => material.side);
  dress.apply({ surface: "plain", triangleLines: false, backFaces: false, bones: false }, new Set());
  assert.deepEqual(sides(), [three.DoubleSide, three.FrontSide]);
  dress.apply({ surface: "plain", triangleLines: false, backFaces: true, bones: false }, new Set());
  assert.deepEqual(sides(), [three.DoubleSide, three.DoubleSide]);
});
