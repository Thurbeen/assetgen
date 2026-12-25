import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { type Colour, encodeRgb, filled } from "../../core/src/image/pixels.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import {
  creations,
  enabled,
  rentalWorld,
  rentedWorker,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { batch, fakeWorker, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, fileOf, lines, type Side, thurcast } from "./command-support.ts";
import { type StageRecord, SHAPE, made, manifestOf, only, queuedIn, regenerate } from "./regenerate-support.ts";

const pictureFile = (name: string, colour: Colour) => {
  const file = join(tempDir("regenerate"), `${name}.png`);
  writeFileSync(file, encodeRgb(filled(16, 16, colour)));
  return file;
};

function modelFile(name: string): string {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, meshes: [{ name, primitives: [] }] }));
  const chunk = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, " ")]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "latin1");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + chunk.length, 8);
  header.writeUInt32LE(chunk.length, 12);
  header.write("JSON", 16, "latin1");
  const file = join(tempDir("regenerate"), `${name}.glb`);
  writeFileSync(file, Buffer.concat([header, chunk]));
  return file;
}

test("a model made outside cannot be repeated, and the new file added afterwards joins the new version", () => {
  const drawn = (name: string, colour: Colour) => ({ copies: { "concept.png": pictureFile(name, colour) }, files: [] });
  const concept = stage("concept", { params: { seed: 1, ...drawn("first", [200, 10, 10]) } });
  const at = made(["lantern"], [concept]);
  const still = pictureFile("still", [9, 9, 9]);
  answer(at, "asset", "add-model", "lantern", modelFile("one"), "--still", still);
  const copies = JSON.stringify(drawn("second", [10, 200, 10]).copies);
  const args = ["asset", "regenerate", "lantern", "--comment", "rounder", "--set", `concept.copies=${copies}`];
  const said = lines(at, ...args);
  assert.match(said, /^ {2}Model added {2}cannot be repeated {2}made outside Thurcast: add the new file with/m);
  assert.match(said, /Version 2 waits for a new file/);
  answer(at, "asset", "add-model", "lantern", modelFile("two"), "--still", still);
  const { version, steps } = answer<{ version: number; steps: { label: string; kept: unknown }[] }>(
    at,
    "asset",
    "steps",
    "lantern",
  );
  assert.equal(version, 2);
  assert.deepEqual(
    steps.map(({ label, kept }) => [label, kept]),
    [
      ["Concept", null],
      ["Model added", null],
    ],
  );
});

async function rentedAsset(t: TestContext, agentCap = 100) {
  const provider = await startProvider(t);
  const world = rentalWorld();
  const config = join(tempDir("regenerate-config"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
  const at: Side = { world, config };
  const prices = { "NVIDIA GeForce RTX 4090": 0.89 };
  writeSettings(world, enabled(provider, { agentCap, prices }));
  const workers = { gpu: { ...fakeWorker(world), rental: undefined } };
  const local = [stage("shape", { worker: "gpu", params: SHAPE })];
  const spec = batch(world, "props-1", ["lantern"], local, { workers: JSON.parse(JSON.stringify(workers)) });
  answer(at, "batch", "add", fileOf("one.json", spec));
  answer(at, "batch", "run", "props-1");
  placeOnARentedGpu(at);
  return { at, provider };
}

function placeOnARentedGpu(at: Side) {
  const worker = { ...rentedWorker({ max_cost: 5 }), tool: fakeWorker(at.world).tool };
  const path = join(at.world.store, "_pipeline", "queue", "props-1.json");
  const entry = JSON.parse(readFileSync(path, "utf8")) as { batch: Batch };
  entry.batch.workers = { gpu: worker };
  entry.batch.stages = entry.batch.stages.map((each) => ({ ...each, placement: "rented" }));
  writeFileSync(path, JSON.stringify(entry));
  const manifest = manifestOf(at);
  const record = manifest.rounds.r1?.stages.shape as StageRecord & { run: Record<string, unknown> };
  record.run.where = { place: "rented", placement: "rented" };
  writeFileSync(join(at.world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
}

describe("a regenerate that rents a GPU", () => {
  test("is held with its cost and limits, and rents nothing until it is released and run", async (t) => {
    const { at, provider } = await rentedAsset(t);
    const done = regenerate(at, "lantern", "--comment", "x", "--new-seed");
    const queued = only(done.batches);
    assert.equal(queued.state, "on hold");
    assert.equal(queued.release, `thurcast batch resume ${queued.batch}`);
    assert.equal(queued.next, `thurcast batch run ${queued.batch}`);
    const [cost] = done.costs;
    assert.ok((cost?.projected_cost ?? 0) > 0);
    assert.deepEqual([cost?.ceiling, cost?.agent_cap], [100, 100]);
    assert.equal(queuedIn(at).find(({ name }) => name === queued.batch)?.state, "stopped");
    thurcast(at, "batch", "run");
    assert.deepEqual(creations(await provider.state()), []);
    const said = lines(at, "asset", "regenerate", "lantern", "--comment", "x", "--new-seed", "--dry-run");
    assert.match(said, /would rent +NVIDIA GeForce RTX 4090.*about \$0\.\d\d, batch limit \$5\.00/);
    assert.match(said, /spend .*ceiling \$100\.00, agent cap \$100\.00 per machine/);
    answer(at, "batch", "resume", queued.batch);
    assert.deepEqual(creations(await provider.state()), []);
    thurcast(at, "batch", "run", queued.batch);
    assert.equal(creations(await provider.state()).length, 1);
  });

  test("an agent over its cap is refused by the check every run meets, in the same words", async (t) => {
    const { at, provider } = await rentedAsset(t, 0.01);
    const { batch: name } = only(regenerate(at, "lantern", "--comment", "x", "--new-seed").batches);
    answer(at, "batch", "resume", name);
    const run = thurcast(at, "--json", "batch", "run", name, "--session", "props");
    assert.match(run.stdout, /session props may not rent this: its projected cost of .* is over the agent cap/);
    assert.deepEqual(creations(await provider.state()), []);
  });
});
