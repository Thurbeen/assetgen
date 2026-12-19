import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { readFindings } from "../src/runner/findings.ts";
import { QUADWILD_CONTAINER_CLI, QUADWILD_IMAGE } from "../src/workers/quadwild/index.ts";
import { GENERIC_PROFILE_TRIANGLES, retopoBatch } from "../test/stages/retopo-batch.ts";
import { addBatch, cli, makeWorld, type World } from "../test/runner/support.ts";

type Record = {
  state: string;
  error?: string;
  outputs: { [file: string]: string };
  metrics: { [name: string]: unknown };
  checks?: { name: string; passed: boolean; message: string }[];
};

const engine = process.env.ASSETSMITH_CONTAINER ?? "podman";
const image = process.env.ASSETSMITH_QUADWILD_IMAGE ?? QUADWILD_IMAGE;
const retopoOf = (world: World, asset: string): Record =>
  JSON.parse(readFileSync(join(world.store, asset, "manifest.json"), "utf8")).rounds.r1.stages.retopo;

describe("the retopo stage, with QuadWild-BiMDF in its container", () => {
  let world: World;

  before(async () => {
    const inspected = spawnSync(engine, ["image", "inspect", "--format", "{{.Id}}", image], { encoding: "utf8" });
    assert.equal(inspected.status, 0, `build the image first, with just quadwild-image: ${inspected.stderr}`);
    world = makeWorld();
    world.env = { ...process.env, ...world.env, PATH: `${world.env.PATH}:${process.env.PATH}`, HOME: process.env.HOME };
    assert.equal(addBatch(world, await retopoBatch("retopo", [QUADWILD_CONTAINER_CLI])).code, 0);
    cli(world, "run");
  });

  test("a dense closed mesh comes out quad-dominant, within the budget, and passes the topology and manifold checks", () => {
    const retopo = retopoOf(world, "orb");
    assert.equal(retopo.state, "checked", retopo.error ?? JSON.stringify(retopo.checks));
    assert.ok((retopo.metrics.quad_fraction as number) >= 0.9);
    assert.ok((retopo.metrics.triangles as number) <= GENERIC_PROFILE_TRIANGLES);
    assert.ok(retopo.checks?.every((check) => check.passed));
    assert.ok(retopo.checks?.some((check) => check.name === "manifold3d"));
  });

  test("a mesh with a hole opens a finding instead of crashing", () => {
    assert.equal(retopoOf(world, "leaky-orb").state, "produced");
    const findings = readFindings(world.store).findings.filter((finding) => finding.asset === "leaky-orb");
    assert.deepEqual(
      findings.map((finding) => [finding.stage, finding.status]),
      [["retopo", "open"]],
    );
  });
});
