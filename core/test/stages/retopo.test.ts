import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { readFindings } from "../../src/runner/findings.ts";
import { addBatch, cli, makeWorld, tempDir, type World } from "../runner/support.ts";
import { FAKE_QUADWILD, GENERIC_PROFILE_TRIANGLES, retopoBatch } from "./retopo-batch.ts";

type Record = {
  state: string;
  outputs: { [file: string]: string };
  metrics: { [name: string]: unknown };
  checks?: { name: string; passed: boolean; message: string }[];
};

const retopoOf = (world: World, asset: string): Record =>
  JSON.parse(readFileSync(join(world.store, asset, "manifest.json"), "utf8")).rounds.r1.stages.retopo;

describe("the retopo stage, with a stand-in for the QuadWild CLI", () => {
  let world: World;
  let calls: string;

  before(async () => {
    world = makeWorld();
    calls = join(tempDir("quadwild-calls"), "calls.log");
    assert.equal(addBatch(world, await retopoBatch("retopo", [process.execPath, FAKE_QUADWILD, calls])).code, 0);
    cli(world, "run");
  });

  test("a dense closed mesh comes out quad-dominant, within the budget, and passes the topology and manifold checks", () => {
    const retopo = retopoOf(world, "orb");
    assert.equal(retopo.state, "checked", JSON.stringify(retopo));
    assert.deepEqual(Object.keys(retopo.outputs).sort(), ["retopo/r1/model.glb", "retopo/r1/quads.obj"]);
    assert.equal(retopo.metrics.quad_fraction, 1);
    assert.ok((retopo.metrics.triangles as number) <= GENERIC_PROFILE_TRIANGLES);
    assert.ok((retopo.metrics.input_triangles as number) > GENERIC_PROFILE_TRIANGLES);
    assert.deepEqual(retopo.checks?.map((check) => [check.name, check.passed]).sort(), [
      ["manifold3d", true],
      ["maxBoundaryEdges", true],
      ["maxDegenerateTriangles", true],
      ["maxInconsistentEdges", true],
      ["maxNonManifoldEdges", true],
      ["maxTriangles", true],
      ["minQuadFraction", true],
    ]);
    assert.ok(existsSync(join(world.store, "orb", "retopo", "r1", "model.glb")));
  });

  test("quads over the budget are made again with a larger scale", () => {
    const scales = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => Number(line.split(" ")[1]));
    assert.equal(scales.length, 2);
    assert.equal(scales[0], 1);
    assert.ok((scales[1] ?? 0) > 1);
    assert.equal(retopoOf(world, "orb").metrics.scale, scales[1]);
  });

  test("a mesh with a hole opens a finding instead of crashing, and never reaches the CLI", () => {
    const retopo = retopoOf(world, "leaky-orb");
    assert.equal(retopo.state, "produced", JSON.stringify(retopo));
    assert.deepEqual(
      Object.keys(retopo.outputs),
      ["retopo/r1/dense.obj"],
      "the welded input is kept to find the hole in",
    );
    const findings = readFindings(world.store).findings.filter((finding) => finding.asset === "leaky-orb");
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.stage, "retopo");
    assert.equal(findings[0]?.status, "open");
    assert.match(findings[0]?.what ?? "", /3 boundary edges and 0 non-manifold edges/);
    const folders = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0]);
    assert.equal(new Set(folders).size, 1, "the CLI ran for the closed mesh only");
  });
});
