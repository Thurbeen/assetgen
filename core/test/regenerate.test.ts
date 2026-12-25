import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { planRegenerate, regenerateBatches } from "../src/regenerate.ts";
import { addBatch, batch, makeWorld, stage } from "./runner/support.ts";

const FILES = 420;
const hashOf = (index: number) => index.toString(16).padStart(64, "0");
const filesOf = (step: string, first: number) =>
  Object.fromEntries(Array.from({ length: FILES }, (_, index) => [`${step}/r1/${index}.png`, hashOf(first + index)]));

function seriesOfHundreds() {
  const world = makeWorld();
  const spec = batch(world, "b1", ["lantern"], [stage("sheets"), stage("series", { needs: ["sheets"] })]);
  assert.equal(addBatch(world, spec).code, 0);
  const { tool, image } = Object.values(spec.workers)[0] as (typeof spec.workers)[string];
  const record = (index: number, inputs: Record<string, string>, outputs: Record<string, string>) => ({
    state: "checked",
    job_key: hashOf(index),
    inputs,
    params: { seed: 1 },
    tool,
    image,
    outputs,
    metrics: {},
    provenance: { model_revision: null, tool_versions: {}, seed: 1, assetgen_commit: "unknown" },
  });
  const sheets = filesOf("sheets", 1000);
  const taken = Object.fromEntries(Object.entries(sheets).map(([path, sha256]) => [path.replace("/r1/", "/"), sha256]));
  const stages = { sheets: record(1, {}, sheets), series: record(2, taken, filesOf("series", 5000)) };
  const manifest = {
    version: 2,
    project: "Fixture",
    id: "lantern",
    kind: "prop",
    rounds: { r1: { created_at: "2026-01-01T00:00:00.000Z", stages } },
  };
  mkdirSync(join(world.store, "lantern"));
  writeFileSync(join(world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
  return world.store;
}

test("a step of hundreds of files is planned at once, and takes every new file under its old name", () => {
  const store = seriesOfHundreds();
  const started = performance.now();
  const plan = planRegenerate(store, "lantern", { sets: [], newSeed: true });
  const took = performance.now() - started;

  assert.deepEqual(
    plan.steps.map(({ step, does }) => [step, does]),
    [
      ["sheets", "runs"],
      ["series", "runs"],
    ],
  );
  assert.ok(took < 1500, `planning took ${Math.round(took)} ms`);
  const [made] = regenerateBatches(store, [plan], "flat");
  assert.deepEqual(made?.stages[1]?.needs, ["sheets"]);
  assert.equal(made?.assets[0]?.inputs, undefined);
});
