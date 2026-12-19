import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../src/runner/runner.ts";
import type { Batch } from "../src/runner/schema.ts";
import { addBatch, cli, cliJson, makeWorld, readManifestJson, stage } from "../test/runner/support.ts";

const REPOSITORY = join(import.meta.dirname, "..", "..");
const PYTHON = process.env.ASSETSMITH_PYTHON ?? join(REPOSITORY, ".venv", "bin", "python");
const ADAPTER = join(REPOSITORY, "core", "src", "runner", "workers", "python-stage.ts");
const SHAPE_FIXTURE = join(import.meta.dirname, "fixture-shape-worker.ts");

const noGpu = { default: { min_vram_mib: 0 } };

function gameBatch(game: Record<string, unknown>): Batch {
  return {
    version: 2,
    name: "wrapped",
    project: "Fixture",
    round: "r1",
    workers: {
      "shape-fixture": {
        transport: { kind: "subprocess", argv: [process.execPath, SHAPE_FIXTURE] },
        tool: { name: "shape-fixture", version: "1.0.0" },
        image: null,
        variants: noGpu,
      },
      "python-game": {
        transport: { kind: "subprocess", argv: [process.execPath, ADAPTER, PYTHON] },
        tool: { name: "assetsmith-python", version: "0.1.0" },
        image: null,
        variants: noGpu,
      },
    },
    stages: [
      stage("shape", { worker: "shape-fixture" }),
      stage("game", { worker: "python-game", needs: ["shape"], params: game }),
    ],
    assets: [{ id: "pillar", kind: "prop", params: {} }],
  };
}

test("the Python game stage runs unchanged as a subprocess worker and its outputs land in a new round with sha256 and provenance", () => {
  assert.ok(
    existsSync(PYTHON),
    `${PYTHON} is missing: run uv sync --locked in the repository, or set ASSETSMITH_PYTHON`,
  );
  const world = makeWorld();
  const params = {
    profile: "generic",
    triangles: 400,
    texture_size: 256,
    rig: "none",
    normal_map: false,
    outline: 0,
    seed: 5,
  };
  assert.equal(addBatch(world, gameBatch(params)).code, 0);

  const run = cliJson<RunReport>(world, "run");

  assert.deepEqual(run.report.failed, []);
  assert.equal(run.code, 0, run.stderr);
  const game = readManifestJson(world, "pillar").rounds.r1?.stages.game;
  assert.ok(game);
  assert.equal(game.state, "checked");
  const glb = join(world.store, "pillar", "game", "r1", "game.glb");
  assert.equal(readFileSync(glb).subarray(0, 4).toString("latin1"), "glTF");
  assert.ok(statSync(glb).size > 1000);
  assert.ok(Object.keys(game.outputs ?? {}).includes("game/r1/preview_front.png"));
  assert.match(game.outputs["game/r1/game.glb"] ?? "", /^[0-9a-f]{64}$/);
  assert.equal(game.provenance.seed, 5);
  assert.equal(game.provenance.assetgen_commit, "testcommit");
  assert.equal((game.provenance.tool_versions as Record<string, string>)["assetsmith-python"], "0.1.0");
  assert.match((game.provenance.tool_versions as Record<string, string>).python ?? "", /^3\.13\./);
  assert.equal(cli(world, "verify").code, 0);

  const again = cliJson<RunReport>(world, "run");
  assert.equal(again.report.ran, 0);
});

test("a Python stage that fails is a failed job that carries the stage's last words", () => {
  const world = makeWorld();
  addBatch(world, gameBatch({ profile: "no-such-profile" }));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /exit code 1: .*unknown profile 'no-such-profile'/);
});
