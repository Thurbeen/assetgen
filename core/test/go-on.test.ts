import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { goOn } from "../src/waiting-pictures.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";

const WORDS = "go on with these, I will look at them later";
const BY = "owner, through session props";
const asked = (assets: string[], more: { kind?: string } = {}) => ({ assets, words: WORDS, by: BY, ...more });

function drawnAndWaiting(assets: Parameters<typeof batch>[2] = ["lantern"], files = ["picture.png"]): World {
  const world = makeWorld();
  const spec = batch(world, "b1", assets, [
    stage("concept", { gate: "owner", params: { files } }),
    stage("shape", { needs: ["concept"], params: { files: ["model.glb"] } }),
  ]);
  assert.equal(addBatch(world, spec).code, 0);
  assert.equal(cli(world, "run").code, 0);
  return world;
}

const statesOf = (world: World, asset = "lantern") =>
  Object.values(readManifestJson(world, asset).rounds).flatMap(({ stages }) =>
    Object.entries(stages).map(([name, { state }]) => `${name} ${state}`),
  );

test("a waiting picture blocks the 3D steps until the person says to go on, which approves nothing", async () => {
  const world = drawnAndWaiting();
  cli(world, "run");
  assert.deepEqual(statesOf(world), ["concept checked"]);

  const { entries } = await goOn(world.store, asked(["lantern"]));
  cli(world, "run");

  assert.deepEqual(statesOf(world), ["concept checked", "shape checked"]);
  assert.deepEqual([entries[0]?.words, entries[0]?.by], [WORDS, BY]);
  assert.equal(existsSync(join(world.store, "_pipeline", "reviews.json")), false);
});

test("a picture drawn after the person said to go on blocks again", async () => {
  const world = drawnAndWaiting();
  await goOn(world.store, asked(["lantern"]));
  review(world, [
    {
      asset: "lantern",
      stage: "concept",
      decision: "redo",
      comment: "a wider base",
      outputs: readManifestJson(world, "lantern").rounds.r1?.stages.concept?.outputs ?? {},
    },
  ]);

  cli(world, "run");
  cli(world, "run");

  assert.equal(statesOf(world).filter((state) => state.startsWith("shape")).length, 0);
});

test("go on for a kind covers the pictures of that kind that wait now, and no others", async () => {
  const world = drawnAndWaiting([
    { id: "lantern", kind: "prop", params: {} },
    { id: "anvil", kind: "tool", params: {} },
  ]);

  const { entries } = await goOn(world.store, asked([], { kind: "prop" }));
  cli(world, "run");

  assert.deepEqual(
    entries.map(({ asset }) => asset),
    ["lantern"],
  );
  assert.deepEqual(statesOf(world, "anvil"), ["concept checked"]);
});

test("go on is refused whole when one asset has no waiting picture, or goes on already", async () => {
  const world = drawnAndWaiting();

  await assert.rejects(goOn(world.store, asked(["lantern", "anvil"])), /no picture of anvil waits/);
  assert.equal(existsSync(join(world.store, "_pipeline", "go-on.json")), false);
  await goOn(world.store, asked(["lantern"]));
  await assert.rejects(goOn(world.store, asked(["lantern"])), /goes on with its picture already/);
  await assert.rejects(goOn(world.store, asked([], { kind: "tool" })), /no picture of a tool waits/);
});

test("go on for a kind leaves out, by name, an asset that goes on already", async () => {
  const world = drawnAndWaiting([
    { id: "lantern", kind: "prop", params: {} },
    { id: "anvil", kind: "prop", params: {} },
  ]);
  await goOn(world.store, asked(["lantern"]));
  const { entries, left_out } = await goOn(world.store, asked([], { kind: "prop" }));
  assert.deepEqual(
    [entries.map(({ asset }) => asset), left_out],
    [["anvil"], ["lantern goes on with its picture already"]],
  );
});
