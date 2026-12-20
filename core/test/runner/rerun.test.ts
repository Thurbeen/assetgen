import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJson } from "../../src/runner/key.ts";
import { queueRerun, rerunSource } from "../../src/runner/local.ts";
import { Refusal } from "../../src/runner/queue.ts";
import { readStamp } from "../../src/stamp.ts";
import { scratchFolder, writePng } from "../mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, stage, started } from "./support.ts";
import { createHash } from "node:crypto";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function firstRun() {
  const world = makeWorld();
  const front = writePng(scratchFolder(), "front", 2, 2, () => [200, 100, 50, 255]);
  const lantern = {
    id: "lantern",
    kind: "prop",
    params: { concept: { seed: 7, steps: 20, copies: { "front.png": front } } },
  };
  const stages = [stage("concept"), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "props-1", [lantern], stages)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  return world;
}

test("rerun from here queues the stage again with the params of its record and one edit, as a new round", () => {
  const world = firstRun();
  const before = readManifestJson(world, "lantern").rounds.r1?.stages.concept as unknown as {
    job_key: string;
    params: Record<string, unknown>;
  };

  const source = rerunSource(world.store, { asset: "lantern", stage: "concept", round: "r1" });
  assert.deepEqual(source.params, before.params, "the rerun starts from the params the panel shows");

  queueRerun(
    world.store,
    { asset: "lantern", stage: "concept", round: "r1", params: { ...source.params, seed: 8 } },
    undefined,
  );
  assert.equal(cli(world, "run").code, 0);

  assert.deepEqual(started(world), ["lantern/concept", "lantern/shape", "lantern/concept"], "only concept runs again");
  const rounds = readManifestJson(world, "lantern").rounds;
  const rerun = rounds["r1-2"]?.stages.concept as unknown as { params: Record<string, unknown> } | undefined;
  assert.deepEqual(rerun?.params, { ...before.params, seed: 8 });
  assert.equal(rounds.r1?.stages.concept?.job_key, before.job_key, "the earlier round is not overwritten");
});

test("an output the stage writes carries its provenance in the file", () => {
  const world = firstRun();
  const record = readManifestJson(world, "lantern").rounds.r1?.stages.concept as unknown as {
    job_key: string;
    params: Record<string, unknown>;
  };
  assert.deepEqual(readStamp(join(world.store, "lantern", "concept", "r1", "front.png")), {
    run: "props-1",
    round: "r1",
    stage: "concept",
    asset: "lantern",
    job_key: record.job_key,
    params_sha256: sha256(canonicalJson(record.params)),
    tool: { name: "fake", version: "1.0.0" },
    tool_versions: { fake: "1.0.0" },
  });
});

test("a rerun with the same params is refused: the job it names is already produced", () => {
  const world = firstRun();
  const { params } = rerunSource(world.store, { asset: "lantern", stage: "concept", round: "r1" });
  assert.throws(
    () => queueRerun(world.store, { asset: "lantern", stage: "concept", round: "r1", params }, undefined),
    (error: unknown) => error instanceof Refusal && /change a param/.test(error.message),
  );
});

test("a rerun of a round whose inputs the newest batch no longer gives is refused, and names the round", () => {
  const world = firstRun();
  const stages = [stage("concept"), stage("shape", { needs: ["concept"] })];
  const redrawn = { id: "lantern", kind: "prop", params: { concept: { seed: 9 } } };
  assert.equal(addBatch(world, batch(world, "props-2", [redrawn], stages)).code, 0);
  assert.equal(cli(world, "run").code, 0);

  assert.throws(
    () => queueRerun(world.store, { asset: "lantern", stage: "shape", round: "r1", params: { seed: 3 } }, undefined),
    (error: unknown) => error instanceof Refusal && /inputs of round r1/.test(error.message),
  );
  queueRerun(world.store, { asset: "lantern", stage: "shape", params: { seed: 3 } }, undefined);
});

test("a rerun of an asset name that leaves the store is refused before any file is read", () => {
  const world = firstRun();
  for (const asset of ["../lantern", "lantern/../lantern", ".hidden"])
    assert.throws(
      () => rerunSource(world.store, { asset, stage: "concept" }),
      (error: unknown) => error instanceof Refusal && /not an asset name/.test(error.message),
      asset,
    );
});
