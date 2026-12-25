import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { addBatch, batch, cliJson, makeWorld, readManifestJson, stage } from "./support.ts";

const runWith = (takes: string[] | Record<string, string> | undefined) => {
  const world = makeWorld();
  const stages = [stage("shape"), stage("refine", { needs: ["shape"], ...(takes ? { takes: { shape: takes } } : {}) })];
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], stages)).code, 0);
  const { report } = cliJson<RunReport>(world, "run");
  return { report, records: readManifestJson(world, "anvil").rounds.r1?.stages };
};

test("a stage takes every output of the stage it needs unless it names some", () => {
  const all = Object.keys(runWith(undefined).records?.refine?.inputs ?? {});
  assert.ok(all.length > 0);
  const [first = ""] = all;

  const named = runWith([first.replace("shape/", "")]).records?.refine;

  assert.deepEqual(Object.keys(named?.inputs ?? {}), [first]);
});

test("a stage can give an output it takes the name its input had before", () => {
  const { records } = runWith(undefined);
  const [[name = "", sha256] = []] = Object.entries(records?.refine?.inputs ?? {});

  const renamed = runWith({ "picture/front.png": name.replace("shape/", "") }).records?.refine;

  assert.deepEqual(renamed?.inputs, { "picture/front.png": sha256 });
});

test("a stage that names an output its stage did not make does not run, and says which", () => {
  const { report, records } = runWith(["no-such-file.glb"]);

  assert.equal(records?.refine, undefined);
  assert.match(JSON.stringify(report), /shape has no output no-such-file\.glb/);
});

test("a batch that takes from a stage its stage does not need is refused", () => {
  const world = makeWorld();
  const stages = [stage("shape"), stage("refine", { needs: ["shape"], takes: { shpae: ["mesh.glb"] } })];

  const added = addBatch(world, batch(world, "b1", ["anvil"], stages));

  assert.notEqual(added.code, 0);
  assert.match(added.stderr, /stage refine takes outputs of shpae, which it does not need/);
});
