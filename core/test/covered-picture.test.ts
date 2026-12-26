import assert from "node:assert/strict";
import { test } from "node:test";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage } from "./runner/support.ts";

test("the approval of a 3D result starts none of the steps that wait for the picture it covers", () => {
  const world = makeWorld();
  const line = [
    stage("concept", { gate: "owner", params: { files: ["concept.png"] } }),
    stage("shape", { needs: ["concept"], params: { files: ["shape.glb"] } }),
  ];
  addBatch(world, batch(world, "drawn", ["lantern"], line));
  cli(world, "run");
  const added = [stage("game", { params: { files: ["game.glb"] } })];
  addBatch(world, batch(world, "added", ["lantern"], added, { round: "r2" }));
  cli(world, "run");
  const outputs = readManifestJson(world, "lantern").rounds.r2?.stages.game?.outputs ?? {};
  review(world, [{ asset: "lantern", round: "r2", stage: "game", decision: "approved", outputs }]);

  cli(world, "run");

  const { rounds } = readManifestJson(world, "lantern");
  assert.equal(rounds.r2?.stages.game?.state, "approved");
  assert.deepEqual(Object.keys(rounds.r1?.stages ?? {}), ["concept"]);
});

test("the approval of a 3D result starts no batch that names the covered picture as approved", () => {
  const world = makeWorld();
  const line = [
    stage("concept", { gate: "owner", params: { files: ["concept.png"] } }),
    stage("game", { gate: "owner", params: { files: ["game.glb"] } }),
  ];
  addBatch(world, batch(world, "drawn", ["lantern"], line));
  const lantern = { id: "lantern", kind: "prop", params: {}, approved: [{ stage: "concept", round: "r1" }] };
  const more = [stage("shape", { params: { files: ["shape.glb"] } })];
  addBatch(world, batch(world, "more", [lantern], more, { round: "r2" }));
  cli(world, "run");
  const outputs = readManifestJson(world, "lantern").rounds.r1?.stages.game?.outputs ?? {};
  review(world, [{ asset: "lantern", stage: "game", decision: "approved", outputs }]);

  cli(world, "run");

  assert.equal(readManifestJson(world, "lantern").rounds.r1?.stages.game?.state, "approved");
  assert.deepEqual(Object.keys(readManifestJson(world, "lantern").rounds), ["r1"]);
});
